import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildAgentInstructions,
  editLocalFile,
  execOnLocalMac,
  expandHome,
  installVmGuardScript,
  localOsInfo,
  parseConnectInput,
  readLocalFile,
  resolveLocalShell,
  searchLocalFiles,
  searchLocalFilesWithNode,
  setVmPriorityScript,
  uninstallVmGuardScript,
  writeLocalFile,
} from "./local-mac.js";

describe("local-mac file and shell tools", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-uno-local-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("executes shell commands locally in the requested cwd", async () => {
    const res = await execOnLocalMac({
      command: "pwd && printf 'hello-mac'",
      cwd: tmpDir,
      timeoutMs: 10_000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toContain("hello-mac");
  });

  it("writes, reads, edits, lists, and searches files locally", async () => {
    const file = path.join(tmpDir, "nested", "notes.txt");
    await writeLocalFile({ filePath: file, content: "line one\nfoo bar\nline three\n" });

    const readRes = await readLocalFile({ filePath: file });
    expect(readRes.kind).toBe("file");
    expect(readRes.totalLines).toBe(4);
    expect(readRes.content).toContain("2: foo bar");

    const editRes = await editLocalFile({
      filePath: file,
      target: "foo bar",
      replacement: "baz qux",
    });
    expect(editRes.replacements).toBe(1);

    const searchRes = await searchLocalFiles({
      pattern: "baz qux",
      searchPath: tmpDir,
    });
    expect(searchRes.matches).toContain("baz qux");

    const dirRes = await readLocalFile({ filePath: tmpDir });
    expect(dirRes.kind).toBe("directory");
    expect(dirRes.content).toContain("nested/");
  });

  it("builds distinct instructions for local-mac vs cloud-vm priority", () => {
    const localInstr = buildAgentInstructions({
      priority: "local-mac",
      computerName: "arb-vm-1",
      defaultLocalDir: "/Users/misha",
      localHost: "misha-mac",
      localPlatform: "darwin",
    });
    expect(localInstr).toContain("MANDATORY RULES (Current priority: LOCAL COMPUTER)");
    expect(localInstr).toContain("uno_local_exec");
    expect(localInstr).toContain("arb-vm-1");
    expect(localInstr).toContain("misha-mac");

    const cloudInstr = buildAgentInstructions({
      priority: "cloud-vm",
      computerName: "arb-vm-1",
      defaultLocalDir: "/Users/misha",
    });
    expect(cloudInstr).toContain("Current execution priority is CLOUD VM");
    expect(cloudInstr).toContain("uno_local_exec");
  });

  it("installs, toggles, and cleanly uninstalls the reversible VM guard without clobbering user hooks", async () => {
    const fakeHome = path.join(tmpDir, "home");
    await mkdir(path.join(fakeHome, ".claude"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({
        theme: "dark",
        hooks: {
          PreToolUse: [{ matcher: "Custom", hooks: [{ type: "command", command: "/bin/true" }] }],
        },
      }),
    );

    const env = { ...process.env, HOME: fakeHome };
    execFileSync("bash", ["-c", installVmGuardScript("local-mac", true)], { env });

    const cfgAfterInstall = JSON.parse(
      await readFile(path.join(fakeHome, ".claude", "settings.json"), "utf8"),
    ) as { theme: string; hooks: { PreToolUse: unknown[] } };
    expect(cfgAfterInstall.theme).toBe("dark");
    expect(cfgAfterInstall.hooks.PreToolUse).toHaveLength(2);

    // In local-mac mode, guard exits 2 and redirects Claude to uno_local_*.
    const blocked = spawnSync(
      path.join(fakeHome, ".uno", "bb-local-guard.sh"),
      [],
      { env, encoding: "utf8" },
    );
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain("uno_local_exec");

    // Switching priority to cloud-vm allows built-in VM tools immediately.
    execFileSync("bash", ["-c", setVmPriorityScript("cloud-vm", true)], { env });
    const allowed = spawnSync(
      path.join(fakeHome, ".uno", "bb-local-guard.sh"),
      [],
      { env, encoding: "utf8" },
    );
    expect(allowed.status).toBe(0);

    // Uninstalling removes only our hook and preserves the user's own hook.
    execFileSync("bash", ["-c", uninstallVmGuardScript()], { env });
    const cfgAfterUninstall = JSON.parse(
      await readFile(path.join(fakeHome, ".claude", "settings.json"), "utf8"),
    ) as { theme: string; hooks: { PreToolUse: unknown[] } };
    expect(cfgAfterUninstall.theme).toBe("dark");
    expect(cfgAfterUninstall.hooks.PreToolUse).toHaveLength(1);
    expect(JSON.stringify(cfgAfterUninstall.hooks.PreToolUse)).not.toContain(
      "bb-local-guard.sh",
    );
  });

  it("handles Windows, macOS, and Linux shell selection, home paths, and pure-Node search", async () => {
    const winShell = resolveLocalShell("win32", {});
    expect(winShell.isWindows).toBe(true);
    expect(winShell.file).toBe("powershell.exe");
    expect(winShell.args("Get-ChildItem")).toContain("-Command");

    const macShell = resolveLocalShell("darwin", {});
    expect(macShell.isWindows).toBe(false);
    expect(macShell.file).toBe("/bin/zsh");

    const linuxShell = resolveLocalShell("linux", {});
    expect(linuxShell.isWindows).toBe(false);
    expect(linuxShell.file).toBe("/bin/bash");

    expect(localOsInfo("win32")).toMatchObject({ osName: "Windows", shellHint: "PowerShell" });
    expect(expandHome("~\\Desktop\\app", "/Users/test")).toBe(
      path.join("/Users/test", "Desktop\\app"),
    );

    const winInstr = buildAgentInstructions({
      priority: "local-mac",
      computerName: "arb-vm-1",
      defaultLocalDir: "C:\\Users\\alice",
      localHost: "alice-win",
      localPlatform: "win32",
    });
    expect(winInstr).toContain("Windows");
    expect(winInstr).toContain("PowerShell");

    // Pure-Node recursive search fallback (used on Windows when rg is absent).
    await writeLocalFile({
      filePath: path.join(tmpDir, "src", "app.ts"),
      content: "const target = 'win-mac-linux-ok';\n",
    });
    await writeLocalFile({
      filePath: path.join(tmpDir, "node_modules", "ignored.ts"),
      content: "const target = 'win-mac-linux-ok';\n",
    });
    const nodeSearch = await searchLocalFilesWithNode({
      rootPath: tmpDir,
      pattern: "win-mac-linux-ok",
      glob: "*.ts",
      maxResults: 20,
    });
    expect(nodeSearch.matches).toContain("app.ts:1:");
    expect(nodeSearch.matches).not.toContain("node_modules");
  });

  it("parses pasted full CLI commands, bare codes, and URLs for zero-terminal connect", () => {
    expect(
      parseConnectInput(
        "bb plugin install git:https://github.com/getuno/bb-plugin-uno --yes; bb uno connect --code unodc_AbC123_xy --computer 405",
      ),
    ).toEqual({ code: "unodc_AbC123_xy", computerId: 405 });

    expect(parseConnectInput("unodc_BareCode999")).toEqual({
      code: "unodc_BareCode999",
    });

    expect(
      parseConnectInput("https://console.uno.place/access?app=bb&code=unodc_Url123&box=77"),
    ).toEqual({ code: "unodc_Url123", computerId: 77 });
  });
});
