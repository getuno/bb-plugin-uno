import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerTools } from "./tools.js";
import { Connection, connectError } from "./connection.js";
import { CHANNEL } from "./channel.js";
import {
  rpcContract,
  type ComputerView,
  type SubscriptionEntry,
} from "./contract.js";
import {
  choices,
  defaultCountry,
  ensureCleanIp,
  exitError,
  unavailable,
  type CleanIpDeps,
  type ExitStatus,
} from "./clean-ip.js";
import { runScript, uninstallScript, unoExecutor } from "./executor.js";
import {
  DEFAULT_EXECUTION_PRIORITY,
  buildAgentInstructions,
  editLocalFile,
  execOnLocalMac,
  installVmGuardScript,
  localOsInfo,
  parseConnectInput,
  readLocalFile,
  searchLocalFiles,
  setVmPriorityScript,
  uninstallVmGuardScript,
  writeLocalFile,
  type ExecutionPriority,
} from "./local-mac.js";
import {
  DEFAULT_RAM_ALERT_PCT,
  DEFAULT_SUPPORT_URL,
  FAILURE_WINDOW_MS,
  SUBSCRIPTION_PROBE_MIN_INTERVAL_MS,
  evaluateComputerAlert,
  formatGb,
  isSuspectedOomError,
  parseSubscriptionProbe,
  subscriptionProbeScript,
  type FailureRecord,
} from "./monitor.js";
import {
  DEFAULT_API_BASE,
  UnoApiError,
  UnoClient,
  safeUrl,
  type UnoBoxMetrics,
  type UnoComputer,
} from "./uno-client.js";

const PROVIDER_ID = "uno";
const ANTIGRAVITY_PROVIDER_ID = "antigravity";
const PENDING_DEVICE_KEY = "pending-device-code";
const BB_SIGN_IN_POLL_MS = 2_000;
const USED_HOSTS_KEY = "used-hosts";
const CLEAN_IP_ON_KEY = "clean-ip-on";
const CLEAN_IP_COUNTRY_KEY = "clean-ip-country";
const EXIT_CACHE_MS = 60_000;
const CONNECT_DEADLINE_MS = 5 * 60_000;
const CONNECT_POLL_MS = 2_000;
const BUSY_WINDOW_MS = 4 * 60_000;
const METRICS_POLL_ACTIVE_MS = 15_000;
const METRICS_POLL_IDLE_MS = 45_000;
const MAX_RECENT_FAILURES = 20;
const GONE_PHASES = new Set(["removing", "destroyed"]);
const UNUSABLE_STATUSES = new Set(["archived", "deleted", "deleting"]);

const LOCAL_TOOL_NAMES = [
  "uno_local_exec",
  "uno_local_read",
  "uno_local_write",
  "uno_local_edit",
  "uno_local_search",
] as const;

interface ComputerMonitorState {
  hostId: string | null;
  computerName: string;
  metrics: UnoBoxMetrics | null;
  metricsError: string | null;
  subscriptions: SubscriptionEntry[];
  subscriptionsCheckedAt: number | null;
  oomKills: number;
  oomKillsBaseline: number | null;
  dismissedUntil: number | null;
  activeThreads: Set<string>;
  recentFailures: FailureRecord[];
}

function normalizePriority(value: string | undefined): ExecutionPriority {
  return value === "cloud-vm" ? "cloud-vm" : DEFAULT_EXECUTION_PRIORITY;
}

const resourceSchema = z.object({
  computerId: z.number().int().positive(),
  computerName: z.string(),
  key: z.string(),
});

const inputsSchema = z
  .object({ computerId: z.number().int().positive().optional() })
  .nullish();

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(computer: UnoComputer): string {
  return `${computer.id}  ${computer.name}  (${computer.status})`;
}

export function machineFailed(reason: string | null): PluginCliError {
  const text = reason ?? "The computer could not connect to bb.";
  // bb's server listens on localhost: a remote machine needs getbb.app or an address.
  const access = /sign in to your bb account/iu.test(text);
  return new PluginCliError(text, {
    code: access ? "no_server_access" : "machine_failed",
    hint: access
      ? "The computer has to reach this bb. Run `bb account login`, then `bb uno connect`."
      : "Run `bb uno connect` to try again.",
  });
}

const bbLoginSchema = z.object({
  id: z.string(),
  verificationUrl: z.string(),
  userCode: z.string(),
});
const bbLoginPollSchema = z.object({
  login: z.object({ state: z.string() }).nullable(),
});

function bbLoginUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && /(^|\.)getbb\.app$/u.test(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function connectedText(name: string): string {
  return `Connected. Pick "${name}" as the machine when you start a thread.\n`;
}

function usable(computers: UnoComputer[]): UnoComputer[] {
  return computers.filter(
    (computer) => !computer.temporary && !UNUSABLE_STATUSES.has(computer.status),
  );
}

const LIVE_STATES = ["on", "ordering", "down", "off", "unavailable"] as const;

export function cleanIpOf(
  exit: ExitStatus,
  computerId: number,
  wasOn: number[],
): ComputerView["cleanIp"] {
  const row = exit.computers.find((item) => item.id === computerId);
  const state = LIVE_STATES.find((item) => item === row?.state);
  if (row === undefined || state === undefined) return null;
  const { countryName, ip } = row;
  if (state === "unavailable" || (state === "off" && !exit.available))
    return { state: "unavailable", countryName, ip, text: unavailable(row.reason || exit.reason).text, willTurnOn: false };
  const texts = {
    on: "",
    ordering: row.late
      ? "Taking longer than usual, Uno keeps trying."
      : "Usually under a minute.",
    down: row.offline
      ? "The address does not answer, so this computer is offline. It comes back by itself."
      : "The address does not answer. Until it does, sites see a datacenter address.",
    off: wasOn.includes(computerId)
      ? "Turned off in the Uno console. Sites see a datacenter address and block it more."
      : "Sites see a datacenter address and block it more.",
  };
  return {
    state,
    countryName,
    ip,
    text: texts[state],
    willTurnOn: state === "off" && !wasOn.includes(computerId),
  };
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    apiKey: { type: "string", label: "Uno key", secret: true },
    apiBase: { type: "string", label: "Uno address", default: DEFAULT_API_BASE },
    executionPriority: {
      type: "select",
      label: "Command execution priority",
      description:
        "Where agents execute shell commands and file edits by default when running on an Uno cloud VM.",
      options: ["local-mac", "cloud-vm"],
      experimental_optionLabels: {
        "local-mac": `Local computer (${localOsInfo().shortLabel}, recommended — subscriptions on Uno VM, commands here)`,
        "cloud-vm": "Uno Cloud VM (commands on VM unless you ask for local computer)",
      },
      default: DEFAULT_EXECUTION_PRIORITY,
    },
    blockVmLocalTools: {
      type: "boolean",
      label: "Guard Uno VM shell in Local Computer mode",
      description:
        "Redirects Claude Code's built-in VM Bash/Write/Edit back to your local computer tools while priority is set to Local Computer.",
      default: true,
    },
    localWorkspaceDir: {
      type: "string",
      label: "Default local folder",
      description:
        "Starting directory on your computer for local commands when a thread has no local path. Leave empty for your home folder.",
      default: "",
    },
    ramAlertThresholdPct: {
      type: "number",
      label: "High RAM alert threshold (%)",
      description:
        "Show the red upgrade banner in bb when Uno VM memory usage reaches this percentage.",
      default: DEFAULT_RAM_ALERT_PCT,
    },
    supportUrl: {
      type: "string",
      label: "Upgrade / support link",
      description: "Where the button in the red memory alert banner opens.",
      default: DEFAULT_SUPPORT_URL,
    },
  });

  let cachedSettings = await settings.get();
  let connected = typeof cachedSettings.apiKey === "string" && cachedSettings.apiKey !== "";
  const monitorByComputer = new Map<number, ComputerMonitorState>();
  const hostToComputer = new Map<string, { computerId: number; computerName: string }>();

  function currentPriority(): ExecutionPriority {
    return normalizePriority(cachedSettings.executionPriority);
  }
  function currentDefaultDir(): string {
    const dir = cachedSettings.localWorkspaceDir?.trim() ?? "";
    return dir !== "" ? dir : homedir();
  }
  function currentSupportUrl(): string {
    const url = cachedSettings.supportUrl?.trim() ?? "";
    return url !== "" ? url : DEFAULT_SUPPORT_URL;
  }
  function currentThreshold(): number {
    const n = cachedSettings.ramAlertThresholdPct;
    return typeof n === "number" && Number.isFinite(n)
      ? Math.max(50, Math.min(98, n))
      : DEFAULT_RAM_ALERT_PCT;
  }

  function ensureMonitor(computerId: number, computerName: string, hostId: string | null): ComputerMonitorState {
    let st = monitorByComputer.get(computerId);
    if (st === undefined) {
      st = {
        hostId,
        computerName,
        metrics: null,
        metricsError: null,
        subscriptions: [],
        subscriptionsCheckedAt: null,
        oomKills: 0,
        oomKillsBaseline: null,
        dismissedUntil: null,
        activeThreads: new Set(),
        recentFailures: [],
      };
      monitorByComputer.set(computerId, st);
    } else {
      st.computerName = computerName;
      if (hostId !== null) st.hostId = hostId;
    }
    return st;
  }

  async function optionalClient(): Promise<UnoClient | null> {
    const { apiKey, apiBase } = await settings.get();
    connected = typeof apiKey === "string" && apiKey !== "";
    if (!connected || typeof apiKey !== "string") return null;
    return new UnoClient(apiBase, apiKey);
  }

  async function client(): Promise<UnoClient> {
    const uno = await optionalClient();
    if (uno === null)
      throw new PluginCliError("This bb is not connected to Uno yet.", {
        code: "not_connected",
        hint: "Run `bb uno connect`.",
      });
    return uno;
  }

  async function pick(uno: UnoClient, wanted?: number): Promise<UnoComputer> {
    const computers = usable(await uno.computers());
    if (wanted !== undefined) {
      const found = computers.find((computer) => computer.id === wanted);
      if (found !== undefined) return found;
      throw new PluginCliError(`Computer ${wanted} is not on this Uno account.`, {
        code: "computer_not_found",
        hint: "Run `bb uno computers`.",
      });
    }
    const [only, ...others] = computers;
    if (only === undefined)
      throw new PluginCliError("This Uno account has no computer yet.", {
        code: "no_computer",
        hint: "Start one at https://uno.place/bb, then run this again.",
      });
    if (others.length > 0)
      throw new PluginCliError("This Uno account has several computers.", {
        code: "several_computers",
        hint: `Add --computer <id>:\n${computers.map(describe).join("\n")}`,
      });
    return only;
  }

  // Clean IP: on by itself for every computer, off only in the Uno console.
  async function rememberOn(ids: number[]): Promise<void> {
    const known = (await bb.storage.kv.get<number[]>(CLEAN_IP_ON_KEY)) ?? [];
    const fresh = ids.filter((id) => !known.includes(id));
    if (fresh.length > 0)
      await bb.storage.kv.set(CLEAN_IP_ON_KEY, [...known, ...fresh].slice(-200));
  }

  function cleanIpDeps(uno: UnoClient): CleanIpDeps {
    return {
      status: (signal) => uno.exitIp(signal),
      turnOn: (id, country, signal) => uno.turnOnExitIp(id, country, signal),
      wanted: () => bb.storage.kv.get<string>(CLEAN_IP_COUNTRY_KEY),
      wasOn: async () => (await bb.storage.kv.get<number[]>(CLEAN_IP_ON_KEY)) ?? [],
      rememberOn: (id) => rememberOn([id]),
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    };
  }

  /** A computer that was just created: its address is ordered, nobody waits for it. */
  async function coverNewComputer(uno: UnoClient, computerId: number): Promise<string> {
    try {
      return (await ensureCleanIp(cleanIpDeps(uno), computerId)).text;
    } catch (error) {
      bb.log.warn(`Clean IP for computer ${computerId}: ${message(error)}`);
      return `Clean IP is not on: ${exitError(error)}`;
    }
  }

  let exitCache: { status: ExitStatus; at: number } | null = null;
  async function exitStatus(uno: UnoClient): Promise<ExitStatus> {
    if (exitCache === null || Date.now() - exitCache.at > EXIT_CACHE_MS)
      exitCache = { status: await uno.exitIp(), at: Date.now() };
    return exitCache.status;
  }

  async function connectedHosts() {
    const hosts = await bb.sdk.hosts.list();
    return hosts.filter((host) => host.machineProviderId === PROVIDER_ID);
  }

  async function resourceOf(hostId: string) {
    const stored = await bb.experimental_machines.getResource(hostId);
    return stored === null ? null : resourceSchema.parse(stored);
  }

  async function hostFor(computerId: number) {
    for (const host of await connectedHosts()) {
      if (GONE_PHASES.has(host.lifecycle.phase)) continue;
      const resource = await resourceOf(host.id);
      if (resource?.computerId === computerId) return host;
    }
    return null;
  }

  bb.experimental_machines.register({
    id: PROVIDER_ID,
    displayName: "Uno computer",
    description: "Your own cloud computer on Uno, with its own memory, disk and network.",
    icon: "Cloud",
    inputs: inputsSchema,
    async availability() {
      const { apiKey } = await settings.get();
      return typeof apiKey === "string" && apiKey !== ""
        ? { status: "available" }
        : { status: "setup-required", message: "Run `bb uno connect` first." };
    },
    async create({ inputs, key, checkpoint, report, signal }) {
      try {
        const uno = await client();
        report.step("Finding your Uno computer");
        const computer = await pick(uno, inputs?.computerId);
        const taken = await hostFor(computer.id);
        if (taken !== null)
          return {
            status: "failed",
            message: `${computer.name} is already connected as ${taken.name}.`,
          };
        const resource = {
          computerId: computer.id,
          computerName: computer.name,
          key,
        };
        await checkpoint(resource);
        report.step("Waking the computer");
        await uno.wake(computer.id, signal);
        // Before bb's daemon connects: the route does not change under it later.
        report.step("Turning on Clean IP");
        try {
          const { text } = await ensureCleanIp(cleanIpDeps(uno), computer.id, { wait: true, signal });
          report.log(`${text}\n`);
        } catch (error) {
          signal.throwIfAborted();
          report.log(`Clean IP is not on yet: ${exitError(error)}\n`);
        }
        await bb.experimental_machines.bootstrap({
          key,
          executor: unoExecutor(uno, computer.id),
          report,
          signal,
        });
        report.step("Configuring local execution mode");
        await syncVmGuard(computer.id, true);
        return { status: "created", name: `Uno: ${computer.name}`, resource };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: message(error) };
      }
    },
    // A computer is the person's, this plugin never creates or deletes one.
    async reconcileCleanup() {
      return { status: "removed" };
    },
    async suspend({ resource, signal }) {
      const { computerId } = resourceSchema.parse(resource);
      await (await client()).sleep(computerId, signal);
      return { resource };
    },
    async resume({ resource, report, signal }) {
      const { computerId, key } = resourceSchema.parse(resource);
      const uno = await client();
      await uno.wake(computerId, signal);
      await bb.experimental_machines.bootstrap({
        key,
        executor: unoExecutor(uno, computerId),
        report,
        signal,
      });
      await syncVmGuard(computerId, true);
      return { resource };
    },
    // The computer stays on the account, only bb's daemon leaves it: a daemon
    // left behind would block connecting this computer again. Removing never
    // fails on a computer that can't be reached, the person asked to let go.
    async remove({ hostId, resource, report, signal }) {
      const { computerId } = resourceSchema.parse(resource);
      try {
        const executor = unoExecutor(await client(), computerId);
        await executor.exec({
          command: [
            "bash",
            "-c",
            `${uninstallScript(hostId)}\n${uninstallVmGuardScript()}`,
          ],
          stdin: "",
          timeoutMs: 120_000,
          signal,
          onOutput: () => undefined,
        });
      } catch (error) {
        signal.throwIfAborted();
        report.log(`Could not clean up the computer: ${message(error)}\n`);
      }
      hostToComputer.delete(hostId);
      const mon = monitorByComputer.get(computerId);
      if (mon !== undefined && mon.hostId === hostId) mon.hostId = null;
      return { status: "removed" };
    },
  });

  async function syncVmGuard(computerId: number, installFull: boolean): Promise<void> {
    const uno = await optionalClient();
    if (uno === null) return;
    const script = installFull
      ? installVmGuardScript(
          currentPriority(),
          cachedSettings.blockVmLocalTools !== false,
        )
      : setVmPriorityScript(
          currentPriority(),
          cachedSettings.blockVmLocalTools !== false,
        );
    await uno
      .run(computerId, { script: runScript(["bash", "-c", script], ""), timeoutS: 20 })
      .catch((error: unknown) => {
        if (error instanceof UnoApiError && error.code === "BOX_BUSY") return;
        bb.log.warn(`Sync VM guard failed for box ${computerId}: ${message(error)}`);
      });
  }

  async function syncHostMap(): Promise<void> {
    const hosts = await connectedHosts();
    const seen = new Set<string>();
    for (const host of hosts) {
      if (GONE_PHASES.has(host.lifecycle.phase)) continue;
      const resource = await resourceOf(host.id);
      if (resource === null) continue;
      seen.add(host.id);
      hostToComputer.set(host.id, {
        computerId: resource.computerId,
        computerName: resource.computerName,
      });
      ensureMonitor(resource.computerId, resource.computerName, host.id);
    }
    for (const hostId of [...hostToComputer.keys()]) {
      if (!seen.has(hostId)) hostToComputer.delete(hostId);
    }
  }

  async function pollComputerHealth(
    computerId: number,
    options: { includeSubscriptions?: boolean; forceSubscriptions?: boolean } = {},
  ): Promise<void> {
    const uno = await optionalClient();
    if (uno === null) return;
    const st = monitorByComputer.get(computerId);
    if (st === undefined) return;

    // 1. External host-node metrics (never wakes sleeping VMs; works even when VM is frozen/OOM).
    try {
      st.metrics = await uno.metrics(computerId);
      st.metricsError = null;
    } catch (error) {
      st.metricsError = message(error);
    }

    // 2. Read-only subscription & quota probe — ONLY when VM is live AND RAM < 80%.
    const now = Date.now();
    const memPct =
      st.metrics?.mem && st.metrics.mem.limitMb > 0
        ? (st.metrics.mem.usedMb / st.metrics.mem.limitMb) * 100
        : null;
    const dueForProbe =
      options.forceSubscriptions === true ||
      (options.includeSubscriptions !== false &&
        (st.subscriptionsCheckedAt === null ||
          now - st.subscriptionsCheckedAt >= SUBSCRIPTION_PROBE_MIN_INTERVAL_MS));

    if (
      dueForProbe &&
      st.metrics?.live === true &&
      (memPct === null || memPct < 80)
    ) {
      try {
        const probeCmd = runScript(["bash", "-c", subscriptionProbeScript()], "");
        let run = await uno.run(computerId, { script: probeCmd, timeoutS: 25 });
        const deadline = Date.now() + 25_000;
        while (run.exitCode === null && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1_000));
          run = await uno.getRun(computerId, run.id);
        }
        if (run.exitCode === 0 && run.stdout.trim() !== "") {
          const parsed = parseSubscriptionProbe(run.stdout);
          st.subscriptions = parsed.subscriptions;
          st.subscriptionsCheckedAt = Date.now();
          if (st.oomKillsBaseline === null) st.oomKillsBaseline = parsed.oomKills;
          st.oomKills = parsed.oomKills;
        }
      } catch (error) {
        if (!(error instanceof UnoApiError && error.code === "BOX_BUSY")) {
          bb.log.warn(
            `Subscription probe failed for computer ${computerId}: ${message(error)}`,
          );
        }
      }
    }
  }

  async function pollAllConnectedComputers(
    options: { includeSubscriptions?: boolean; forceSubscriptions?: boolean } = {},
  ): Promise<void> {
    await syncHostMap();
    const ids = [...new Set([...hostToComputer.values()].map((entry) => entry.computerId))];
    await Promise.all(ids.map((id) => pollComputerHealth(id, options)));
    changed();
  }

  settings.onChange((next, prev) => {
    cachedSettings = next;
    connected = typeof next.apiKey === "string" && next.apiKey !== "";
    if (
      next.executionPriority !== prev.executionPriority ||
      next.blockVmLocalTools !== prev.blockVmLocalTools
    ) {
      for (const [computerId, st] of monitorByComputer) {
        if (st.metrics?.live === true || st.activeThreads.size > 0) {
          void syncVmGuard(computerId, false);
        }
      }
    }
    changed();
  });

  // Register Antigravity (`agy acp`) via bb.host ACP bridge.
  bb.providers.register({
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: "Antigravity",
    family: "acp",
    icon: "Sparkles",
    experimental_visibility: "installed",
    maintenance: { health: true },
    experimental_bridgeOptions: {
      acpLaunchSpec: {
        displayName: "Antigravity",
        command: "agy",
        args: ["acp"],
        env: { AGY_ACP_FORCE_FILE_STORAGE: "1" },
      },
      acpDialect: "acp",
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high"],
    },
    composerActions: ["plan"],
    strings: {
      signInHint: "Run `agy acp --login` on the Uno computer to sign in with Google.",
      expiredHint: "Antigravity session expired. Run `agy acp --login` on the Uno computer.",
      installUrl: "https://antigravity.google",
      brandPrefix: "Gemini ",
    },
    models: {
      scope: "host",
      fallback: [
        {
          id: "gemini-3-pro",
          displayName: "Gemini 3 Pro",
          description: "Antigravity default model (live list loads from agy acp)",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast responses" },
            { reasoningEffort: "medium", description: "Balanced reasoning" },
            { reasoningEffort: "high", description: "Deep reasoning" },
          ],
          defaultReasoningEffort: "medium",
          isDefault: true,
        },
      ],
    },
  });

  bb.providers.experimental_contributeEnv(ANTIGRAVITY_PROVIDER_ID, ({ hostId }) => {
    if (!hostToComputer.has(hostId)) return [];
    return [
      {
        name: "AGY_ACP_FORCE_FILE_STORAGE",
        value: "1",
        reason: "Use file-based Google OAuth storage on headless Uno Linux VMs",
      },
    ];
  });

  // Local Windows / macOS / Linux execution tools (run directly inside bb on the user's computer).
  bb.agents.registerTool({
    name: "uno_local_exec",
    description:
      "Execute a shell command on the user's LOCAL computer (Windows/macOS/Linux running bb), NOT on the Uno cloud VM. Use this by default for all shell commands, git, builds, scripts, and local apps.",
    presentation: {
      label: { pending: "Running on local computer", completed: "Ran on local computer" },
      icon: { glyph: "Laptop" },
    },
    parameters: z.object({
      command: z.string().min(1).describe("Shell command to run on the user's local computer."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory on the local computer (supports ~)."),
      timeoutMs: z.number().int().positive().max(600_000).optional(),
    }),
    async execute(params, ctx) {
      try {
        const result = await execOnLocalMac({
          command: params.command,
          cwd: params.cwd,
          defaultDir: currentDefaultDir(),
          timeoutMs: params.timeoutMs,
          signal: ctx.signal,
        });
        const parts = [`cwd: ${result.cwd}`, `exitCode: ${result.exitCode ?? "null"}`];
        if (result.timedOut) parts.push("timedOut: true");
        if (result.truncated) parts.push("truncated: true");
        if (result.stdout !== "") parts.push(`--- stdout ---\n${result.stdout}`);
        if (result.stderr !== "") parts.push(`--- stderr ---\n${result.stderr}`);
        return {
          content: [{ type: "text", text: parts.join("\n") }],
          isError: result.timedOut || (result.exitCode !== null && result.exitCode !== 0),
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Local exec failed: ${message(error)}` }],
          isError: true,
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_local_read",
    description: "Read a file or list a directory on the user's LOCAL computer.",
    presentation: {
      label: { pending: "Reading on local computer", completed: "Read on local computer" },
      icon: { glyph: "FileText" },
    },
    parameters: z.object({
      path: z.string().min(1),
      startLine: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
    }),
    async execute(params) {
      try {
        const res = await readLocalFile({
          filePath: params.path,
          startLine: params.startLine,
          endLine: params.endLine,
          defaultDir: currentDefaultDir(),
        });
        const header =
          res.kind === "directory"
            ? `[Directory: ${res.path}${res.truncated ? " (truncated)" : ""}]`
            : `[File: ${res.path} (${res.totalLines ?? 0} lines${res.truncated ? ", truncated" : ""})]`;
        return { content: [{ type: "text", text: `${header}\n${res.content}` }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Local read failed: ${message(error)}` }],
          isError: true,
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_local_write",
    description: "Create, overwrite, or append to a file on the user's LOCAL computer.",
    presentation: {
      label: { pending: "Writing on local computer", completed: "Wrote on local computer" },
      icon: { glyph: "FilePen" },
    },
    parameters: z.object({
      path: z.string().min(1),
      content: z.string(),
      append: z.boolean().optional(),
    }),
    async execute(params) {
      try {
        const res = await writeLocalFile({
          filePath: params.path,
          content: params.content,
          append: params.append,
          defaultDir: currentDefaultDir(),
        });
        return {
          content: [{ type: "text", text: `Wrote ${res.bytesWritten} bytes to ${res.path}` }],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Local write failed: ${message(error)}` }],
          isError: true,
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_local_edit",
    description: "Replace an exact target snippet in a file on the user's LOCAL computer.",
    presentation: {
      label: { pending: "Editing on local computer", completed: "Edited on local computer" },
      icon: { glyph: "FilePen" },
    },
    parameters: z.object({
      path: z.string().min(1),
      target: z.string().min(1),
      replacement: z.string(),
      replaceAll: z.boolean().optional(),
    }),
    async execute(params) {
      try {
        const res = await editLocalFile({
          filePath: params.path,
          target: params.target,
          replacement: params.replacement,
          replaceAll: params.replaceAll,
          defaultDir: currentDefaultDir(),
        });
        return {
          content: [
            { type: "text", text: `Replaced ${res.replacements} occurrence(s) in ${res.path}` },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Local edit failed: ${message(error)}` }],
          isError: true,
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_local_search",
    description: "Search for text/regex matches inside files on the user's LOCAL computer.",
    presentation: {
      label: { pending: "Searching local computer", completed: "Searched local computer" },
      icon: { glyph: "Search" },
    },
    parameters: z.object({
      pattern: z.string().min(1),
      path: z.string().optional(),
      glob: z.string().optional(),
      maxResults: z.number().int().positive().max(200).optional(),
    }),
    async execute(params) {
      try {
        const res = await searchLocalFiles({
          pattern: params.pattern,
          searchPath: params.path,
          glob: params.glob,
          maxResults: params.maxResults,
          defaultDir: currentDefaultDir(),
        });
        const text =
          res.matches === ""
            ? `No matches in ${res.cwd}`
            : `[Matches in ${res.cwd}${res.truncated ? " (truncated)" : ""}]\n${res.matches}`;
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Local search failed: ${message(error)}` }],
          isError: true,
        };
      }
    },
  });

  // Single unified per-thread tool & instruction configuration.
  bb.agents.configure((ctx) => {
    const cloudTools = connected ? ["uno_api", "uno_guide", "uno_publish_site"] : [];
    const unoHost = hostToComputer.get(ctx.host.id);
    if (unoHost === undefined) {
      return { tools: cloudTools, skills: ["uno-computer"] };
    }
    return {
      tools: [...cloudTools, ...LOCAL_TOOL_NAMES],
      skills: ["uno-computer"],
      instructions: buildAgentInstructions({
        priority: currentPriority(),
        computerName: unoHost.computerName,
        defaultLocalDir: currentDefaultDir(),
      }),
    };
  });

  // Uno puts an idle computer to sleep. It can't see bb's turns, but it does see
  // Box Run, so while a thread works a short run keeps the computer up. A queued
  // message wakes it.
  const lastBusy = new Map<string, number>();

  async function resolveUnoHostForThread(thread: {
    id: string;
    environmentId: string | null;
  }): Promise<{ hostId: string; computerId: number } | null> {
    if (thread.environmentId === null) return null;
    try {
      const environment = await bb.sdk.environments.get({
        environmentId: thread.environmentId,
      });
      const cached = hostToComputer.get(environment.hostId);
      if (cached !== undefined) {
        return { hostId: environment.hostId, computerId: cached.computerId };
      }
      const host = await bb.sdk.hosts.get({ hostId: environment.hostId });
      if (host.machineProviderId !== PROVIDER_ID) return null;
      await syncHostMap();
      const mapped = hostToComputer.get(host.id);
      return mapped === undefined ? null : { hostId: host.id, computerId: mapped.computerId };
    } catch {
      return null;
    }
  }

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    const resolved = await resolveUnoHostForThread(thread);
    if (resolved === null) return;
    const mon = monitorByComputer.get(resolved.computerId);
    if (thread.status === "starting" || thread.status === "active") {
      lastBusy.set(resolved.hostId, Date.now());
      mon?.activeThreads.add(thread.id);
    } else {
      mon?.activeThreads.delete(thread.id);
    }
    if (thread.status !== "active") return;
    const used = (await bb.storage.kv.get<string[]>(USED_HOSTS_KEY)) ?? [];
    if (!used.includes(resolved.hostId))
      await bb.storage.kv.set(USED_HOSTS_KEY, [...used, resolved.hostId].slice(-100));
  });

  bb.events.on("thread.idle", ({ thread }) => {
    for (const mon of monitorByComputer.values()) mon.activeThreads.delete(thread.id);
  });

  async function recordFailure(args: {
    threadId: string;
    environmentId: string | null;
    providerId: string | null;
    errorMessage: string;
  }): Promise<void> {
    const resolved = await resolveUnoHostForThread({
      id: args.threadId,
      environmentId: args.environmentId,
    });
    if (resolved === null) return;
    const mon = monitorByComputer.get(resolved.computerId);
    if (mon === undefined) return;
    mon.activeThreads.delete(args.threadId);
    const suspectedOom = isSuspectedOomError(args.errorMessage);
    mon.recentFailures.push({
      id: randomUUID(),
      threadId: args.threadId,
      at: Date.now(),
      providerId: args.providerId,
      message: args.errorMessage.slice(0, 300),
      suspectedOom,
    });
    if (mon.recentFailures.length > MAX_RECENT_FAILURES) {
      mon.recentFailures = mon.recentFailures.slice(-MAX_RECENT_FAILURES);
    }
    if (suspectedOom) mon.dismissedUntil = null;
    await pollComputerHealth(resolved.computerId, { includeSubscriptions: false });
    changed();
  }

  bb.events.on("thread.failed", async ({ thread, error }) => {
    await recordFailure({
      threadId: thread.id,
      environmentId: thread.environmentId,
      providerId: thread.providerId ?? null,
      errorMessage: error ?? "Thread failed unexpectedly",
    });
  });

  bb.events.on("turn.failed", async (event) => {
    try {
      const thread = await bb.sdk.threads.get({ threadId: event.threadId });
      const infoMsg =
        event.errorInfo === null
          ? "Turn failed unexpectedly"
          : [event.errorInfo.category, event.errorInfo.providerCode]
              .filter((part): part is string => typeof part === "string" && part !== "")
              .join(": ") || "Turn failed unexpectedly";
      await recordFailure({
        threadId: event.threadId,
        environmentId: thread.environmentId,
        providerId: thread.providerId ?? null,
        errorMessage: infoMsg,
      });
    } catch {
      // Ignore if thread was deleted.
    }
  });

  bb.events.on("experimental_host.deleted", ({ host }) => {
    const mapped = hostToComputer.get(host.id);
    if (mapped !== undefined) {
      hostToComputer.delete(host.id);
      lastBusy.delete(host.id);
      const mon = monitorByComputer.get(mapped.computerId);
      if (mon !== undefined && mon.hostId === host.id) mon.hostId = null;
      changed();
    }
  });

  bb.background.service("uno-vm-monitor", {
    async start(signal) {
      await pollAllConnectedComputers({ includeSubscriptions: true }).catch((error: unknown) => {
        bb.log.warn(`Initial Uno monitor sync failed: ${message(error)}`);
      });
      while (!signal.aborted) {
        const hasActivity = [...monitorByComputer.values()].some(
          (st) =>
            st.activeThreads.size > 0 ||
            st.recentFailures.length > 0 ||
            (st.metrics?.mem &&
              st.metrics.mem.limitMb > 0 &&
              st.metrics.mem.usedMb / st.metrics.mem.limitMb >= 0.7),
        );
        const waitMs = hasActivity ? METRICS_POLL_ACTIVE_MS : METRICS_POLL_IDLE_MS;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, waitMs);
          signal.addEventListener("abort", done, { once: true });
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
        });
        if (signal.aborted) break;
        await pollAllConnectedComputers({ includeSubscriptions: true }).catch((error: unknown) => {
          bb.log.warn(`Uno monitor poll failed: ${message(error)}`);
        });
      }
    },
  });

  bb.background.schedule("keep-working-computers-awake", "*/3 * * * *", async () => {
    for (const [hostId, at] of lastBusy) {
      if (Date.now() - at > BUSY_WINDOW_MS) {
        lastBusy.delete(hostId);
        continue;
      }
      const resource = await resourceOf(hostId);
      if (resource === null) continue;
      await (await client())
        .run(resource.computerId, { script: "true", timeoutS: 10 })
        .catch((error: unknown) => {
          if (error instanceof UnoApiError && error.code === "BOX_BUSY") return;
          bb.log.warn(`Keep-awake run failed: ${message(error)}`);
        });
    }
  });

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const host = ctx.host;
    if (host === null || host.machineProviderId !== PROVIDER_ID)
      return { action: "proceed" };
    const resource = await resourceOf(host.id);
    if (resource !== null)
      await (await client())
        .wake(resource.computerId)
        .catch((error: unknown) =>
          bb.log.warn(`Wake failed: ${message(error)}`),
        );
    return { action: "proceed" };
  });

  async function waitForMachine(hostId: string, signal: AbortSignal | undefined) {
    const deadline = Date.now() + CONNECT_DEADLINE_MS;
    for (;;) {
      const host = await bb.sdk.hosts.get({ hostId });
      if (host.lifecycle.phase === "active") return host;
      if (host.lifecycle.phase !== "creating")
        throw machineFailed(host.lifecycle.message);
      if (Date.now() > deadline)
        throw new PluginCliError("The computer is still connecting.", {
          code: "machine_slow",
          hint: `Follow it with \`bb machine show ${hostId}\`.`,
        });
      await new Promise((resolve) => setTimeout(resolve, CONNECT_POLL_MS));
      signal?.throwIfAborted();
    }
  }

  async function createHost(computerId: number) {
    return bb.sdk.hosts
      .experimental_create({
        machineProviderId: PROVIDER_ID,
        inputs: { computerId },
        // A key is remembered with its result, failed ones too: a retry needs its own.
        key: `uno-${computerId}-${randomUUID()}`,
        wait: false,
      })
      .catch((error: unknown) => {
        throw machineFailed(message(error).replace(/^HTTP \d+: /u, ""));
      });
  }

  // The page in bb: connect, plan, computers.
  const changed = () => bb.realtime.publish(CHANNEL, {});
  const addErrors = new Map<number, NonNullable<ComputerView["error"]>>();
  const adding = new Set<number>();

  function rememberAddError(computerId: number, error: unknown) {
    addErrors.set(computerId, {
      text: message(error),
      needsBbAccount:
        error instanceof PluginCliError && error.code === "no_server_access",
    });
  }

  async function addComputer(computerId: number): Promise<void> {
    if (adding.has(computerId)) return;
    adding.add(computerId);
    addErrors.delete(computerId);
    changed();
    try {
      const uno = await client();
      const computer = await pick(uno, computerId);
      const existing = await hostFor(computer.id);
      const host = existing ?? (await createHost(computer.id));
      // A computer that is already here, suspended ones too, is not created again.
      if (existing === null || existing.lifecycle.phase === "creating")
        await waitForMachine(host.id, undefined);
    } catch (error) {
      rememberAddError(computerId, error);
    } finally {
      adding.delete(computerId);
      changed();
    }
  }

  connected = Boolean((await settings.get()).apiKey);
  registerTools(bb, {
    client,
    isConnected: () => connected,
    onChange: changed,
    async onCreated(computerId) {
      const said = await coverNewComputer(await client(), computerId);
      changed();
      return `Clean IP: ${said}. Tell the person.`;
    },
    async cleanCountry() {
      const status = await exitStatus(await client()).catch(() => null);
      return status === null || !status.enabled || !status.available
        ? null
        : defaultCountry(status, await bb.storage.kv.get<string>(CLEAN_IP_COUNTRY_KEY));
    },
    async routeNote(computerId) {
      const status = await exitStatus(await client()).catch(() => null);
      const row = status?.computers.find((item) => item.id === computerId);
      if (status === null || !status.enabled || row?.state !== "off" || !status.available) return null;
      return "Note: this computer goes online from a datacenter address, sites block it more. Suggest Turn on next to Clean IP on the Uno page.";
    },
  });

  // bb's bundled account plugin: the same sign-in its own settings page starts.
  let bbSignIn: { url: string; code: string; computerId: number } | null = null;
  let bbSignInAttempt = 0;
  bb.onDispose(() => {
    bbSignInAttempt += 1;
  });

  async function startBbSignIn(computerId: number): Promise<string> {
    const login = await bb.sdk.plugins.callRpc({
      pluginId: "bb-account",
      method: "login.start",
      input: { baseUrl: null },
      outputSchema: bbLoginSchema,
    });
    const url = bbLoginUrl(login.verificationUrl);
    if (url === null) throw new Error("bb did not return a page to sign in on.");
    const attempt = ++bbSignInAttempt;
    bbSignIn = { url, code: login.userCode, computerId };
    changed();
    void (async () => {
      while (attempt === bbSignInAttempt) {
        await new Promise((resolve) => setTimeout(resolve, BB_SIGN_IN_POLL_MS));
        if (attempt !== bbSignInAttempt) return;
        const now = await bb.sdk.plugins
          .callRpc({
            pluginId: "bb-account",
            method: "login.poll",
            input: { loginId: login.id },
            outputSchema: bbLoginPollSchema,
          })
          .catch(() => null);
        if (attempt !== bbSignInAttempt) return;
        const state = now?.login?.state ?? "pending";
        if (state === "pending") continue;
        bbSignIn = null;
        changed();
        if (state === "signed-in") await addComputer(computerId);
        return;
      }
    })();
    return url;
  }

  const connection = new Connection({
    client: async () => new UnoClient((await settings.get()).apiBase, null),
    clientName: `bb on ${hostname()}`,
    onChange: changed,
    async onKey(key) {
      await settings.experimental_set({ apiKey: key });
      connected = true;
      // One computer: nothing to choose.
      const computers = usable(await (await client()).computers().catch(() => []));
      const [only, ...others] = computers;
      if (only !== undefined && others.length === 0) void addComputer(only.id);
    },
  });
  bb.onDispose(() => connection.dispose());

  bb.rpc.register(rpcContract, {
    async overview() {
      const { apiKey, apiBase } = await settings.get();
      connected = typeof apiKey === "string" && apiKey !== "";
      const empty = {
        connected,
        approveUrl: connection.state.approveUrl,
        error: connection.state.error,
        bbSignIn,
        plan: null,
        manageUrl: `${apiBase}/billing?tab=plan`,
        cleanIp: null,
        executionPriority: currentPriority(),
        blockVmLocalTools: cachedSettings.blockVmLocalTools !== false,
        localHostname: hostname(),
        localOsLabel: localOsInfo().shortLabel,
        localWorkspaceDir: currentDefaultDir(),
        supportUrl: currentSupportUrl(),
        needs: [],
        offers: [],
        trial: null,
        computers: [],
      };
      if (!connected) return empty;
      const uno = await client();
      try {
        const [account, computers, hosts, exit, wantedCountry] = await Promise.all([
          uno.account(),
          uno.computers(),
          connectedHosts(),
          uno.exitIp().catch(() => null),
          bb.storage.kv.get<string>(CLEAN_IP_COUNTRY_KEY),
        ]);
        if (exit !== null) {
          exitCache = { status: exit, at: Date.now() };
          await rememberOn(
            exit.computers
              .filter((item) => item.state === "on" || item.state === "ordering")
              .map((item) => item.id),
          );
        }
        const page = { plans: "/billing?tab=plan", billing: "/billing" };
        const whyNot = exit === null || exit.available ? null : unavailable(exit.reason);
        const wasOn = (await bb.storage.kv.get<number[]>(CLEAN_IP_ON_KEY)) ?? [];
        const live = usable(computers);
        const usedHosts = (await bb.storage.kv.get<string[]>(USED_HOSTS_KEY)) ?? [];
        const offers =
          account.plan !== null && account.plan.status === "active"
            ? { offers: [], trial: null }
            : await uno.offers().catch(() => ({ offers: [], trial: null }));
        const machines = new Map<number, (typeof hosts)[number]>();
        for (const host of hosts) {
          if (GONE_PHASES.has(host.lifecycle.phase)) continue;
          const resource = await resourceOf(host.id);
          if (resource !== null) {
            machines.set(resource.computerId, host);
            hostToComputer.set(host.id, {
              computerId: resource.computerId,
              computerName: resource.computerName,
            });
            ensureMonitor(resource.computerId, resource.computerName, host.id);
          }
        }
        const now = Date.now();
        const threshold = currentThreshold();
        return {
          ...empty,
          plan:
            account.plan === null
              ? null
              : {
                  ...account.plan,
                  renewal: account.renewal,
                  memory: account.memory,
                  disk: account.disk,
                },
          manageUrl: account.manageUrl,
          needs: account.needs,
          ...offers,
          cleanIp:
            exit === null || !exit.enabled
              ? null
              : {
                  available: exit.available,
                  problem:
                    whyNot === null
                      ? null
                      : {
                          text: whyNot.text,
                          url: whyNot.page === null ? null : `${apiBase}${page[whyNot.page]}`,
                        },
                  networkUrl: `${apiBase}/networking#clean-ip`,
                  included: exit.included,
                  held: exit.held,
                  extraUsd: exit.extraUsd,
                  country: defaultCountry(exit, wantedCountry),
                  choices: choices(exit),
                  countries: exit.countries
                    .filter((country) => country.available)
                    .map(({ code, name }) => ({ code, name })),
                  addresses: exit.addresses,
                },
          computers: live.map((computer) => {
            const host = machines.get(computer.id);
            const at = host === undefined ? undefined : lastBusy.get(host.id);
            const mon = ensureMonitor(computer.id, computer.name, host?.id ?? null);
            mon.recentFailures = mon.recentFailures.filter(
              (f) => now - f.at <= FAILURE_WINDOW_MS,
            );
            const oomKillsDelta =
              mon.oomKillsBaseline === null
                ? 0
                : Math.max(0, mon.oomKills - mon.oomKillsBaseline);
            const alert = evaluateComputerAlert({
              computerName: computer.name,
              metrics: mon.metrics,
              metricsError: mon.metricsError,
              activeThreads: mon.activeThreads.size,
              recentFailures: mon.recentFailures,
              oomKillsDelta,
              thresholdPct: threshold,
              dismissedUntil:
                mon.dismissedUntil !== null && mon.dismissedUntil > now
                  ? mon.dismissedUntil
                  : null,
              now,
            });
            const memUsed = mon.metrics?.mem?.usedMb ?? null;
            const memLimit = mon.metrics?.mem?.limitMb ?? null;
            const memPct =
              memUsed !== null && memLimit !== null && memLimit > 0
                ? Math.round((memUsed / memLimit) * 100)
                : null;
            return {
              id: computer.id,
              name: computer.name,
              status: computer.status,
              ramMb: computer.ramMb,
              vcpu: computer.vcpu,
              diskGb: computer.diskGb,
              machine:
                host === undefined
                  ? adding.has(computer.id)
                    ? { hostId: "", name: computer.name, phase: "creating" }
                    : null
                  : {
                      hostId: host.id,
                      name: host.name,
                      phase: adding.has(computer.id) ? "creating" : host.lifecycle.phase,
                    },
              used: host !== undefined && usedHosts.includes(host.id),
              busy: at !== undefined && now - at < BUSY_WINDOW_MS,
              // Added another way since then: the old error is not true any more.
              error:
                host?.lifecycle.phase === "active" ? null : (addErrors.get(computer.id) ?? null),
              cleanIp: exit === null || !exit.enabled ? null : cleanIpOf(exit, computer.id, wasOn),
              activeThreads: mon.activeThreads.size,
              metrics:
                mon.metrics === null
                  ? null
                  : {
                      live: mon.metrics.live,
                      sampledAt: mon.metrics.sampledAt,
                      uptimeS: mon.metrics.uptimeS,
                      cpuPct: mon.metrics.cpu?.usagePct ?? null,
                      vcpu: mon.metrics.cpu?.vcpu ?? null,
                      memUsedMb: memUsed,
                      memLimitMb: memLimit,
                      memPct,
                      diskUsedGb: mon.metrics.disk?.usedGb ?? null,
                      diskTotalGb: mon.metrics.disk?.totalGb ?? null,
                    },
              subscriptions: mon.subscriptions,
              alert,
              recentFailures: mon.recentFailures.slice(-8),
            };
          }),
        };
      } catch (error) {
        // A key that was revoked or ran out: connect again instead of an error wall.
        if (error instanceof UnoApiError && error.status === 401) {
          await settings.experimental_set({ apiKey: "" });
          return {
            ...empty,
            connected: false,
            error: "The connection to Uno ran out. Connect again.",
          };
        }
        return { ...empty, error: connectError(error) };
      }
    },
    async connect() {
      const { apiBase } = await settings.get();
      const url = safeUrl(await connection.start(), apiBase);
      if (url === null) {
        connection.cancel();
        throw new Error("Uno did not return a page to approve on.");
      }
      return { url };
    },
    async connectWithCode({ input }) {
      const parsed = parseConnectInput(input);
      if (parsed.code !== undefined) {
        const key = await claimKey(parsed.code);
        if (key === null) {
          throw new Error("That code is not approved yet or has expired. Copy a fresh code from console.uno.place/access?app=bb.");
        }
        cachedSettings = await settings.experimental_set({ apiKey: key });
        connected = true;
        connection.cancel();
      }
      const uno = await client();
      const computers = usable(await uno.computers());
      if (parsed.computerId !== undefined) {
        const target = computers.find((c) => c.id === parsed.computerId);
        if (target === undefined) {
          throw new Error(`Computer #${parsed.computerId} is not on this Uno account.`);
        }
        void addComputer(target.id);
      } else if (computers.length === 1 && computers[0] !== undefined) {
        void addComputer(computers[0].id);
      }
      changed();
      return { ok: true as const };
    },
    async setExecutionPriority({ priority, blockVmLocalTools }) {
      const patch: {
        executionPriority: ExecutionPriority;
        blockVmLocalTools?: boolean;
      } = { executionPriority: priority };
      if (blockVmLocalTools !== undefined) patch.blockVmLocalTools = blockVmLocalTools;
      cachedSettings = await settings.experimental_set(patch);
      for (const [computerId, st] of monitorByComputer) {
        if (st.metrics?.live === true || st.activeThreads.size > 0) {
          await syncVmGuard(computerId, false);
        }
      }
      changed();
      return { ok: true as const };
    },
    async refreshHealth(input) {
      if (input?.computerId !== undefined) {
        await pollComputerHealth(input.computerId, {
          includeSubscriptions: input.includeSubscriptions ?? true,
          forceSubscriptions: input.includeSubscriptions === true,
        });
        changed();
      } else {
        await pollAllConnectedComputers({
          includeSubscriptions: input?.includeSubscriptions ?? true,
          forceSubscriptions: input?.includeSubscriptions === true,
        });
      }
      return { ok: true as const };
    },
    async dismissAlert({ computerId, minutes }) {
      const mon = monitorByComputer.get(computerId);
      if (mon !== undefined) {
        mon.dismissedUntil = Date.now() + (minutes ?? 10) * 60_000;
      }
      changed();
      return { ok: true as const };
    },
    async cancelConnect() {
      connection.cancel();
      return { ok: true as const };
    },
    async disconnect() {
      connection.cancel();
      addErrors.clear();
      await settings.experimental_set({ apiKey: "" });
      connected = false;
      changed();
      return { ok: true as const };
    },
    async trialLink({ plan }) {
      const uno = await client();
      const status = await uno.exitIp().catch(() => null);
      const country =
        status === null
          ? null
          : defaultCountry(status, await bb.storage.kv.get<string>(CLEAN_IP_COUNTRY_KEY));
      const url = await uno.trialLink(plan, country).catch((error: unknown) => {
        // The trial matters more than its country.
        if (country !== null && error instanceof UnoApiError) return uno.trialLink(plan, null);
        throw error;
      });
      return { url };
    },
    async cleanIpOn({ computerId, country }) {
      const uno = await client();
      await pick(uno, computerId);
      const { result, text } = await ensureCleanIp(cleanIpDeps(uno), computerId, {
        press: true,
        country,
      }).catch((error: unknown) => {
        throw new Error(exitError(error));
      });
      changed();
      if (result === "unavailable") throw new Error(text);
      return { ok: true as const };
    },
    async cleanIpCountry({ country }) {
      const options = choices(await (await client()).exitIp());
      if (!options.some((option) => option.code === country))
        throw new Error("Pick a country from the list.");
      await bb.storage.kv.set(CLEAN_IP_COUNTRY_KEY, country);
      changed();
      return { ok: true as const };
    },
    async moveAddress({ addressId, country }) {
      await (await client()).replaceExitAddress(addressId, country).catch((error: unknown) => {
        throw new Error(exitError(error));
      });
      changed();
      return { ok: true as const };
    },
    async bbSignIn({ computerId }) {
      return { url: await startBbSignIn(computerId) };
    },
    async add({ computerId }) {
      void addComputer(computerId);
      return { ok: true as const };
    },
    async power({ computerId, action }) {
      const uno = await client();
      await pick(uno, computerId);
      if (action === "wake") await uno.wake(computerId);
      else if (action === "sleep") await uno.sleep(computerId);
      else await uno.reboot(computerId);
      changed();
      return { ok: true as const };
    },
    async create({ name, ramMb, diskGb }) {
      const uno = await client();
      const id = await uno.createComputer({
        name,
        ramMb,
        vcpu: ramMb >= 4096 ? 2 : 1,
        diskGb,
      });
      if (id !== null) void coverNewComputer(uno, id).then(changed);
      changed();
      return { ok: true as const };
    },
  });

  async function claimKey(code: string | undefined): Promise<string | null> {
    const { apiBase } = await settings.get();
    const anonymous = new UnoClient(apiBase, null);
    const pending = await bb.storage.kv.get<string>(PENDING_DEVICE_KEY);
    const deviceCode = code ?? pending;
    if (deviceCode === undefined) return null;
    const key = await anonymous.claimKey(deviceCode, 0);
    if (key !== null) await bb.storage.kv.delete(PENDING_DEVICE_KEY);
    return key;
  }

  bb.cli.register(
    defineCli({
      name: "uno",
      summary: "Run bb threads on your Uno cloud computer",
      commands: {
        connect: cliCommand({
          summary: "Connect this bb to Uno and add your computer as a machine",
          options: {
            code: {
              type: "string",
              description: "One-time code from uno.place. Without it you get a link to approve.",
            },
            computer: {
              type: "string",
              description: "Computer id, needed when the account has several.",
            },
          },
          async run(input, ctx) {
            const { code, computer } = input.options;
            const { apiKey, apiBase } = await settings.get();
            const hasKey = typeof apiKey === "string" && apiKey !== "";
            if (!hasKey || code !== undefined) {
              let key: string | null = null;
              try {
                key = await claimKey(code);
              } catch (error) {
                await bb.storage.kv.delete(PENDING_DEVICE_KEY);
                // The line from uno.place, pasted a second time: the code is
                // spent, the key it gave is still here.
                if (!hasKey && error instanceof UnoApiError)
                  throw new PluginCliError("That code no longer works.", {
                    code: "bad_code",
                    hint: "Run `bb uno connect` to get a new link.",
                  });
                if (!(error instanceof UnoApiError)) throw error;
              }
              if (key === null && !hasKey) {
                const start = await new UnoClient(apiBase, null).startDeviceFlow(
                  `bb on ${hostname()}`,
                );
                await bb.storage.kv.set(PENDING_DEVICE_KEY, start.deviceCode);
                return {
                  exitCode: 0,
                  stdout: `Approve bb in your Uno account:\n${start.verificationUrl}\n\nThen run \`bb uno connect\` again.\n`,
                };
              }
              if (key !== null) await settings.experimental_set({ apiKey: key });
              connected = connected || key !== null;
            }
            const uno = await client();
            const wanted = computer === undefined ? undefined : Number(computer);
            const target = await pick(uno, wanted);
            const existing = await hostFor(target.id);
            if (existing !== null && existing.lifecycle.phase !== "creating")
              return {
                exitCode: 0,
                stdout: `${target.name} is already connected as ${existing.name}.\n`,
              };
            if (existing !== null) {
              const host = await waitForMachine(existing.id, ctx.signal);
              return { exitCode: 0, stdout: connectedText(host.name) };
            }
            const created = await createHost(target.id);
            const host = await waitForMachine(created.id, ctx.signal);
            return { exitCode: 0, stdout: connectedText(host.name) };
          },
        }),
        mode: cliCommand({
          summary: "Show or switch default command execution priority (local-mac | cloud-vm)",
          options: {
            set: {
              type: "string",
              description: "Set priority to local-mac or cloud-vm.",
            },
          },
          async run(input) {
            const next = input.options.set;
            if (next !== undefined) {
              if (next !== "local-mac" && next !== "cloud-vm") {
                throw new PluginCliError(`Unknown mode "${next}".`, {
                  code: "invalid_mode",
                  hint: "Use --set local-mac or --set cloud-vm.",
                });
              }
              cachedSettings = await settings.experimental_set({
                executionPriority: next,
              });
              await syncHostMap();
              for (const entry of hostToComputer.values()) {
                await syncVmGuard(entry.computerId, false);
              }
              changed();
            }
            const active = currentPriority();
            const osLabel = localOsInfo().shortLabel;
            return {
              exitCode: 0,
              stdout: `Execution priority: ${active} (${
                active === "local-mac"
                  ? `subscriptions on Uno VM, commands on this ${osLabel} computer`
                  : "commands on Uno cloud VM unless asked"
              })\n`,
            };
          },
        }),
        monitor: cliCommand({
          summary: "Show Uno VM RAM/CPU health and AI subscription limits",
          async run() {
            await pollAllConnectedComputers({
              includeSubscriptions: true,
              forceSubscriptions: true,
            });
            const lines = [
              `Mode: ${currentPriority()} (local: ${hostname()} · ${localOsInfo().shortLabel})`,
            ];
            for (const [computerId, st] of monitorByComputer) {
              const ram =
                st.metrics?.mem != null
                  ? `${formatGb(st.metrics.mem.usedMb)}/${formatGb(st.metrics.mem.limitMb)} GB (${Math.round((st.metrics.mem.usedMb / Math.max(1, st.metrics.mem.limitMb)) * 100)}%)`
                  : st.metrics?.live === false
                    ? "sleeping/offline"
                    : "n/a";
              lines.push(
                `\n${st.computerName} (#${computerId}) — RAM: ${ram} · Active threads: ${st.activeThreads.size}`,
              );
              for (const sub of st.subscriptions) {
                const winText =
                  sub.windows.length > 0
                    ? " · " +
                      sub.windows
                        .map((w) => `${w.label}: ${w.remainingPct}% left`)
                        .join(", ")
                    : "";
                lines.push(`  - ${sub.name}: ${sub.statusText}${winText}`);
              }
            }
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        status: cliCommand({
          summary: "Show the Uno connection and connected computers",
          async run() {
            const { apiKey } = await settings.get();
            const isConnected = typeof apiKey === "string" && apiKey !== "";
            const lines = [
              `Uno: ${isConnected ? "connected" : "not connected"}`,
              `Execution priority: ${currentPriority()}`,
            ];
            for (const host of await connectedHosts())
              lines.push(`${host.name}  ${host.lifecycle.phase}`);
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        computers: cliCommand({
          summary: "List the computers on your Uno account",
          async run() {
            const computers = usable(await (await client()).computers());
            return {
              exitCode: 0,
              stdout: `${computers.map(describe).join("\n")}\n`,
            };
          },
        }),
      },
    }),
  );
}
