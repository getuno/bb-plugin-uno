import type {
  ComputerAlert,
  SubscriptionEntry,
  SubscriptionWindow,
} from "./contract.js";
import type { UnoBoxMetrics } from "./uno-client.js";

export const DEFAULT_RAM_ALERT_PCT = 85;
export const DEFAULT_SUPPORT_URL = "https://t.me/get_uno_support";
export const SUBSCRIPTION_PROBE_MIN_INTERVAL_MS = 5 * 60_000;
export const FAILURE_WINDOW_MS = 5 * 60_000;

export interface FailureRecord {
  id: string;
  threadId: string;
  at: number;
  providerId: string | null;
  message: string;
  suspectedOom: boolean;
}

const OOM_ERROR_RE =
  /out of memory|oom|sigkill|exit(?:ed)?(?:\s+with)?\s+(?:code\s+)?137|enomem|heap limit|allocation failed|terminated unexpectedly|daemon disconnected|host offline|connection[- ]?failed|connection lost|transport closed|stream closed/iu;

export function isSuspectedOomError(message: string | null | undefined): boolean {
  if (!message) return false;
  return OOM_ERROR_RE.test(message);
}

export function formatGb(mb: number): string {
  return (mb / 1024).toFixed(mb >= 1024 ? 1 : 2);
}

export function evaluateComputerAlert(args: {
  computerName: string;
  metrics: UnoBoxMetrics | null;
  metricsError: string | null;
  activeThreads: number;
  recentFailures: readonly FailureRecord[];
  oomKillsDelta: number;
  thresholdPct: number;
  dismissedUntil: number | null;
  now?: number;
}): ComputerAlert {
  const now = args.now ?? Date.now();
  const threshold = Math.max(50, Math.min(98, args.thresholdPct));
  const warnThreshold = Math.max(50, threshold - 10);
  const recent = args.recentFailures.filter((f) => now - f.at <= FAILURE_WINDOW_MS);
  const oomFailures = recent.filter((f) => f.suspectedOom);

  const memUsed = args.metrics?.mem?.usedMb ?? null;
  const memLimit = args.metrics?.mem?.limitMb ?? null;
  const memPct =
    memUsed !== null && memLimit !== null && memLimit > 0
      ? Math.round((memUsed / memLimit) * 100)
      : null;
  const freeMb =
    memUsed !== null && memLimit !== null ? Math.max(0, memLimit - memUsed) : null;

  // 1. VM went down or unreachable while user has active threads or recent failures.
  if (
    (args.metrics !== null && !args.metrics.live) ||
    args.metricsError !== null
  ) {
    if (args.activeThreads > 0 || recent.length > 0) {
      return {
        level: "critical",
        reason: "vm_down",
        headline: `Облачная машина «${args.computerName}» не отвечает`,
        detail:
          oomFailures.length > 0
            ? `Похоже, машина упёрлась в лимит памяти и треды отключились. Напишите в поддержку, чтобы увеличить тариф.`
            : `Есть активные или упавшие треды, но машина сейчас недоступна. Проверьте статус или напишите в поддержку для апгрейда тарифа.`,
        dismissedUntil: args.dismissedUntil,
      };
    }
  }

  // 2. Confirmed OOM kill or OOM-pattern failure under memory pressure.
  if (
    args.oomKillsDelta > 0 ||
    (oomFailures.length > 0 && (memPct === null || memPct >= 70))
  ) {
    const memNote =
      memUsed !== null && memLimit !== null && memPct !== null
        ? ` (сейчас занято ${formatGb(memUsed)} из ${formatGb(memLimit)} ГБ · ${memPct}%)`
        : "";
    return {
      level: "critical",
      reason: "oom_killed",
      headline: `На «${args.computerName}» закончилась оперативная память`,
      detail: `Агент отключился из-за нехватки RAM${memNote}. Закройте лишние треды или обновите тариф, чтобы запускать больше параллельных задач.`,
      dismissedUntil: args.dismissedUntil,
    };
  }

  // 3. Critical RAM utilization (>= threshold or <= 256 MB free).
  if (
    memPct !== null &&
    memUsed !== null &&
    memLimit !== null &&
    (memPct >= threshold || (freeMb !== null && freeMb <= 256 && memLimit >= 1024))
  ) {
    return {
      level: "critical",
      reason: "critical_ram",
      headline: `Заканчивается память на «${args.computerName}» (${memPct}%)`,
      detail: `Занято ${formatGb(memUsed)} из ${formatGb(memLimit)} ГБ RAM — новые треды или Gemini/Antigravity могут отключиться. Обновите тариф.`,
      dismissedUntil: args.dismissedUntil,
    };
  }

  // 4. Warning RAM utilization.
  if (memPct !== null && memUsed !== null && memLimit !== null && memPct >= warnThreshold) {
    return {
      level: "warning",
      reason: "high_ram",
      headline: `Высокая нагрузка на память «${args.computerName}» (${memPct}%)`,
      detail: `Занято ${formatGb(memUsed)} из ${formatGb(memLimit)} ГБ RAM. Если планируете запускать много тредов параллельно, стоит расширить тариф.`,
      dismissedUntil: args.dismissedUntil,
    };
  }

  return {
    level: "ok",
    reason: "ok",
    headline: "",
    detail: "",
    dismissedUntil: null,
  };
}

// ---------------------------------------------------------------------------
// Read-only subscription & "energy" (quota/limits) probe on the Uno VM
// ---------------------------------------------------------------------------
// Runs inside the Uno VM as the Uno Work user ONLY when the VM is live and
// RAM < 80%. Tokens are NEVER printed, logged, or refreshed; they are used
// strictly in-memory for a short read-only GET to each provider's own usage
// endpoint (same safety model as Uno Work's planLimitsReader.ts).

export function subscriptionProbeScript(): string {
  const probeNode = `
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const home = process.env.HOME || '';

function findBin(names, extraDirs) {
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  const dirs = [...extraDirs, ...pathDirs];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {}
    }
  }
  return null;
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function fileExists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

async function fetchJson(url, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

function readOomKills() {
  for (const p of ['/sys/fs/cgroup/memory.events', '/sys/fs/cgroup/memory/memory.oom_control']) {
    try {
      const txt = fs.readFileSync(p, 'utf8');
      const m = txt.match(/oom_kill\\s+(\\d+)/);
      if (m) return Number(m[1]);
    } catch {}
  }
  return 0;
}

(async () => {
  const extra = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.antigravity', 'bin'),
    path.join(home, '.antigravity-cli', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];

  const out = { oomKills: readOomKills(), antigravity: null, claude: null, codex: null, gemini: null };

  // 1. Antigravity
  const agyBin = findBin(['agy', 'antigravity'], extra);
  let agySignedIn =
    fileExists(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')) ||
    fileExists(path.join(home, '.gemini', 'antigravity-oauth-token'));
  let agyUsage = null;
  if (agyBin) {
    try {
      const raw = execFileSync(agyBin, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, AGY_ACP_FORCE_FILE_STORAGE: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      agyUsage = JSON.parse(raw.trim());
      if (agyUsage && agyUsage.status === 'SUCCESS') agySignedIn = true;
    } catch {}
  }
  out.antigravity = { installed: Boolean(agyBin), signedIn: agySignedIn, usage: agyUsage };

  // 2. Claude Code
  const claudeBin = findBin(['claude'], extra);
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const claudeCreds = readJson(path.join(claudeDir, '.credentials.json'));
  const claudeOauth = claudeCreds && claudeCreds.claudeAiOauth;
  const claudeToken = claudeOauth && typeof claudeOauth.accessToken === 'string' ? claudeOauth.accessToken : null;
  const claudeExp = claudeOauth && typeof claudeOauth.expiresAt === 'number' ? claudeOauth.expiresAt : null;
  const claudeValid = Boolean(claudeToken && (claudeExp === null || claudeExp > Date.now() + 30_000));
  const claudePlan = claudeOauth && (claudeOauth.subscriptionType || claudeOauth.rateLimitTier) || null;
  let claudeUsage = null;
  if (claudeValid) {
    const r = await fetchJson('https://api.anthropic.com/api/oauth/usage', {
      authorization: 'Bearer ' + claudeToken,
      'anthropic-beta': 'oauth-2025-04-20',
      'user-agent': 'bb-plugin-uno/0.2',
    });
    if (r.ok) claudeUsage = r.data;
  }
  out.claude = { installed: Boolean(claudeBin), signedIn: Boolean(claudeToken), plan: claudePlan, usage: claudeUsage };

  // 3. Codex
  const codexBin = findBin(['codex'], extra);
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const codexAuth = readJson(path.join(codexHome, 'auth.json'));
  const codexTokens = codexAuth && codexAuth.tokens;
  const codexToken = codexTokens && typeof codexTokens.access_token === 'string' ? codexTokens.access_token : null;
  const codexAccountId = codexTokens && typeof codexTokens.account_id === 'string' ? codexTokens.account_id : null;
  let codexUsage = null;
  if (codexToken) {
    const headers = { authorization: 'Bearer ' + codexToken };
    if (codexAccountId) headers['chatgpt-account-id'] = codexAccountId;
    const r = await fetchJson('https://chatgpt.com/backend-api/wham/usage', headers);
    if (r.ok) codexUsage = r.data;
  }
  out.codex = { installed: Boolean(codexBin), signedIn: Boolean(codexToken || (codexAuth && codexAuth.OPENAI_API_KEY)), usage: codexUsage };

  // 4. Gemini CLI
  const geminiBin = findBin(['gemini'], extra);
  const geminiSignedIn = fileExists(path.join(home, '.gemini', 'oauth_creds.json'));
  out.gemini = { installed: Boolean(geminiBin), signedIn: geminiSignedIn };

  process.stdout.write(JSON.stringify(out));
})().catch(() => {
  process.stdout.write(JSON.stringify({ oomKills: readOomKills() }));
});
`;
  const encoded = Buffer.from(probeNode, "utf8").toString("base64");
  return `if command -v node >/dev/null 2>&1; then printf %s '${encoded}' | base64 -d | node; else printf '{"oomKills":0}'; fi`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 86_400_000) return new Date(parsed).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 86_400) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

function parseAntigravityWindows(usage: unknown): SubscriptionWindow[] {
  const root = asRecord(usage);
  if (!root || root.status !== "SUCCESS") return [];
  const command = asRecord(root.command);
  const data = command ? asRecord(command.data) : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : [];
  const windows: SubscriptionWindow[] = [];

  for (const groupRaw of groups) {
    const group = asRecord(groupRaw);
    if (!group || !Array.isArray(group.buckets)) continue;
    const groupName =
      typeof group.name === "string" && group.name.trim() !== ""
        ? group.name.trim().slice(0, 30)
        : "Antigravity";
    for (const bucketRaw of group.buckets) {
      const bucket = asRecord(bucketRaw);
      if (!bucket) continue;
      const frac =
        typeof bucket.remaining_fraction === "number" &&
        Number.isFinite(bucket.remaining_fraction)
          ? bucket.remaining_fraction
          : null;
      if (frac === null) continue;
      const id =
        typeof bucket.id === "string" && bucket.id.trim() !== ""
          ? bucket.id.trim()
          : `${groupName}-${windows.length}`;
      const winLabel =
        bucket.window === "5h"
          ? "5h"
          : bucket.window === "weekly"
            ? "Weekly"
            : typeof bucket.name === "string" && bucket.name.trim() !== ""
              ? bucket.name.trim()
              : "Quota";
      const remainingPct = clampPct(frac * 100);
      windows.push({
        id,
        label: `${groupName} · ${winLabel}`,
        remainingPct,
        usedPct: clampPct(100 - remainingPct),
        resetsAt: isoOrNull(bucket.reset_time),
      });
    }
  }
  return windows;
}

function parseClaudeWindows(usage: unknown): SubscriptionWindow[] {
  const root = asRecord(usage);
  if (!root) return [];
  const entries: Array<[string, string]> = [
    ["five_hour", "5h session"],
    ["seven_day", "Weekly"],
    ["seven_day_sonnet", "Weekly · Sonnet"],
    ["seven_day_opus", "Weekly · Opus"],
  ];
  const windows: SubscriptionWindow[] = [];
  for (const [key, label] of entries) {
    const bucket = asRecord(root[key]);
    if (!bucket) continue;
    const util =
      typeof bucket.utilization === "number" && Number.isFinite(bucket.utilization)
        ? bucket.utilization
        : null;
    if (util === null) continue;
    const usedPct = clampPct(util);
    windows.push({
      id: key,
      label,
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: isoOrNull(bucket.resets_at),
    });
  }
  return windows;
}

function parseCodexWindows(usage: unknown): {
  plan: string | null;
  windows: SubscriptionWindow[];
} {
  const root = asRecord(usage);
  if (!root) return { plan: null, windows: [] };
  const plan =
    typeof root.plan_type === "string" && root.plan_type.trim() !== ""
      ? root.plan_type.trim()
      : null;
  const rateLimit = asRecord(root.rate_limit);
  if (!rateLimit) return { plan, windows: [] };
  const windows: SubscriptionWindow[] = [];
  const pairs: Array<[string, string]> = [
    ["primary_window", "5h session"],
    ["secondary_window", "Weekly"],
  ];
  for (const [key, label] of pairs) {
    const bucket = asRecord(rateLimit[key]);
    if (!bucket) continue;
    const used =
      typeof bucket.used_percent === "number" && Number.isFinite(bucket.used_percent)
        ? bucket.used_percent
        : null;
    if (used === null) continue;
    const usedPct = clampPct(used);
    windows.push({
      id: key,
      label,
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: isoOrNull(bucket.reset_at),
    });
  }
  return { plan, windows };
}

export interface ParsedSubscriptionProbe {
  oomKills: number;
  subscriptions: SubscriptionEntry[];
}

export function parseSubscriptionProbe(stdout: string): ParsedSubscriptionProbe {
  let raw: Record<string, unknown> | null = null;
  try {
    const trimmed = stdout.trim();
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      raw = asRecord(JSON.parse(trimmed.slice(start, end + 1)));
    }
  } catch {
    raw = null;
  }

  const oomKills =
    raw && typeof raw.oomKills === "number" && Number.isFinite(raw.oomKills)
      ? Math.max(0, Math.floor(raw.oomKills))
      : 0;

  const claudeRaw = asRecord(raw?.claude);
  const agyRaw = asRecord(raw?.antigravity);
  const codexRaw = asRecord(raw?.codex);
  const geminiRaw = asRecord(raw?.gemini);

  const claudeWindows = parseClaudeWindows(claudeRaw?.usage);
  const agyWindows = parseAntigravityWindows(agyRaw?.usage);
  const codexParsed = parseCodexWindows(codexRaw?.usage);

  const subscriptions: SubscriptionEntry[] = [
    {
      id: "claude",
      name: "Claude",
      installed: claudeRaw?.installed === true,
      signedIn: claudeRaw?.signedIn === true,
      plan: typeof claudeRaw?.plan === "string" ? claudeRaw.plan : null,
      statusText:
        claudeRaw?.signedIn === true
          ? "Подписка активна"
          : claudeRaw?.installed === true
            ? "Нужен вход"
            : "Не установлен",
      signInHint: "Выполните `claude` на облачной ВМ для входа",
      windows: claudeWindows,
    },
    {
      id: "antigravity",
      name: "Antigravity",
      installed: agyRaw?.installed === true,
      signedIn: agyRaw?.signedIn === true,
      plan: null,
      statusText:
        agyRaw?.signedIn === true
          ? "Подписка активна"
          : agyRaw?.installed === true
            ? "Нужен вход"
            : "Не установлен",
      signInHint: "Выполните `agy acp --login` на облачной ВМ для входа",
      windows: agyWindows,
    },
    {
      id: "codex",
      name: "Codex",
      installed: codexRaw?.installed === true,
      signedIn: codexRaw?.signedIn === true,
      plan: codexParsed.plan,
      statusText:
        codexRaw?.signedIn === true
          ? "Подписка активна"
          : codexRaw?.installed === true
            ? "Нужен вход"
            : "Не установлен",
      signInHint: "Выполните `codex login` на облачной ВМ для входа",
      windows: codexParsed.windows,
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      installed: geminiRaw?.installed === true,
      signedIn: geminiRaw?.signedIn === true,
      plan: null,
      statusText:
        geminiRaw?.signedIn === true
          ? "Подписка активна"
          : geminiRaw?.installed === true
            ? "Нужен вход"
            : "Не установлен",
      signInHint: "Выполните `gemini` на облачной ВМ для входа",
      windows: [],
    },
  ];

  return { oomKills, subscriptions };
}
