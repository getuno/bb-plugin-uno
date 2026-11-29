import { describe, expect, it } from "vitest";
import {
  choices,
  defaultCountry,
  ensureCleanIp,
  parseExitStatus,
  type CleanIpDeps,
  type ExitStatus,
} from "./clean-ip.js";
import { UnoApiError } from "./uno-client.js";

const countries = [
  { code: "DE", name: "Germany", available: true },
  { code: "FR", name: "France", available: true },
  { code: "JP", name: "Japan", available: false },
];
const raw = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  available: true,
  model: "account",
  included: 1,
  held: 0,
  countries,
  computers: [{ id: 7, state: "off", current_exit: "datacenter" }],
  addresses: [],
  ...over,
});
const held = {
  id: 1,
  country: "FR",
  country_name: "France",
  exit_ip: "203.0.113.7",
  state: "on",
  computers: [{ id: 7, name: "work" }],
  change_allowed: true,
};

function deps(status: unknown, over: Partial<CleanIpDeps> = {}) {
  const calls: string[] = [];
  let now = parseExitStatus(status);
  const value: CleanIpDeps & { calls: string[]; set(next: ExitStatus): void } = {
    calls,
    set: (next) => (now = next),
    status: async () => now,
    turnOn: async (id, country) => {
      calls.push(`on ${id} ${country}`);
    },
    wanted: async () => undefined,
    wasOn: async () => [],
    rememberOn: async (id) => {
      calls.push(`remember ${id}`);
    },
    pause: async () => undefined,
    ...over,
  };
  return value;
}

describe("country", () => {
  it("offers only held countries when every address is taken", () => {
    const status = parseExitStatus(raw({ held: 1, addresses: [held] }));
    expect(choices(status)).toEqual([{ code: "FR", name: "France" }]);
    expect(defaultCountry(status, "DE")).toBe("FR");
  });
  it("offers what is in stock while there is room", () => {
    expect(choices(parseExitStatus(raw())).map((item) => item.code)).toEqual(["DE", "FR"]);
    expect(defaultCountry(parseExitStatus(raw({ suggested_country: "FR" })), undefined)).toBe("FR");
    expect(defaultCountry(parseExitStatus(raw({ suggested_country: "JP" })), undefined)).toBe("DE");
    expect(defaultCountry(parseExitStatus(raw()), "FR")).toBe("FR");
  });
  it("counts addresses bought above the plan", () => {
    const status = parseExitStatus(
      raw({ held: 1, addresses: [held], extra: { total: 2, price_usd: 10 } }),
    );
    expect(choices(status).map((item) => item.code)).toEqual(["FR", "DE"]);
    expect(status.extraUsd).toBe(10);
  });
  it("has nothing to offer when nothing is in stock", () => {
    expect(defaultCountry(parseExitStatus(raw({ countries: [] })), undefined)).toBeNull();
  });
});

describe("ensureCleanIp", () => {
  it("turns on a computer that was never on", async () => {
    const d = deps(raw());
    expect((await ensureCleanIp(d, 7)).result).toBe("setting-up");
    expect(d.calls).toEqual(["on 7 DE", "remember 7"]);
  });
  it("turns on a computer the status does not list yet", async () => {
    const d = deps(raw({ computers: [] }));
    await ensureCleanIp(d, 8);
    expect(d.calls[0]).toBe("on 8 DE");
  });
  it("leaves it off when the person turned it off in the console", async () => {
    const d = deps(raw(), { wasOn: async () => [7] });
    expect((await ensureCleanIp(d, 7)).result).toBe("off-by-person");
    expect(d.calls).toEqual([]);
  });
  it("turns it back on from the button", async () => {
    const d = deps(raw(), { wasOn: async () => [7] });
    await ensureCleanIp(d, 7, { press: true, country: "FR" });
    expect(d.calls[0]).toBe("on 7 FR");
  });
  it("does not touch a computer that is on", async () => {
    const d = deps(raw({ computers: [{ id: 7, state: "on", country: "FR", exit_ip: "203.0.113.7" }] }));
    expect((await ensureCleanIp(d, 7, { wait: true })).text).toBe("Goes online from France, 203.0.113.7");
    expect(d.calls).toEqual(["remember 7"]);
  });
  it("says why when the plan does not have it", async () => {
    const d = deps(raw({ available: false, unavailable_reason: "free_plan" }));
    expect(await ensureCleanIp(d, 7)).toEqual({
      result: "unavailable",
      text: "Clean IP comes with a paid plan.",
    });
    expect(d.calls).toEqual([]);
  });
  it("waits for the address", async () => {
    let polls = 0;
    const d = deps(raw());
    d.pause = async () => {
      polls += 1;
      if (polls === 2)
        d.set(parseExitStatus(raw({ computers: [{ id: 7, state: "on", country: "DE" }] })));
    };
    expect((await ensureCleanIp(d, 7, { wait: true })).result).toBe("on");
    expect(polls).toBe(2);
  });
  it("tries again while the address is busy, and gives up on other errors", async () => {
    let tries = 0;
    const d = deps(raw(), {
      turnOn: async () => {
        tries += 1;
        if (tries < 3) throw new UnoApiError(409, "EXIT_IP_BUSY", "busy");
      },
    });
    await ensureCleanIp(d, 7);
    expect(tries).toBe(3);
    const refused = deps(raw(), {
      turnOn: async () => {
        throw new UnoApiError(409, "EXIT_IP_COUNTRY_UNAVAILABLE", "none");
      },
    });
    await expect(ensureCleanIp(refused, 7)).rejects.toThrow("none");
    expect(refused.calls).toEqual([]);
  });
});
