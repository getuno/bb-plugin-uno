import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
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
import { rpcContract, type ComputerView } from "./contract.js";
import { uninstallScript, unoExecutor } from "./executor.js";
import {
  DEFAULT_API_BASE,
  UnoApiError,
  UnoClient,
  safeUrl,
  type UnoComputer,
} from "./uno-client.js";

const PROVIDER_ID = "uno";
const PENDING_DEVICE_KEY = "pending-device-code";
const BB_SIGN_IN_POLL_MS = 2_000;
const USED_HOSTS_KEY = "used-hosts";
const CONNECT_DEADLINE_MS = 5 * 60_000;
const CONNECT_POLL_MS = 2_000;
const BUSY_WINDOW_MS = 4 * 60_000;
const GONE_PHASES = new Set(["removing", "destroyed"]);
const UNUSABLE_STATUSES = new Set(["archived", "deleted", "deleting"]);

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

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    apiKey: { type: "string", label: "Uno key", secret: true },
    apiBase: { type: "string", label: "Uno address", default: DEFAULT_API_BASE },
  });

  let connected = false;
  async function client(): Promise<UnoClient> {
    const { apiKey, apiBase } = await settings.get();
    connected = typeof apiKey === "string" && apiKey !== "";
    if (typeof apiKey !== "string" || apiKey === "")
      throw new PluginCliError("This bb is not connected to Uno yet.", {
        code: "not_connected",
        hint: "Run `bb uno connect`.",
      });
    return new UnoClient(apiBase, apiKey);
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
        await bb.experimental_machines.bootstrap({
          key,
          executor: unoExecutor(uno, computer.id),
          report,
          signal,
        });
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
          command: ["bash", "-c", uninstallScript(hostId)],
          stdin: "",
          timeoutMs: 120_000,
          signal,
          onOutput: () => undefined,
        });
      } catch (error) {
        signal.throwIfAborted();
        report.log(`Could not clean up the computer: ${message(error)}\n`);
      }
      return { status: "removed" };
    },
  });

  // Uno puts an idle computer to sleep. It can't see bb's turns, but it does see
  // Box Run, so while a thread works a short run keeps the computer up. A queued
  // message wakes it.
  const lastBusy = new Map<string, number>();

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if (thread.status !== "starting" && thread.status !== "active") return;
    if (thread.environmentId === null) return;
    const environment = await bb.sdk.environments.get({
      environmentId: thread.environmentId,
    });
    const host = await bb.sdk.hosts.get({ hostId: environment.hostId });
    if (host.machineProviderId !== PROVIDER_ID) return;
    lastBusy.set(host.id, Date.now());
    if (thread.status !== "active") return;
    const used = (await bb.storage.kv.get<string[]>(USED_HOSTS_KEY)) ?? [];
    if (!used.includes(host.id))
      await bb.storage.kv.set(USED_HOSTS_KEY, [...used, host.id].slice(-100));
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
  registerTools(bb, { client, isConnected: () => connected, onChange: changed });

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
        needs: [],
        offers: [],
        trial: null,
        computers: [],
      };
      if (!connected) return empty;
      const uno = await client();
      try {
        const [account, computers, hosts] = await Promise.all([
          uno.account(),
          uno.computers(),
          connectedHosts(),
        ]);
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
          if (resource !== null) machines.set(resource.computerId, host);
        }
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
          computers: live.map((computer) => {
            const host = machines.get(computer.id);
            const at = host === undefined ? undefined : lastBusy.get(host.id);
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
              busy: at !== undefined && Date.now() - at < BUSY_WINDOW_MS,
              error: addErrors.get(computer.id) ?? null,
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
      return { url: await (await client()).trialLink(plan) };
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
      await (await client()).createComputer({
        name,
        ramMb,
        vcpu: ramMb >= 4096 ? 2 : 1,
        diskGb,
      });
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
        status: cliCommand({
          summary: "Show the Uno connection and connected computers",
          async run() {
            const { apiKey } = await settings.get();
            const connected = typeof apiKey === "string" && apiKey !== "";
            const lines = [`Uno: ${connected ? "connected" : "not connected"}`];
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
