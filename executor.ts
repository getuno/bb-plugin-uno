import { gzipSync } from "node:zlib";
import type { MachineExecutor } from "@get-bb/plugin-sdk";
import { UnoApiError, type UnoClient, type UnoRun } from "./uno-client.js";

// Uno runs a script as `uno` (or `unowork` on a trial computer). On an Uno Work
// computer bb has to live under `unowork`: that is where the Claude and Codex
// sign-ins are. A plain server has no `unowork`, there it stays `uno`. `/run` has
// no stdin, so stdin travels inside the script: Uno never stores script text,
// and bb's stdin holds the enrollment credential. A script is capped at 64 KB
// and bb's installer alone is close to that, hence gzip.

const BUSY_RETRY_MS = 3_000;
const BUSY_DEADLINE_MS = 120_000;
const POLL_MS = 2_000;
const MAX_TIMEOUT_S = 3600;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function runScript(command: string[], stdin: string): string {
  const packed = gzipSync(Buffer.from(stdin, "utf8")).toString("base64");
  // sudo gives no login session, and bb's start and stop need `systemctl --user`.
  const inner = `export XDG_RUNTIME_DIR=/run/user/$(id -u); cd ~ && ${command.map(shellQuote).join(" ")}`;
  return [
    `run_as_unowork() {`,
    `  u="$(grep -m1 -xE '[a-z_][a-z0-9_-]{0,31}' /etc/uno-work/user 2>/dev/null || { id unowork >/dev/null 2>&1 && echo unowork; } || id -un)"`,
    `  if [ "$(id -un)" = "$u" ]; then sudo -n loginctl enable-linger "$u" >/dev/null 2>&1 || true; bash -lc "$1"; else sudo -n -H -u "$u" bash -lc "$1"; fi`,
    `}`,
    `printf %s ${packed} | base64 -d | gzip -dc | run_as_unowork ${shellQuote(inner)}`,
  ].join("\n");
}

/** Host ids are bb's own (`host_…`), still quoted: the script runs on a person's computer. */
export function uninstallScript(hostId: string): string {
  const id = shellQuote(hostId);
  return [
    `for unit in ~/.config/systemd/user/bb-host-daemon-*-${hostId.replaceAll(/[^a-zA-Z0-9_-]/gu, "")}.service; do`,
    `  [ -e "$unit" ] || continue`,
    `  systemctl --user disable --now "$(basename "$unit")" || true`,
    `  rm -f "$unit"`,
    `done`,
    `systemctl --user daemon-reload || true`,
    `for dir in ~/.bb-machines/*/; do`,
    `  if [ "$(cat "$dir/host-id" 2>/dev/null)" = ${id} ]; then rm -rf "$dir"; fi`,
    `done`,
  ].join("\n");
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
  });
}

export function unoExecutor(
  client: UnoClient,
  computerId: number,
  options: { now?: () => number; pollMs?: number; busyRetryMs?: number } = {},
): MachineExecutor {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? POLL_MS;
  const busyRetryMs = options.busyRetryMs ?? BUSY_RETRY_MS;
  return {
    async exec({ command, stdin, timeoutMs, signal, onOutput }) {
      const request = {
        script: runScript(command, stdin),
        timeoutS: Math.min(MAX_TIMEOUT_S, Math.ceil(timeoutMs / 1000)),
      };
      const busyUntil = now() + BUSY_DEADLINE_MS;
      let run: UnoRun;
      for (;;) {
        try {
          run = await client.run(computerId, request, signal);
          break;
        } catch (error) {
          const busy = error instanceof UnoApiError && error.code === "BOX_BUSY";
          if (!busy || now() > busyUntil) throw error;
          await delay(busyRetryMs, signal);
        }
      }
      while (run.exitCode === null) {
        await delay(pollMs, signal);
        run = await client.getRun(computerId, run.id, signal);
      }
      if (run.stdout !== "") onOutput(run.stdout);
      if (run.stderr !== "") onOutput(run.stderr);
      return { exitCode: run.exitCode };
    },
  };
}
