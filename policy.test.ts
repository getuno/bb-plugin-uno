import { describe, expect, it } from "vitest";
import { judge, normalizePath, redact, takesExitIp } from "./policy.js";

describe("normalizePath", () => {
  it.each([
    "/api/v1/boxes/1/../../tokens",
    "/api/v1/boxes/1%2f..%2ftokens",
    "/api/v1/toke%6es",
    "/api/v1/boxes/5/exit%2Dip",
    "/api/v1//tokens",
    "/api/v1/./tokens",
    "//evil.example/api/v1/boxes",
    "https://evil.example/api/v1/boxes",
    "/api/v10/boxes",
    "/admin",
    "/api/v1/boxes#x",
    "/api/v1/boxes\\..\\tokens",
  ])("refuses %s", (path) => {
    expect(normalizePath(path)).toBeNull();
  });

  it("keeps an ordinary path and its query", () => {
    expect(normalizePath("/api/v1/boxes/1/runs/r?wait_s=5")).toBe(
      "/api/v1/boxes/1/runs/r?wait_s=5",
    );
  });
});

describe("judge", () => {
  it("lets reads and waking through", () => {
    expect(judge("GET", "/api/v1/boxes").kind).toBe("allow");
    expect(judge("POST", "/api/v1/boxes/7/wake").kind).toBe("allow");
  });

  it.each([
    ["DELETE", "/api/v1/boxes/7"],
    ["DELETE", "/api/v1/boxes/7/"],
    ["DELETE", "/api/v1/boxes/7?x=1"],
    ["POST", "/api/v1/boxes/7/ports"],
    ["POST", "/api/v1/work/servers"],
    ["POST", "/api/v1/something/new"],
    ["PUT", "/v1/apps/bot"],
  ] as const)("asks before %s %s", (method, path) => {
    expect(judge(method, path).kind).toBe("ask");
  });

  it("marks deletion as dangerous and a run as a run", () => {
    expect(judge("DELETE", "/api/v1/boxes/7")).toMatchObject({ danger: true, computerId: 7 });
    expect(judge("POST", "/api/v1/boxes/7/run")).toMatchObject({ run: true, computerId: 7 });
  });

  it.each([
    ["POST", "/api/v1/tokens"],
    ["GET", "/api/v1/tokens"],
    ["POST", "/api/v1/spark/token"],
    ["POST", "/api/v1/agent/connect"],
    ["POST", "/api/v1/box-subscription"],
    ["POST", "/api/v1/box-subscription/change"],
    ["POST", "/api/v1/secrets/3/reveal"],
  ] as const)("never does %s %s", (method, path) => {
    expect(judge(method, path).kind).toBe("deny");
  });

  it("reads the plan but does not change it", () => {
    expect(judge("GET", "/api/v1/box-subscription").kind).toBe("allow");
  });
});

describe("redact", () => {
  it("hides keys and a secret's value", () => {
    expect(redact({ a: [{ token: "x", name: "n" }] })).toEqual({ a: [{ token: "••••", name: "n" }] });
    expect(redact({ name: "K", value: "v" }, true)).toEqual({ name: "K", value: "••••" });
  });
});

describe("Clean IP", () => {
  it("an agent can't turn it off or route around it", () => {
    for (const [method, path, body] of [
      ["PUT", "/api/v1/boxes/5/exit-ip", { enabled: false }],
      ["PUT", "/api/v1/boxes/5/exit-ip/", { enabled: false, country: "DE" }],
      ["PUT", "/api/v1/boxes/5/exit-ip?x=1", undefined],
      ["PUT", "/api/v1/boxes/5/exit-ip", { enabled: "true" }],
      ["DELETE", "/api/v1/boxes/5/exit-ip", { enabled: true }],
      ["PUT", "/api/v1/boxes/5/egress-proxy", { proxy_id: 1 }],
    ] as const)
      expect(judge(method, path, body).kind).toBe("deny");
  });
  it("an agent can't buy addresses", () => {
    expect(judge("PUT", "/api/v1/exit-ip/extra", { count: 2 }).kind).toBe("deny");
  });
  it("turning on and replacing wait for the button", () => {
    expect(judge("PUT", "/api/v1/boxes/5/exit-ip", { enabled: true, country: "DE" })).toMatchObject({
      kind: "ask",
      title: "Change the Clean IP country",
      computerId: 5,
    });
    expect(judge("POST", "/api/v1/exit-ip/addresses/3/replace")).toMatchObject({ kind: "ask", danger: true });
    expect(judge("GET", "/api/v1/exit-ip").kind).toBe("allow");
  });
  it("new machines take a country", () => {
    expect(takesExitIp("POST", "/api/v1/machines/run")).toBe(true);
    expect(takesExitIp("POST", "/api/v1/images/4/launch?x=1")).toBe(true);
    expect(takesExitIp("POST", "/api/v1/boxes/4/run")).toBe(false);
    expect(takesExitIp("GET", "/api/v1/machines/run")).toBe(false);
  });
});
