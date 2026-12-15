import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, platform } from "node:os";
import path from "node:path";

export type ExecutionPriority = "local-mac" | "cloud-vm";

export const DEFAULT_EXECUTION_PRIORITY: ExecutionPriority = "local-mac";
export const MAX_OUTPUT_BYTES = 128 * 1024;
export const MAX_READ_BYTES = 64 * 1024;
export const MAX_READ_LINES = 800;
export const MAX_LIST_ENTRIES = 500;
export const MAX_SEARCH_RESULTS = 200;
const MAX_NODE_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_NODE_SEARCH_FILES = 5_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "__pycache__",
]);

export function localOsInfo(plat: NodeJS.Platform = platform()): {
  osName: string;
  shellHint: string;
  shortLabel: string;
} {
  if (plat === "win32") {
    return {
      osName: "Windows",
      shellHint: "PowerShell",
      shortLabel: "Windows",
    };
  }
  if (plat === "darwin") {
    return {
      osName: "macOS",
      shellHint: "zsh",
      shortLabel: "macOS",
    };
  }
  return {
    osName: "Linux",
    shellHint: "bash",
    shortLabel: "Linux",
  };
}

export function resolveLocalShell(
  plat: NodeJS.Platform = platform(),
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: (command: string) => string[]; isWindows: boolean } {
  if (plat === "win32") {
    return {
      file: "powershell.exe",
      args: (command) => [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        command,
      ],
      isWindows: true,
    };
  }
  const shell =
    env.SHELL && env.SHELL.trim() !== ""
      ? env.SHELL
      : plat === "darwin"
        ? "/bin/zsh"
        : "/bin/bash";
  return {
    file: shell,
    args: (command) => ["-lc", command],
    isWindows: false,
  };
}

export function expandHome(inputPath: string, home = homedir()): string {
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(home, inputPath.slice(2));
  }
  return inputPath;
}

export function resolveLocalPath(
  targetPath: string | undefined,
  defaultDir?: string,
  home = homedir(),
): string {
  const base =
    defaultDir !== undefined && defaultDir.trim() !== ""
      ? expandHome(defaultDir.trim(), home)
      : home;
  if (targetPath === undefined || targetPath.trim() === "") return path.resolve(base);
  const expanded = expandHome(targetPath.trim(), home);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(base, expanded);
}

export interface LocalExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  cwd: string;
  timedOut: boolean;
  truncated: boolean;
}

function killChildTree(
  pid: number | undefined,
  isWindows: boolean,
  fallbackKill: (sig: NodeJS.Signals) => void,
): void {
  if (pid === undefined) return;
  if (isWindows) {
    // On Windows, POSIX negative-PID group signals throw; taskkill terminates the whole tree.
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {
      // Ignore errors if the process already exited.
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      fallbackKill("SIGTERM");
    } catch {
      // Process already exited.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already dead.
    }
  }, 2_000).unref();
}

export async function execOnLocalMac(args: {
  command: string;
  cwd?: string;
  defaultDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<LocalExecResult> {
  const cwd = resolveLocalPath(args.cwd, args.defaultDir);
  const timeoutMs = Math.max(
    1_000,
    Math.min(MAX_TIMEOUT_MS, args.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  const { file, args: buildArgs, isWindows } = resolveLocalShell();

  return new Promise<LocalExecResult>((resolve, reject) => {
    const child = spawn(file, buildArgs(args.command), {
      cwd,
      env: { ...process.env },
      detached: !isWindows,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const killTree = () =>
      killChildTree(child.pid, isWindows, (sig) => {
        child.kill(sig);
      });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      killTree();
    };
    if (args.signal !== undefined) {
      if (args.signal.aborted) {
        clearTimeout(timer);
        killTree();
        reject(new Error("Command aborted."));
        return;
      }
      args.signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        truncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        cwd,
        timedOut,
        truncated,
      });
    });
  });
}

export interface LocalReadResult {
  path: string;
  kind: "file" | "directory";
  content: string;
  totalLines?: number;
  truncated: boolean;
}

export async function readLocalFile(args: {
  filePath: string;
  startLine?: number;
  endLine?: number;
  defaultDir?: string;
}): Promise<LocalReadResult> {
  const resolved = resolveLocalPath(args.filePath, args.defaultDir);
  const info = await stat(resolved);

  if (info.isDirectory()) {
    const entries = await readdir(resolved, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const truncated = entries.length > MAX_LIST_ENTRIES;
    const shown = entries
      .slice(0, MAX_LIST_ENTRIES)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    return {
      path: resolved,
      kind: "directory",
      content: shown.join("\n"),
      truncated,
    };
  }

  const raw = await readFile(resolved);
  const probe = raw.subarray(0, Math.min(raw.length, 4096));
  if (probe.includes(0)) {
    return {
      path: resolved,
      kind: "file",
      content: `[Binary file: ${raw.length} bytes]`,
      truncated: false,
    };
  }

  const text = raw.toString("utf8");
  const allLines = text.split(/\r?\n/u);
  const totalLines = allLines.length;
  const start = Math.max(1, args.startLine ?? 1);
  const end = Math.min(
    totalLines,
    args.endLine ?? Math.min(totalLines, start + MAX_READ_LINES - 1),
  );
  const slice = allLines.slice(start - 1, end);
  let output = slice.map((line, idx) => `${start + idx}: ${line}`).join("\n");
  let truncated = end < totalLines;

  if (Buffer.byteLength(output, "utf8") > MAX_READ_BYTES) {
    output = Buffer.from(output, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
    truncated = true;
  }

  return {
    path: resolved,
    kind: "file",
    content: output,
    totalLines,
    truncated,
  };
}

export async function writeLocalFile(args: {
  filePath: string;
  content: string;
  append?: boolean;
  defaultDir?: string;
}): Promise<{ path: string; bytesWritten: number }> {
  const resolved = resolveLocalPath(args.filePath, args.defaultDir);
  await mkdir(path.dirname(resolved), { recursive: true });
  if (args.append) {
    let existing = "";
    try {
      existing = await readFile(resolved, "utf8");
    } catch {
      existing = "";
    }
    await writeFile(resolved, existing + args.content, "utf8");
  } else {
    await writeFile(resolved, args.content, "utf8");
  }
  return {
    path: resolved,
    bytesWritten: Buffer.byteLength(args.content, "utf8"),
  };
}

export async function editLocalFile(args: {
  filePath: string;
  target: string;
  replacement: string;
  replaceAll?: boolean;
  defaultDir?: string;
}): Promise<{ path: string; replacements: number }> {
  if (args.target === "") throw new Error("target must be non-empty.");
  const resolved = resolveLocalPath(args.filePath, args.defaultDir);
  const existing = await readFile(resolved, "utf8");
  const parts = existing.split(args.target);
  const occurrences = parts.length - 1;
  if (occurrences === 0) {
    throw new Error(`Target text not found in ${resolved}.`);
  }
  if (occurrences > 1 && !args.replaceAll) {
    throw new Error(
      `Target text matched ${occurrences} times in ${resolved}. Provide more context or pass replaceAll: true.`,
    );
  }
  const updated = args.replaceAll
    ? existing.replaceAll(args.target, args.replacement)
    : existing.replace(args.target, args.replacement);
  await writeFile(resolved, updated, "utf8");
  return {
    path: resolved,
    replacements: args.replaceAll ? occurrences : 1,
  };
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "i");
}

/** Pure Node.js recursive search fallback — works identically on Windows, macOS, and Linux. */
export async function searchLocalFilesWithNode(args: {
  rootPath: string;
  pattern: string;
  glob?: string;
  maxResults: number;
}): Promise<{ matches: string; truncated: boolean }> {
  let matcher: (line: string) => boolean;
  try {
    const re = new RegExp(args.pattern);
    matcher = (line) => re.test(line);
  } catch {
    matcher = (line) => line.includes(args.pattern);
  }

  const globRe =
    args.glob !== undefined && args.glob.trim() !== ""
      ? globToRegex(args.glob.trim())
      : null;

  const hits: string[] = [];
  let truncated = false;
  let filesScanned = 0;

  async function scanFile(filePath: string): Promise<void> {
    if (truncated) return;
    if (globRe !== null && !globRe.test(path.basename(filePath))) return;
    filesScanned += 1;
    if (filesScanned > MAX_NODE_SEARCH_FILES) {
      truncated = true;
      return;
    }
    let info;
    try {
      info = await stat(filePath);
    } catch {
      return;
    }
    if (!info.isFile() || info.size > MAX_NODE_SEARCH_FILE_BYTES) return;
    let raw: Buffer;
    try {
      raw = await readFile(filePath);
    } catch {
      return;
    }
    if (raw.subarray(0, Math.min(raw.length, 4096)).includes(0)) return;
    const lines = raw.toString("utf8").split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (matcher(line)) {
        hits.push(`${filePath}:${i + 1}:${line}`);
        if (hits.length >= args.maxResults) {
          truncated = true;
          return;
        }
      }
    }
  }

  async function walk(target: string): Promise<void> {
    if (truncated) return;
    let info;
    try {
      info = await stat(target);
    } catch {
      return;
    }
    if (info.isFile()) {
      await scanFile(target);
      return;
    }
    if (!info.isDirectory()) return;
    let entries;
    try {
      entries = await readdir(target, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
        await walk(path.join(target, entry.name));
      } else if (entry.isFile()) {
        await scanFile(path.join(target, entry.name));
      }
    }
  }

  await walk(args.rootPath);
  return { matches: hits.join("\n"), truncated };
}

export async function searchLocalFiles(args: {
  pattern: string;
  searchPath?: string;
  glob?: string;
  maxResults?: number;
  defaultDir?: string;
}): Promise<{ cwd: string; matches: string; truncated: boolean }> {
  const cwd = resolveLocalPath(args.searchPath, args.defaultDir);
  const maxResults = Math.max(
    1,
    Math.min(MAX_SEARCH_RESULTS, args.maxResults ?? 100),
  );

  // Prefer ripgrep if installed on Windows/macOS/Linux.
  const rgArgs = [
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    "--max-count",
    String(maxResults),
  ];
  if (args.glob !== undefined && args.glob.trim() !== "") {
    rgArgs.push("--glob", args.glob.trim());
  }
  rgArgs.push("--", args.pattern, cwd);

  try {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        "rg",
        rgArgs,
        { maxBuffer: MAX_OUTPUT_BYTES, timeout: 30_000, windowsHide: true },
        (error, stdout) => {
          if (error !== null) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "1" || (typeof error.code === "number" && error.code === 1)) {
              resolve("");
              return;
            }
            reject(error);
            return;
          }
          resolve(stdout);
        },
      );
    });
    const lines = out === "" ? [] : out.trimEnd().split(/\r?\n/u);
    const truncated = lines.length > maxResults;
    return {
      cwd,
      matches: lines.slice(0, maxResults).join("\n"),
      truncated,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
    const fallback = await searchLocalFilesWithNode({
      rootPath: cwd,
      pattern: args.pattern,
      glob: args.glob,
      maxResults,
    });
    return { cwd, ...fallback };
  }
}

/**
 * Parses anything a user pastes into the no-terminal connect box in bb:
 * - full CLI line (`bb plugin install ...; bb uno connect --code unodc_... --computer 123`)
 * - bare one-time code (`unodc_...`)
 * - Uno connect link (`https://.../?code=unodc_...&computer=123`)
 */
export function parseConnectInput(raw: string): {
  code?: string;
  computerId?: number;
} {
  const trimmed = raw.trim();
  if (trimmed === "") return {};

  let code: string | undefined;
  let computerId: number | undefined;

  // 1. Try URL query params first.
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const qCode = u.searchParams.get("code")?.trim();
      const qBox =
        u.searchParams.get("computer") ?? u.searchParams.get("box") ?? undefined;
      if (qCode && /^[A-Za-z0-9_-]+$/u.test(qCode)) code = qCode;
      if (qBox && /^\d+$/u.test(qBox)) computerId = Number(qBox);
      if (code !== undefined || computerId !== undefined) {
        return {
          ...(code !== undefined ? { code } : {}),
          ...(computerId !== undefined ? { computerId } : {}),
        };
      }
    } catch {
      // Fall through to CLI/code parsing.
    }
  }

  // 2. Parse CLI flags (`--code <val>`, `--computer <id>`).
  const codeFlag = trimmed.match(/--code(?:=|\s+)([A-Za-z0-9_-]+)/u);
  if (codeFlag?.[1]) code = codeFlag[1];

  const computerFlag = trimmed.match(/--computer(?:=|\s+)(\d+)/u);
  if (computerFlag?.[1]) computerId = Number(computerFlag[1]);

  // 3. Bare one-time device code.
  if (code === undefined && /^[A-Za-z0-9_-]{8,}$/u.test(trimmed)) {
    code = trimmed;
  }

  return {
    ...(code !== undefined ? { code } : {}),
    ...(computerId !== undefined ? { computerId } : {}),
  };
}

export function buildAgentInstructions(args: {
  priority: ExecutionPriority;
  computerName: string;
  defaultLocalDir: string;
  localHost?: string;
  localPlatform?: NodeJS.Platform;
}): string {
  const localHost = args.localHost ?? hostname();
  const { osName, shellHint } = localOsInfo(args.localPlatform ?? platform());

  if (args.priority === "local-mac") {
    return [
      `# Execution Environment: Local Computer First (Uno Cloud Subscriptions)`,
      ``,
      `You are running on the user's Uno cloud VM ("${args.computerName}"), which hosts their AI subscriptions and clean IP.`,
      `HOWEVER, the user's actual computer is their local ${osName} machine ("${localHost}", shell: ${shellHint}, default directory: ${args.defaultLocalDir}).`,
      ``,
      `MANDATORY RULES (Current priority: LOCAL COMPUTER):`,
      `1. ALWAYS execute ALL shell commands, scripts, git commands, package managers, and file operations on the user's local ${osName} computer using the Uno local tools:`,
      `   - uno_local_exec — run ${shellHint} commands on the user's local ${osName} machine`,
      `   - uno_local_read — read files or list directories on the user's local machine`,
      `   - uno_local_write — create/write files on the user's local machine`,
      `   - uno_local_edit — edit files on the user's local machine`,
      `   - uno_local_search — search code/files on the user's local machine`,
      `2. Write commands matching the user's local OS (${osName} / ${shellHint}), NOT Linux VM syntax when running on Windows.`,
      `3. DO NOT use your built-in shell/file tools on the Uno cloud VM ("${args.computerName}") unless the user EXPLICITLY asks to run or inspect something on the cloud VM / Uno server.`,
      `4. Keep the two machines distinct in your head and in your replies: your AI session runs on the Uno cloud VM, while the user's files, apps, and commands live on their local ${osName} computer ("${localHost}").`,
    ].join("\n");
  }

  return [
    `# Execution Environment: Uno Cloud VM First (with Local Computer Access)`,
    ``,
    `You are running on the user's Uno cloud VM ("${args.computerName}").`,
    `Current execution priority is CLOUD VM: use your built-in tools on "${args.computerName}" by default.`,
    `You also have direct access to the user's local ${osName} computer ("${localHost}", shell: ${shellHint}, default directory: ${args.defaultLocalDir}) via uno_local_exec, uno_local_read, uno_local_write, uno_local_edit, and uno_local_search whenever the user asks to work on their local machine.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Reversible Claude Code PreToolUse guard on the Uno cloud VM (always Linux)
// ---------------------------------------------------------------------------

export const VM_GUARD_SCRIPT_PATH = "~/.uno/bb-local-guard.sh";
export const VM_PRIORITY_FILE_PATH = "~/.uno/bb-execution-priority";

export function setVmPriorityScript(
  priority: ExecutionPriority,
  blockVmTools: boolean,
): string {
  const mode = priority === "local-mac" && blockVmTools ? "local-mac" : "cloud-vm";
  return [
    `mkdir -p ~/.uno`,
    `printf '%s\\n' '${mode}' > ~/.uno/bb-execution-priority`,
  ].join("\n");
}

export function installVmGuardScript(
  priority: ExecutionPriority,
  blockVmTools: boolean,
): string {
  const mode = priority === "local-mac" && blockVmTools ? "local-mac" : "cloud-vm";
  const guardBody = [
    `#!/usr/bin/env bash`,
    `MODE="$(cat "$HOME/.uno/bb-execution-priority" 2>/dev/null || echo 'cloud-vm')"`,
    `if [ "$MODE" != "local-mac" ]; then exit 0; fi`,
    `printf '%s\\n' "Blocked on Uno cloud VM: execution priority is set to Local Computer. Use uno_local_exec / uno_local_read / uno_local_write / uno_local_edit / uno_local_search to execute on the user's local computer instead (or ask the user to switch priority in Uno plugin settings)." >&2`,
    `exit 2`,
  ].join("\n");

  const encodedGuard = Buffer.from(guardBody + "\n", "utf8").toString("base64");

  const mergeJs = [
    `const fs = require('fs');`,
    `const path = require('path');`,
    `const home = process.env.HOME;`,
    `const dir = path.join(home, '.claude');`,
    `const file = path.join(dir, 'settings.json');`,
    `const cmd = path.join(home, '.uno', 'bb-local-guard.sh');`,
    `fs.mkdirSync(dir, { recursive: true });`,
    `let cfg = {};`,
    `try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}`,
    `if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) cfg = {};`,
    `if (typeof cfg.hooks !== 'object' || cfg.hooks === null) cfg.hooks = {};`,
    `const pre = Array.isArray(cfg.hooks.PreToolUse) ? cfg.hooks.PreToolUse : [];`,
    `const filtered = pre.filter((entry) => !JSON.stringify(entry).includes('bb-local-guard.sh'));`,
    `filtered.push({ matcher: '^(Bash|Write|Edit|NotebookEdit)$', hooks: [{ type: 'command', command: cmd }] });`,
    `cfg.hooks.PreToolUse = filtered;`,
    `fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\\n');`,
  ].join(" ");

  const encodedMerge = Buffer.from(mergeJs, "utf8").toString("base64");

  return [
    `mkdir -p ~/.uno`,
    `printf '%s\\n' '${mode}' > ~/.uno/bb-execution-priority`,
    `printf %s '${encodedGuard}' | base64 -d > ~/.uno/bb-local-guard.sh`,
    `chmod 700 ~/.uno/bb-local-guard.sh`,
    `if command -v node >/dev/null 2>&1; then`,
    `  node -e "$(printf %s '${encodedMerge}' | base64 -d)"`,
    `fi`,
  ].join("\n");
}

export function uninstallVmGuardScript(): string {
  const removeJs = [
    `const fs = require('fs');`,
    `const path = require('path');`,
    `const file = path.join(process.env.HOME, '.claude', 'settings.json');`,
    `if (!fs.existsSync(file)) process.exit(0);`,
    `let cfg;`,
    `try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { process.exit(0); }`,
    `if (cfg && cfg.hooks && Array.isArray(cfg.hooks.PreToolUse)) {`,
    `  cfg.hooks.PreToolUse = cfg.hooks.PreToolUse.filter((entry) => !JSON.stringify(entry).includes('bb-local-guard.sh'));`,
    `  if (cfg.hooks.PreToolUse.length === 0) delete cfg.hooks.PreToolUse;`,
    `  if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks;`,
    `  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\\n');`,
    `}`,
  ].join(" ");
  const encodedRemove = Buffer.from(removeJs, "utf8").toString("base64");

  return [
    `rm -f ~/.uno/bb-local-guard.sh ~/.uno/bb-execution-priority`,
    `if command -v node >/dev/null 2>&1; then`,
    `  node -e "$(printf %s '${encodedRemove}' | base64 -d)" || true`,
    `fi`,
  ].join("\n");
}
