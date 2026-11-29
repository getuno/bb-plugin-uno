// Clean IP is how Uno computers in bb go online. It turns on by itself, and only
// the person turns it off, in the Uno console.
import { record, list, text, num, UnoApiError } from "./uno-client.js";

export interface ExitAddress {
  id: number;
  country: string;
  countryName: string;
  ip: string;
  place: string;
  state: string;
  computers: string[];
  changeAllowed: boolean;
  nextChangeAt: string | null;
  /** The country it is moving to, while a replacement runs. */
  movingTo: string | null;
  changeFailed: boolean;
}

export interface ExitComputer {
  id: number;
  state: string;
  reason: string;
  country: string;
  countryName: string;
  ip: string;
  /** Nothing outside answers: the address is down and Uno does not fall back. */
  offline: boolean;
  late: boolean;
}

export interface ExitCountry {
  code: string;
  name: string;
}

export interface ExitStatus {
  enabled: boolean;
  available: boolean;
  reason: string;
  accountModel: boolean;
  included: number;
  held: number;
  /** One more address above the plan, a month. Null when it is not offered. */
  extraUsd: number | null;
  suggested: string;
  countries: (ExitCountry & { available: boolean })[];
  computers: ExitComputer[];
  addresses: ExitAddress[];
}

export function parseExitStatus(body: unknown): ExitStatus {
  const status = record(body);
  const extra = record(status.extra);
  const countries = list(status.countries).map((country) => ({
    code: text(country.code),
    name: text(country.name) || text(country.code),
    available: country.available === true,
  }));
  const nameOf = (code: string) =>
    countries.find((country) => country.code === code)?.name ?? code;
  return {
    enabled: status.enabled === true,
    available: status.available === true,
    reason: text(status.unavailable_reason),
    accountModel: text(status.model) === "account",
    included: Math.max(num(status.included), num(extra.total)),
    held: num(status.held),
    extraUsd: num(extra.price_usd) > 0 ? num(extra.price_usd) : null,
    suggested: text(status.suggested_country),
    countries,
    computers: list(status.computers).map((row) => ({
      id: num(row.id),
      state: text(row.state),
      reason: text(row.reason),
      country: text(row.country),
      countryName: text(row.country_name) || nameOf(text(row.country)),
      ip: text(row.exit_ip),
      offline: text(row.state) === "down" && text(row.current_exit) === "none",
      late: text(row.order_error) !== "",
    })),
    addresses: list(status.addresses).map((row) => ({
      id: num(row.id),
      country: text(row.country),
      countryName: text(row.country_name) || nameOf(text(row.country)),
      ip: text(row.exit_ip),
      place: [text(row.network), text(row.city)].filter((part) => part !== "").join(", "),
      state: text(row.state),
      computers: list(row.computers).map((item) => text(item.name) || `computer ${num(item.id)}`),
      changeAllowed: row.change_allowed === true,
      nextChangeAt: text(row.next_change_at) || null,
      movingTo:
        text(row.change_state) === "ordering"
          ? nameOf(text(row.pending_country) || text(row.country))
          : null,
      changeFailed: text(row.change_state) === "failed",
    })),
  };
}

/** Countries a computer can go online from now, the held ones first. */
export function choices(status: ExitStatus): ExitCountry[] {
  const held: ExitCountry[] = [];
  for (const address of status.addresses)
    if (!held.some((country) => country.code === address.country))
      held.push({ code: address.country, name: address.countryName });
  // Every address of the plan is taken: a new country would be refused.
  if (status.accountModel && status.included > 0 && status.held >= status.included) return held;
  const more = status.countries
    .filter((country) => country.available && !held.some((item) => item.code === country.code))
    .map(({ code, name }) => ({ code, name }));
  return [...held, ...more];
}

/** The country of a computer nobody picked one for. */
export function defaultCountry(status: ExitStatus, wanted: string | undefined): string | null {
  const options = choices(status);
  const has = (code: string | undefined) =>
    code !== undefined && options.some((option) => option.code === code);
  if (has(wanted)) return wanted ?? null;
  const working = status.addresses.find((address) => address.state === "on");
  if (working !== undefined) return working.country;
  if (has(status.suggested)) return status.suggested;
  return options[0]?.code ?? null;
}

/** Why it can't be on. `plans` and `billing`: the page that helps. */
export function unavailable(reason: string): { text: string; page: "plans" | "billing" | null } {
  switch (reason) {
    case "no_plan":
    case "free_plan":
      return { text: "Clean IP comes with a paid plan.", page: "plans" };
    case "trial":
      return { text: "Clean IP starts with the paid plan, after the trial.", page: "plans" };
    case "plan_paused":
      return { text: "The plan is paused, so Clean IP is off. Pay and it comes back.", page: "billing" };
    case "custom_route":
      return { text: "This computer goes online through your own network profile.", page: null };
    case "unsupported_computer":
      return { text: "Clean IP does not work on this computer.", page: null };
    default:
      return { text: "Clean IP is not available here right now.", page: null };
  }
}

const ERRORS: Record<string, string> = {
  EXIT_IP_COUNTRY_UNAVAILABLE: "No addresses in that country right now. Pick another one.",
  EXIT_IP_BUSY: "The address is still being set up. Try again in a few minutes.",
  EXIT_IP_PLAN_LIMIT: "Every address of your plan is in another country. Use that one or move it.",
  EXIT_IP_CHANGE_LIMIT: "This address was changed less than 30 days ago.",
  EXIT_IP_TEMPORARILY_UNAVAILABLE: "Uno can't get new addresses right now. Nothing changed.",
  EXIT_IP_CUSTOM_ROUTE: unavailable("custom_route").text,
  EXIT_IP_UNSUPPORTED_COMPUTER: unavailable("unsupported_computer").text,
  EXIT_IP_NOT_INCLUDED: unavailable("no_plan").text,
  EXIT_IP_DISABLED: unavailable("").text,
};

export function exitError(error: unknown): string {
  if (error instanceof UnoApiError) return ERRORS[error.code] ?? error.message;
  return error instanceof Error ? error.message : String(error);
}

/** What the server under a thread needs: the calls and the memory of what it turned on. */
export interface CleanIpDeps {
  status(signal?: AbortSignal): Promise<ExitStatus>;
  turnOn(computerId: number, country: string, signal?: AbortSignal): Promise<void>;
  wanted(): Promise<string | undefined>;
  wasOn(): Promise<number[]>;
  rememberOn(computerId: number): Promise<void>;
  pause(ms: number): Promise<void>;
}

const READY_TRIES = 30;
const BUSY_TRIES = 8;
const POLL_MS = 3_000;
const BUSY_MS = 5_000;

export type Ensured = "on" | "setting-up" | "off-by-person" | "unavailable";

/**
 * Puts a computer behind Clean IP. A computer that had it and is off now was
 * turned off by the person in the console, that stays. `press`: the person
 * pressed the button here.
 */
export async function ensureCleanIp(
  deps: CleanIpDeps,
  computerId: number,
  options: { press?: boolean; country?: string; wait?: boolean; signal?: AbortSignal } = {},
): Promise<{ result: Ensured; text: string }> {
  const { signal } = options;
  const status = await deps.status(signal);
  if (!status.enabled) return { result: "unavailable", text: unavailable("").text };
  const at = () => status.computers.find((computer) => computer.id === computerId);
  const now = at();
  const live = now !== undefined && ["on", "ordering", "down"].includes(now.state);
  if (!live || (options.country !== undefined && options.country !== now.country)) {
    if (now?.state === "unavailable" || !status.available)
      return { result: "unavailable", text: unavailable(now?.reason || status.reason).text };
    if (options.press !== true && (await deps.wasOn()).includes(computerId))
      return { result: "off-by-person", text: "Clean IP is turned off in the Uno console." };
    const country = defaultCountry(status, options.country ?? (await deps.wanted()));
    if (country === null)
      return { result: "unavailable", text: "No Clean IP addresses right now. Uno page, Turn on, tries again." };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await deps.turnOn(computerId, country, signal);
        break;
      } catch (error) {
        const busy = error instanceof UnoApiError && error.code === "EXIT_IP_BUSY";
        if (!busy || attempt >= BUSY_TRIES) throw error;
        await deps.pause(BUSY_MS);
        signal?.throwIfAborted();
      }
    }
  }
  await deps.rememberOn(computerId);
  for (let attempt = 0; options.wait === true && attempt < READY_TRIES; attempt += 1) {
    const fresh = (await deps.status(signal)).computers.find((item) => item.id === computerId);
    if (fresh?.state === "on")
      return { result: "on", text: `Goes online from ${fresh.countryName}${fresh.ip === "" ? "" : `, ${fresh.ip}`}` };
    await deps.pause(POLL_MS);
    signal?.throwIfAborted();
  }
  return { result: "setting-up", text: "Clean IP is being set up" };
}
