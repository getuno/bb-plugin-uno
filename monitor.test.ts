import { describe, expect, it } from "vitest";
import {
  evaluateComputerAlert,
  isSuspectedOomError,
  parseSubscriptionProbe,
} from "./monitor.js";
import { UnoClient, type UnoBoxMetrics } from "./uno-client.js";

const liveMetrics = (usedMb: number, limitMb = 4096): UnoBoxMetrics => ({
  ok: true,
  boxId: 42,
  live: true,
  sampledAt: "2026-12-15T18:00:00Z",
  uptimeS: 3600,
  cpu: { usagePct: 45, vcpu: 2 },
  mem: { usedMb, limitMb },
  disk: { usedGb: 8.2, totalGb: 20 },
});

describe("evaluateComputerAlert", () => {
  it("returns ok for healthy RAM usage", () => {
    const alert = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: liveMetrics(1800, 4096),
      metricsError: null,
      activeThreads: 3,
      recentFailures: [],
      oomKillsDelta: 0,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(alert.level).toBe("ok");
  });

  it("returns warning when RAM crosses threshold - 10%", () => {
    const alert = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: liveMetrics(3200, 4096), // 78%
      metricsError: null,
      activeThreads: 8,
      recentFailures: [],
      oomKillsDelta: 0,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(alert.level).toBe("warning");
    expect(alert.reason).toBe("high_ram");
  });

  it("returns critical red alert when RAM reaches threshold", () => {
    const alert = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: liveMetrics(3700, 4096), // 90%
      metricsError: null,
      activeThreads: 20,
      recentFailures: [],
      oomKillsDelta: 0,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(alert.level).toBe("critical");
    expect(alert.reason).toBe("critical_ram");
    expect(alert.headline).toContain("90%");
  });

  it("detects OOM kill even when RAM drops back after process crash", () => {
    const alert = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: liveMetrics(2000, 4096),
      metricsError: null,
      activeThreads: 10,
      recentFailures: [],
      oomKillsDelta: 2,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(alert.level).toBe("critical");
    expect(alert.reason).toBe("oom_killed");
  });

  it("alerts when VM goes down while threads are active, but stays quiet when idle/sleeping", () => {
    const sleeping = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: { ...liveMetrics(0, 4096), live: false, mem: null },
      metricsError: null,
      activeThreads: 0,
      recentFailures: [],
      oomKillsDelta: 0,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(sleeping.level).toBe("ok");

    const crashed = evaluateComputerAlert({
      computerName: "arb-1",
      metrics: { ...liveMetrics(0, 4096), live: false, mem: null },
      metricsError: null,
      activeThreads: 4,
      recentFailures: [
        {
          id: "f1",
          threadId: "t1",
          at: Date.now(),
          providerId: "antigravity",
          message: "connection-failed: daemon disconnected",
          suspectedOom: isSuspectedOomError("connection-failed: daemon disconnected"),
        },
      ],
      oomKillsDelta: 0,
      thresholdPct: 85,
      dismissedUntil: null,
    });
    expect(crashed.level).toBe("critical");
    expect(crashed.reason).toBe("vm_down");
  });
});

describe("parseSubscriptionProbe", () => {
  it("parses Antigravity, Claude, Codex, Gemini quotas and oomKills", () => {
    const sample = JSON.stringify({
      oomKills: 1,
      antigravity: {
        installed: true,
        signedIn: true,
        usage: {
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini",
                  buckets: [
                    {
                      id: "gem-5h",
                      window: "5h",
                      remaining_fraction: 0.72,
                      reset_time: "2026-12-15T22:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        },
      },
      claude: {
        installed: true,
        signedIn: true,
        plan: "max_5x",
        usage: {
          five_hour: { utilization: 34, resets_at: "2026-12-15T21:00:00Z" },
          seven_day: { utilization: 18, resets_at: "2026-12-20T00:00:00Z" },
        },
      },
      codex: {
        installed: true,
        signedIn: true,
        usage: {
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 25, reset_at: 1797400000 },
          },
        },
      },
      gemini: { installed: false, signedIn: false },
    });

    const parsed = parseSubscriptionProbe(sample);
    expect(parsed.oomKills).toBe(1);
    const agy = parsed.subscriptions.find((s) => s.id === "antigravity");
    expect(agy?.signedIn).toBe(true);
    expect(agy?.windows[0]?.remainingPct).toBe(72);

    const claude = parsed.subscriptions.find((s) => s.id === "claude");
    expect(claude?.plan).toBe("max_5x");
    expect(claude?.windows).toHaveLength(2);
    expect(claude?.windows[0]?.remainingPct).toBe(66);

    const codex = parsed.subscriptions.find((s) => s.id === "codex");
    expect(codex?.plan).toBe("plus");
    expect(codex?.windows[0]?.remainingPct).toBe(75);
  });

  it("handles malformed probe output safely", () => {
    const parsed = parseSubscriptionProbe("not json at all");
    expect(parsed.oomKills).toBe(0);
    expect(parsed.subscriptions).toHaveLength(4);
    expect(parsed.subscriptions.every((s) => !s.signedIn)).toBe(true);
  });
});

describe("UnoClient.metrics", () => {
  it("parses Uno GET /api/v1/boxes/{id}/metrics payload", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          box_id: 77,
          live: true,
          sampled_at: "2026-12-15T18:10:00Z",
          uptime_s: 1200,
          cpu: { usage_pct: 61.5, vcpu: 4 },
          mem: { used_mb: 3500, limit_mb: 4096 },
          disk: { used_gb: 11.4, total_gb: 30 },
        }),
        { status: 200 },
      );

    const uno = new UnoClient("https://console.uno.place", "tok_test", fakeFetch);
    const m = await uno.metrics(77);
    expect(m.live).toBe(true);
    expect(m.mem).toEqual({ usedMb: 3500, limitMb: 4096 });
    expect(m.cpu).toEqual({ usagePct: 61.5, vcpu: 4 });
    expect(m.disk).toEqual({ usedGb: 11.4, totalGb: 30 });
  });
});
