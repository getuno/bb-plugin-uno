import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { CHANNEL } from "./channel";
import type { rpcContract } from "./contract";
import type { CleanIpView, ComputerView, Overview } from "./contract";

const SETTLED_POLL_MS = 20_000;
const MOVING_POLL_MS = 3_000;
const FIELD =
  "h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gb(mb: number): string {
  return mb < 1024 ? `${mb} MB` : `${Math.round((mb / 1024) * 10) / 10} GB`;
}

const STATUS: Record<string, string> = {
  running: "On",
  sleeping: "Asleep",
  paused_ram: "Asleep",
  provisioning: "Starting",
  starting: "Starting",
  waking: "Starting",
  rebooting: "Restarting",
  stopped: "Off",
  error: "Did not start",
};

// Runs in a bb terminal on the computer: the person only follows the sign-in link.
const signIn = (cli: string, command: string) =>
  `bash -lc 'if command -v ${cli} >/dev/null; then ${command}; else echo "${cli} is not on this computer yet. Install it in bb: Settings, Machines."; fi; exec bash -l'`;
const SIGN_IN = {
  claude: signIn("claude", "claude auth login"),
  codex: signIn("codex", "codex login --device-auth"),
};

const ASKS = [
  { label: "Put this project online", prompt: "Put this project online on Uno. First tell me which way fits: a site, Spark or a server." },
  { label: "Make a Telegram bot", prompt: "Make a Telegram bot and run it on Uno Spark. Ask me what it should do." },
  { label: "Read a site that blocks bots", prompt: "Read this page from my Uno computer, through its Clean IP, and tell me what it says: " },
  { label: "What uses my plan?", prompt: "Look at my Uno plan and computers and tell me what uses memory and disk." },
];

const isOn = (computer: ComputerView) => computer.status === "running";
const isMoving = (computer: ComputerView) =>
  computer.machine?.phase === "creating" ||
  computer.cleanIp?.state === "ordering" || STATUS[computer.status]?.endsWith("ing") === true;

function useUno() {
  const rpc = useRpc<typeof rpcContract>();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    rpc.call("overview").then(
      (next) => {
        setOverview(next);
        setLoadError(null);
      },
      (error: unknown) => setLoadError(errorText(error)),
    );
  }, [rpc]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  useRealtime(CHANNEL, refresh);
  const moving =
    overview !== null &&
    (overview.approveUrl !== null ||
      overview.bbSignIn !== null ||
      overview.cleanIp?.addresses.some((address) => address.movingTo !== null) === true ||
      overview.computers.some(isMoving));
  useEffect(() => {
    const timer = setInterval(refresh, moving ? MOVING_POLL_MS : SETTLED_POLL_MS);
    return () => clearInterval(timer);
  }, [moving, refresh]);
  return { rpc, overview, loadError, refresh };
}

type Uno = ReturnType<typeof useUno>;

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-lg border border-border bg-card px-4 py-3.5", className)}>
      {children}
    </div>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-snug text-muted-foreground">{children}</p>;
}

function Connect({ uno, overview }: { uno: Uno; overview: Overview }) {
  const navigate = useBbNavigate();
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await uno.rpc.call("connect");
      navigate.openUrl(url);
      uno.refresh();
    } catch (error) {
      toast.error("Could not reach Uno", { description: errorText(error) });
    } finally {
      setBusy(false);
    }
  };
  const approveUrl = overview.approveUrl;
  if (approveUrl !== null)
    return (
      <Card className="space-y-3">
        <div className="space-y-1">
          <p className="text-sm font-medium" role="status">
            Press Approve in the browser
          </p>
          <Muted>bb connects by itself after that. No account yet? Sign up on the same page.</Muted>
        </div>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => navigate.openUrl(approveUrl)}>
            Open the page
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void uno.rpc.call("cancelConnect").then(uno.refresh)}
          >
            Cancel
          </Button>
        </div>
      </Card>
    );
  return (
    <Card className="space-y-4">
      <div className="space-y-1">
        <p className="text-sm font-medium">Run threads on your own cloud computer</p>
        <Muted>Press Connect, then Approve in the browser. No terminal.</Muted>
      </div>
      <ul className="space-y-1.5 text-sm text-foreground">
        {[
          "Threads use the computer's memory and disk, not your laptop's.",
          "They go online through Clean IP: sites see a regular internet provider.",
          "Create, wake and restart computers on this page.",
          "Ask an agent to put a site or a bot online. Important steps wait for your button.",
        ].map((line) => (
          <li key={line} className="flex gap-2">
            <Icon name="Check" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
      {overview.error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {overview.error}
        </p>
      )}
      <Button size="sm" disabled={busy} onClick={() => void connect()}>
        {busy ? "Opening…" : "Connect Uno"}
      </Button>
    </Card>
  );
}

function Usage({ label, text, used, limit }: { label: string; text: string; used: number; limit: number }) {
  const share = Math.min(100, Math.round((used / limit) * 100));
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span>{label}</span>
        <span>{text}</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={share}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-foreground/60" style={{ width: `${share}%` }} />
      </div>
    </div>
  );
}

function Plan({ uno, overview }: { uno: Uno; overview: Overview }) {
  const navigate = useBbNavigate();
  const { plan, trial } = overview;
  const startTrial = async (slug: string) => {
    try {
      navigate.openUrl((await uno.rpc.call("trialLink", { plan: slug })).url);
    } catch (error) {
      toast.error("No link from Uno", { description: errorText(error) });
    }
  };
  return (
    <Card className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">
            {plan === null ? (
              "No plan yet"
            ) : (
              <>
                <span className="capitalize">{plan.name}</span>, ${plan.priceUsd}/mo
                {plan.status === "active" ? null : ` (${plan.status.replaceAll("_", " ")})`}
              </>
            )}
          </p>
          <Muted>
            {plan === null ? "A computer needs a plan." : (plan.renewal ?? "")}
          </Muted>
        </div>
        {plan === null ? null : (
          <Button size="sm" variant="outline" onClick={() => navigate.openUrl(overview.manageUrl)}>
            Change plan
          </Button>
        )}
      </div>
      {plan === null || (plan.memory === null && plan.disk === null) ? null : (
        <div className="flex gap-4">
          {plan.memory === null ? null : (
            <Usage
              label="Memory"
              text={`${gb(plan.memory.used)} of ${gb(plan.memory.limit)}`}
              {...plan.memory}
            />
          )}
          {plan.disk === null ? null : (
            <Usage
              label="Disk"
              text={`${plan.disk.used} of ${plan.disk.limit} GB`}
              {...plan.disk}
            />
          )}
        </div>
      )}
      {trial === null && overview.offers.length === 0 ? null : (
        <div className="flex flex-wrap gap-2">
          {trial === null ? null : (
            <Button size="sm" onClick={() => void startTrial(trial.slug)}>
              Try {trial.name} free for {trial.days} days
            </Button>
          )}
          {overview.offers.map((offer) => (
            <Button key={offer.url} size="sm" variant="outline" onClick={() => navigate.openUrl(offer.url)}>
              {offer.text}
            </Button>
          ))}
        </div>
      )}
      {trial === null ? null : (
        <Muted>
          With a card, $0 today, then ${trial.thenUsd}/mo + VAT.
        </Muted>
      )}
      {overview.needs.map((need) => (
        <div key={need.text} className="flex items-center justify-between gap-3">
          <Muted>{need.text}</Muted>
          <Button size="sm" variant="ghost" onClick={() => navigate.openUrl(need.url)}>
            Open
          </Button>
        </div>
      ))}
    </Card>
  );
}

function SignInToBb({ uno, computer }: { uno: Uno; computer: ComputerView }) {
  const navigate = useBbNavigate();
  const [busy, setBusy] = useState(false);
  const pending = uno.overview?.bbSignIn;
  const open = async () => {
    setBusy(true);
    try {
      const { url } = await uno.rpc.call("bbSignIn", { computerId: computer.id });
      navigate.openUrl(url);
      uno.refresh();
    } catch {
      toast.error("Sign in under Settings, bb account, then add the computer again.");
    } finally {
      setBusy(false);
    }
  };
  if (pending !== null && pending !== undefined && pending.computerId === computer.id)
    return (
      <div className="flex flex-wrap items-center gap-2" role="status">
        <span className="text-xs text-foreground">
          Confirm <span className="font-mono font-medium">{pending.code}</span> in the browser.
          The computer is added after that.
        </span>
        <Button size="sm" variant="outline" onClick={() => navigate.openUrl(pending.url)}>
          Open the page
        </Button>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-2" role="alert">
      <span className="text-xs text-foreground">
        The computer has to reach this bb. Sign in to bb once, it is free.
      </span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void open()}>
        Sign in to bb
      </Button>
    </div>
  );
}

function CountrySelect({
  label,
  value,
  countries,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  countries: { code: string; name: string }[];
  disabled?: boolean;
  onChange: (code: string) => void;
}) {
  return (
    <select
      className={FIELD}
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {countries.map((country) => (
        <option key={country.code} value={country.code}>
          {country.name}
        </option>
      ))}
    </select>
  );
}

const ADDRESS_STATE: Record<string, string> = {
  on: "",
  ordering: "Setting up",
  down: "Does not answer",
};

function Address({
  uno,
  address,
  countries,
}: {
  uno: Uno;
  address: CleanIpView["addresses"][number];
  countries: CleanIpView["countries"];
}) {
  const [moving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const others = countries.some((country) => country.code === address.country)
    ? countries
    : [{ code: address.country, name: address.countryName }, ...countries];
  const [country, setCountry] = useState(address.country);
  const move = async () => {
    setBusy(true);
    try {
      await uno.rpc.call("moveAddress", { addressId: address.id, country });
      setMoving(false);
      uno.refresh();
    } catch (error) {
      toast.error("The address was not changed", { description: errorText(error) });
    } finally {
      setBusy(false);
    }
  };
  const state = ADDRESS_STATE[address.state] ?? "";
  const facts = [
    ...(state === "" ? [] : [state]),
    ...(address.place === "" ? [] : [address.place]),
    address.computers.length === 0 ? "No computer uses it" : address.computers.join(", "),
  ];
  return (
    <li className="space-y-2 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <p className="text-sm">
            {address.countryName}
            {address.ip === "" ? null : (
              <span className="ml-2 font-mono text-xs text-muted-foreground">{address.ip}</span>
            )}
          </p>
          <Muted>{facts.join(" · ")}</Muted>
        </div>
        {address.movingTo !== null ? (
          <Muted>Moving to {address.movingTo}. The old address works until then.</Muted>
        ) : moving || address.state === "ordering" ? null : address.changeAllowed ? (
          <Button size="sm" variant="outline" onClick={() => setMoving(true)}>
            Change address
          </Button>
        ) : address.nextChangeAt === null ? null : (
          <Muted>Next change: {new Date(address.nextChangeAt).toLocaleDateString()}</Muted>
        )}
      </div>
      {moving ? (
        <div className="flex flex-wrap items-center gap-2" role="alertdialog" aria-label="Change address">
          <CountrySelect
            label="New country"
            value={country}
            countries={others}
            disabled={busy}
            onChange={setCountry}
          />
          <Button size="sm" disabled={busy} onClick={() => void move()}>
            {country === address.country ? "Get a new IP" : "Move here"}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMoving(false)}>
            Cancel
          </Button>
          <span className="text-xs text-foreground">
            Its computers move too. Next change in 30 days.
          </span>
        </div>
      ) : address.changeFailed && address.movingTo === null ? (
        <p role="alert" className="text-xs text-destructive">
          The last change did not go through. The old address works.
        </p>
      ) : null}
    </li>
  );
}

function CleanIp({ uno, cleanIp }: { uno: Uno; cleanIp: CleanIpView }) {
  const navigate = useBbNavigate();
  const { problem } = cleanIp;
  const problemUrl = problem?.url ?? null;
  const pick = async (country: string) => {
    try {
      await uno.rpc.call("cleanIpCountry", { country });
      uno.refresh();
    } catch (error) {
      toast.error("The country was not saved", { description: errorText(error) });
    }
  };
  return (
    <Card className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">Clean IP</p>
          <Muted>
            {problem === null
              ? "On for every computer you add: sites see a regular internet provider and block it less."
              : problem.text}
          </Muted>
        </div>
        {problem === null ? (
          <Button size="sm" variant="ghost" onClick={() => navigate.openUrl(cleanIp.networkUrl)}>
            Network settings
          </Button>
        ) : problemUrl === null ? null : (
          <Button size="sm" variant="outline" onClick={() => navigate.openUrl(problemUrl)}>
            See plans
          </Button>
        )}
      </div>
      {cleanIp.addresses.length === 0 ? null : (
        <ul className="divide-y divide-border">
          {cleanIp.addresses.map((address) => (
            <Address key={address.id} uno={uno} address={address} countries={cleanIp.countries} />
          ))}
        </ul>
      )}
      {problem !== null || cleanIp.country === null ? null : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {cleanIp.choices.length > 1 ? (
            <div className="flex items-center gap-2">
              <Muted>New computers go online from</Muted>
              <CountrySelect
                label="Country for new computers"
                value={cleanIp.country}
                countries={cleanIp.choices}
                onChange={(country) => void pick(country)}
              />
            </div>
          ) : (
            <Muted>
              New computers go online from {cleanIp.choices[0]?.name ?? cleanIp.country}.
            </Muted>
          )}
          {cleanIp.included === 0 ? null : cleanIp.held < cleanIp.included || cleanIp.extraUsd === null ? (
            <Muted>
              {cleanIp.held} of {cleanIp.included} {cleanIp.included === 1 ? "address" : "addresses"}
            </Muted>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => navigate.openUrl(cleanIp.networkUrl)}>
              One more address, ${cleanIp.extraUsd}/mo
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function Route({
  uno,
  overview,
  computer,
}: {
  uno: Uno;
  overview: Overview;
  computer: ComputerView;
}) {
  const navigate = useBbNavigate();
  const [busy, setBusy] = useState(false);
  const { cleanIp } = computer;
  const account = overview.cleanIp;
  if (cleanIp === null || account === null) return null;
  // Without a plan that has it, the Clean IP card says so once for all of them.
  if (cleanIp.state === "unavailable" && account.problem !== null) return null;
  const turnOn = async (country: string) => {
    setBusy(true);
    try {
      await uno.rpc.call("cleanIpOn", { computerId: computer.id, country });
      uno.refresh();
    } catch (error) {
      toast.error("Clean IP is not on", { description: errorText(error) });
    } finally {
      setBusy(false);
    }
  };
  const country = account.country;
  if (cleanIp.state === "on")
    return (
      <Muted>
        Clean IP, {cleanIp.countryName}
        {cleanIp.ip === "" ? null : <span className="ml-1.5 font-mono">{cleanIp.ip}</span>}
      </Muted>
    );
  if (cleanIp.state === "ordering")
    return (
      <p role="status" className="text-xs leading-snug text-muted-foreground">
        Setting up Clean IP in {cleanIp.countryName}. {cleanIp.text}
      </p>
    );
  // Adding it turns Clean IP on: one button, not two.
  if (cleanIp.state === "off" && computer.machine === null && cleanIp.willTurnOn)
    return <Muted>Clean IP turns on when you add it.</Muted>;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <span
        role={cleanIp.state === "down" ? "alert" : undefined}
        className={cn("text-xs", cleanIp.state === "down" ? "text-destructive" : "text-foreground")}
      >
        {cleanIp.text}
      </span>
      {cleanIp.state === "down" ? (
        <Button size="sm" variant="outline" onClick={() => navigate.openUrl(account.networkUrl)}>
          Network settings
        </Button>
      ) : cleanIp.state === "off" && country !== null ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void turnOn(country)}>
          {busy ? "Turning on…" : "Turn on Clean IP"}
        </Button>
      ) : null}
    </div>
  );
}

function Computer({
  uno,
  overview,
  computer,
}: {
  uno: Uno;
  overview: Overview;
  computer: ComputerView;
}) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [confirming, setConfirming] = useState<"sleep" | "reboot" | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      uno.refresh();
    } catch (error) {
      toast.error(computer.name, { description: errorText(error) });
    } finally {
      setBusy(false);
    }
  };
  const power = (action: "wake" | "sleep" | "reboot") =>
    act(async () => {
      setConfirming(null);
      await uno.rpc.call("power", { computerId: computer.id, action });
    });
  const terminal = (hostId: string, command?: string) =>
    act(async () => {
      const created = await sdk.terminals.create({
        cols: 100,
        rows: 30,
        scope: { kind: "host_path", hostId, cwd: null },
        title: computer.name,
        ...(command === undefined ? {} : { start: { mode: "command" as const, command } }),
      });
      await navigate.experimental_openTerminal({ terminalId: created.id });
    });
  const { machine } = computer;
  const adding = machine?.phase === "creating";
  const inBb = machine !== null && !adding;
  const facts = [
    STATUS[computer.status] ?? computer.status.replaceAll("_", " "),
    `${computer.vcpu} ${computer.vcpu === 1 ? "core" : "cores"}`,
    gb(computer.ramMb),
    `${computer.diskGb} GB disk`,
  ];
  return (
    <li className="space-y-2 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm">
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full",
                isOn(computer) ? "bg-success" : "bg-muted-foreground/40",
              )}
            />
            <span className="truncate">{computer.name}</span>
          </p>
          <Muted>{facts.join(" · ")}</Muted>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {machine !== null && inBb ? (
            <>
              <Button
                size="sm"
                onClick={() => navigate.toCompose({ hostId: machine.hostId, focusPrompt: true })}
              >
                New thread
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void terminal(machine.hostId)}>
                Terminal
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={busy || adding || computer.error?.needsBbAccount === true}
              onClick={() => void act(() => uno.rpc.call("add", { computerId: computer.id }))}
            >
              {adding ? "Adding, about a minute…" : "Add to bb"}
            </Button>
          )}
          {isOn(computer) ? (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming("sleep")}>
                Sleep
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming("reboot")}>
                Restart
              </Button>
            </>
          ) : computer.status === "sleeping" || computer.status === "paused_ram" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void power("wake")}>
              Wake
            </Button>
          ) : null}
        </div>
      </div>
      <Route uno={uno} overview={overview} computer={computer} />
      {machine !== null && inBb && !computer.used ? (
        <div className="flex flex-wrap items-center gap-2">
          <Muted>Sign in once, so agents can work here:</Muted>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void terminal(machine.hostId, SIGN_IN.claude)}
          >
            Claude
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void terminal(machine.hostId, SIGN_IN.codex)}
          >
            Codex
          </Button>
        </div>
      ) : null}
      {confirming === null ? null : (
        <div className="flex flex-wrap items-center gap-2" role="alertdialog" aria-label="Confirm">
          <span className="text-xs text-foreground">
            {computer.busy ? "A thread is working here and will stop." : "Programs running on it will stop."}
          </span>
          <Button size="sm" onClick={() => void power(confirming)}>
            {confirming === "sleep" ? "Put to sleep" : "Restart"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
            Cancel
          </Button>
        </div>
      )}
      {computer.error === null ? null : computer.error.needsBbAccount ? (
        <SignInToBb uno={uno} computer={computer} />
      ) : (
        <p role="alert" className="text-xs text-destructive">
          {computer.error.text}
        </p>
      )}
    </li>
  );
}

function NewComputer({ uno, onDone }: { uno: Uno; onDone: () => void }) {
  const [name, setName] = useState("");
  const [ramMb, setRamMb] = useState(2048);
  const [diskGb, setDiskGb] = useState(20);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await uno.rpc.call("create", { name: name.trim(), ramMb, diskGb });
      uno.refresh();
      onDone();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2 border-t border-border pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          className={cn(FIELD, "min-w-0 flex-1")}
          aria-label="Name"
          placeholder="Name"
          maxLength={60}
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <select
          className={FIELD}
          aria-label="Memory"
          value={ramMb}
          onChange={(event) => setRamMb(Number(event.target.value))}
        >
          {[1024, 2048, 4096, 8192].map((size) => (
            <option key={size} value={size}>
              {gb(size)} memory
            </option>
          ))}
        </select>
        <select
          className={FIELD}
          aria-label="Disk"
          value={diskGb}
          onChange={(event) => setDiskGb(Number(event.target.value))}
        >
          {[10, 20, 40, 80].map((size) => (
            <option key={size} value={size}>
              {size} GB disk
            </option>
          ))}
        </select>
        <Button size="sm" type="submit" disabled={busy || name.trim() === ""}>
          {busy ? "Creating…" : "Create"}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      {error === null ? (
        <Muted>It takes memory and disk from your plan. Nothing extra to pay.</Muted>
      ) : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

function UnoView() {
  const uno = useUno();
  const navigate = useBbNavigate();
  const [creating, setCreating] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const { overview, loadError } = uno;
  if (overview === null)
    return <Muted>{loadError ?? "Loading…"}</Muted>;
  if (!overview.connected) return <Connect uno={uno} overview={overview} />;
  return (
    <div className="space-y-4">
      {overview.error === null ? (
        <Plan uno={uno} overview={overview} />
      ) : (
        <p role="alert" className="text-sm text-destructive">
          {overview.error}
        </p>
      )}
      {overview.cleanIp === null ? null : <CleanIp uno={uno} cleanIp={overview.cleanIp} />}
      <Card className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium">Computers</p>
          {overview.plan === null || creating ? null : (
            <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
              New computer
            </Button>
          )}
        </div>
        {overview.computers.length === 0 ? (
          <Muted>No computers yet.</Muted>
        ) : (
          <ul className="divide-y divide-border">
            {overview.computers.map((computer) => (
              <Computer key={computer.id} uno={uno} overview={overview} computer={computer} />
            ))}
          </ul>
        )}
        {creating ? <NewComputer uno={uno} onDone={() => setCreating(false)} /> : null}
      </Card>
      <Card className="space-y-3">
        <div className="space-y-1">
          <p className="text-sm font-medium">Ask an agent</p>
          <Muted>It can work with your computers, sites, bots and databases on Uno. Important steps wait for your button.</Muted>
        </div>
        <div className="flex flex-wrap gap-2">
          {ASKS.map((ask) => (
            <Button
              key={ask.label}
              size="sm"
              variant="outline"
              onClick={() => navigate.toCompose({ initialPrompt: ask.prompt, focusPrompt: true })}
            >
              {ask.label}
            </Button>
          ))}
        </div>
      </Card>
      <div className="flex items-center justify-end gap-2">
        {leaving ? (
          <>
            <Muted>Computers keep running on Uno.</Muted>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setLeaving(false);
                void uno.rpc.call("disconnect").then(uno.refresh);
              }}
            >
              Disconnect
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLeaving(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setLeaving(true)}>
            Disconnect
          </Button>
        )}
      </div>
    </div>
  );
}

function UnoPage() {
  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl">
        <UnoView />
      </div>
    </div>
  );
}

interface ApprovalPayload {
  title: string;
  why: string;
  detail: string;
  danger: boolean;
  computer: string | null;
  canRepeat: boolean;
}

function asApproval(payload: unknown): ApprovalPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = payload as Record<string, unknown>;
  return typeof value.title === "string" && typeof value.detail === "string"
    ? {
        title: value.title,
        why: typeof value.why === "string" ? value.why : "",
        detail: value.detail,
        danger: value.danger === true,
        computer: typeof value.computer === "string" ? value.computer : null,
        canRepeat: value.canRepeat === true,
      }
    : null;
}

function Approval({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const approval = asApproval(interaction.payload);
  const answer = (work: () => Promise<void>) => {
    setBusy(true);
    work().catch((error: unknown) => {
      setBusy(false);
      toast.error("The answer was not sent", { description: errorText(error) });
    });
  };
  if (approval === null) return null;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        {approval.computer === null ? null : (
          <p className="text-sm font-medium text-foreground">{approval.computer}</p>
        )}
        <p className="text-sm text-foreground">{approval.why}</p>
      </div>
      <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">
        {approval.detail}
      </pre>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={approval.danger ? "destructive" : "default"}
          disabled={busy}
          onClick={() => answer(() => submit({ answer: "once" }))}
        >
          {approval.danger ? `Yes, ${approval.title.toLowerCase()}` : "Allow"}
        </Button>
        {approval.canRepeat ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => answer(() => submit({ answer: "thread" }))}
          >
            Allow commands in this thread
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer(cancel)}>
          No
        </Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "uno",
    title: "Uno",
    icon: "Cloud",
    path: "uno",
    component: UnoPage,
  });
  app.slots.settingsSection({ id: "uno", title: "Uno account", component: UnoView });
  app.slots.pendingInteraction({ id: "approve", component: Approval });
});
