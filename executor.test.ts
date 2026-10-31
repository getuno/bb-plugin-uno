import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runScript, uninstallScript, unoExecutor } from "./executor.js";
import { UnoApiError, type UnoClient, type UnoRun } from "./uno-client.js";

const signal = new AbortController().signal;
const done = (exitCode: number, stdout = ""): UnoRun => ({
  id: "run_1",
  exitCode,
  stdout,
  stderr: "",
});

describe("runScript", () => {
  it("keeps stdin bytes and quoting intact", () => {
    const script = runScript(["sh", "-c", "cat; echo \"$1\"", "x", "it's"], "payload\n")
      .replace(/run_as_unowork\(\) \{[\s\S]*?\n\}/u, 'run_as_unowork() { sh -c "$1"; }')
      .replaceAll(/export XDG_RUNTIME_DIR=[^;]*; cd ~ && /gu, "");
    expect(execFileSync("sh", ["-c", script], { encoding: "utf8" })).toBe(
      "payload\nit's\n",
    );
  });

  it("does not leave the secret readable in the script", () => {
    expect(runScript(["true"], '{"credential":"secret"}')).not.toContain("secret");
  });

  it("fits bb's installer into the 64 KB script limit", () => {
    const installer = "if [ -n \"$x\" ]; then echo line; fi\n".repeat(2_000);
    expect(runScript(["sh", "-s"], installer).length).toBeLessThan(64 * 1024);
  });
});

describe("uninstallScript", () => {
  it("can't be turned into another command by a host id", () => {
    expect(uninstallScript("host_1; rm -rf ~")).not.toContain("= host_1; rm");
    expect(uninstallScript("host_1; rm -rf ~")).toContain("'host_1; rm -rf ~'");
  });
});

describe("unoExecutor", () => {
  it("waits for a run to finish and reports its output", async () => {
    const polls = [done(0, "installed\n")];
    const client = {
      run: async () => ({ ...done(0), exitCode: null }),
      getRun: async () => polls.shift(),
    } as unknown as UnoClient;
    const output: string[] = [];
    const result = await unoExecutor(client, 7, { pollMs: 1 }).exec({
      command: ["true"],
      stdin: "",
      timeoutMs: 1_000,
      signal,
      onOutput: (chunk) => output.push(chunk),
    });
    expect(result.exitCode).toBe(0);
    expect(output).toEqual(["installed\n"]);
  });

  it("retries while another run holds the computer", async () => {
    let calls = 0;
    const client = {
      run: async () => {
        calls += 1;
        if (calls === 1) throw new UnoApiError(409, "BOX_BUSY", "busy");
        return done(3);
      },
    } as unknown as UnoClient;
    const result = await unoExecutor(client, 7, { busyRetryMs: 1 }).exec({
      command: ["true"],
      stdin: "",
      timeoutMs: 1_000,
      signal,
      onOutput: () => undefined,
    });
    expect(result.exitCode).toBe(3);
  });

  it("does not hide other Uno errors", async () => {
    const client = {
      run: async () => {
        throw new UnoApiError(403, "FORBIDDEN", "no");
      },
    } as unknown as UnoClient;
    await expect(
      unoExecutor(client, 7).exec({
        command: ["true"],
        stdin: "",
        timeoutMs: 1_000,
        signal,
        onOutput: () => undefined,
      }),
    ).rejects.toThrow("no");
  });
});
