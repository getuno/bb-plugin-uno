// Uno API, the few calls this plugin needs. The key comes from the agent
// device flow (POST /api/v1/agent/connect): computers, sites, Spark, secrets. It
// cannot spend money, change the plan or make other keys. It never leaves here.

import { parseExitStatus, type ExitStatus } from "./clean-ip.js";

export const SPARK_BASE = "https://api.spark.uno4.me";
export const DEFAULT_API_BASE = "https://console.uno.place";

export class UnoApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UnoApiError";
  }
}

export interface UnoComputer {
  id: number;
  name: string;
  status: string;
  ramMb: number;
  vcpu: number;
  diskGb: number;
  /** A throwaway machine started by a command, not a computer of the person. */
  temporary: boolean;
}

export interface UnoQuota {
  used: number;
  limit: number;
}

export interface UnoAccount {
  plan: { name: string; status: string; priceUsd: number } | null;
  renewal: string | null;
  memory: UnoQuota | null;
  disk: UnoQuota | null;
  needs: { text: string; url: string }[];
  manageUrl: string;
}

export interface UnoOffers {
  offers: { text: string; url: string }[];
  trial: { slug: string; name: string; days: number; thenUsd: number } | null;
}

export interface UnoRun {
  id: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface UnoBoxMetrics {
  ok: boolean;
  boxId: number;
  live: boolean;
  sampledAt: string | null;
  uptimeS: number;
  cpu: { usagePct: number; vcpu: number } | null;
  mem: { usedMb: number; limitMb: number } | null;
  disk: { usedGb: number; totalGb: number } | null;
}

export interface UnoRunRequest {
  script: string;
  timeoutS: number;
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
}

type Fetch = typeof fetch;
type Json = Record<string, unknown>;

export function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

export function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : [];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Only Uno's and Stripe's own pages are ever opened. */
export function safeUrl(value: unknown, base: string): string | null {
  try {
    const url = new URL(text(value));
    if (url.origin === new URL(base).origin) return url.href;
    if (url.protocol !== "https:") return null;
    return /(^|\.)(uno\.place|uno4\.dev|stripe\.com)$/u.test(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** The id in an answer that made a computer. */
export function createdId(body: unknown): number | null {
  const answer = record(body);
  const id = num(answer.id) || num(record(answer.box).id) || num(record(answer.server).id);
  return id > 0 ? id : null;
}

function quota(value: unknown): UnoQuota | null {
  const body = record(value);
  return num(body.limit) > 0 ? { used: num(body.used), limit: num(body.limit) } : null;
}

async function parse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return { text: text.slice(0, 40_000), error: text.slice(0, 200) };
  }
}

function errorOf(status: number, body: Record<string, unknown>): UnoApiError {
  const code = typeof body.code === "string" ? body.code : "";
  const error = typeof body.error === "string" ? body.error : "";
  const detail = typeof body.message === "string" ? body.message : "";
  return new UnoApiError(
    status,
    code || error || `HTTP_${status}`,
    detail || error || `Uno answered ${status}`,
  );
}

function runOf(body: Record<string, unknown>): UnoRun {
  const exit = body.exit_code;
  return {
    id: String(body.id ?? body.run_id ?? ""),
    exitCode: typeof exit === "number" ? exit : null,
    stdout: typeof body.stdout === "string" ? body.stdout : "",
    stderr: typeof body.stderr === "string" ? body.stderr : "",
  };
}

export class UnoClient {
  constructor(
    private readonly base: string,
    private readonly apiKey: string | null,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  private async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (this.apiKey !== null) headers.authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    const parsed = await parse(response);
    if (!response.ok) throw errorOf(response.status, parsed);
    return parsed;
  }

  async startDeviceFlow(clientName: string): Promise<DeviceStart> {
    const body = await this.request("POST", "/api/v1/agent/connect", {
      client_name: clientName,
    });
    return {
      deviceCode: String(body.device_code),
      userCode: String(body.user_code),
      verificationUrl: String(body.verification_url),
      expiresIn: Number(body.expires_in),
    };
  }

  /** The key, or null while the person has not approved yet. */
  async claimKey(
    deviceCode: string,
    waitS: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const body = await this.request("POST", "/api/v1/agent/connect/token", {
        device_code: deviceCode,
        wait: waitS,
        format: "json",
      }, signal);
      const key = body.token;
      if (typeof key !== "string" || key === "")
        throw new UnoApiError(502, "NO_KEY", "Uno did not return a key");
      return key;
    } catch (error) {
      if (error instanceof UnoApiError && error.code === "AUTHORIZATION_PENDING")
        return null;
      throw error;
    }
  }

  async computers(): Promise<UnoComputer[]> {
    const body = await this.request("GET", "/api/v1/boxes");
    const rows = Array.isArray(body) ? body : body.boxes;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row: Record<string, unknown>) =>
      typeof row.id === "number" && typeof row.name === "string"
        ? [
            {
              id: row.id,
              name: row.name === "" ? `computer ${row.id}` : row.name,
              status: String(row.status ?? ""),
              ramMb: num(row.ram_mb),
              vcpu: num(row.vcpu),
              diskGb: num(row.disk_gb),
              temporary: row.lifecycle === "run_managed",
            },
          ]
        : [],
    );
  }

  async wake(id: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.request("POST", `/api/v1/boxes/${id}/wake`, {}, signal);
    } catch (error) {
      // A busy computer is an awake one.
      if (error instanceof UnoApiError && error.code === "BOX_BUSY") return;
      throw error;
    }
  }

  async sleep(id: number, signal?: AbortSignal): Promise<void> {
    await this.request("POST", `/api/v1/boxes/${id}/sleep`, {}, signal);
  }

  async reboot(id: number, signal?: AbortSignal): Promise<void> {
    await this.request("POST", `/api/v1/boxes/${id}/reboot`, {}, signal);
  }

  /** A server inside the plan. Uno refuses what does not fit, nothing is bought. */
  async createComputer(request: {
    name: string;
    ramMb: number;
    vcpu: number;
    diskGb: number;
  }): Promise<number | null> {
    const body = await this.request("POST", "/api/v1/work/servers", {
      name: request.name,
      ram_mb: request.ramMb,
      vcpu: request.vcpu,
      disk_gb: request.diskGb,
      comment: "Created from bb",
    });
    return createdId(body);
  }

  async exitIp(signal?: AbortSignal): Promise<ExitStatus> {
    return parseExitStatus(await this.request("GET", "/api/v1/exit-ip", undefined, signal));
  }

  /** There is no turning off here on purpose: that is the Uno console's. */
  async turnOnExitIp(id: number, country: string, signal?: AbortSignal): Promise<void> {
    await this.request("PUT", `/api/v1/boxes/${id}/exit-ip`, { enabled: true, country }, signal);
  }

  /** Every computer on the address moves with it. Once in 30 days. */
  async replaceExitAddress(id: number, country: string): Promise<void> {
    await this.request("POST", `/api/v1/exit-ip/addresses/${id}/replace`, { country });
  }

  async account(): Promise<UnoAccount> {
    const body = await this.request("GET", "/api/v1/account/status");
    const plan = record(body.plan);
    const quotas = record(body.quotas);
    const fallback = `${this.base}/billing?tab=plan`;
    return {
      plan:
        text(plan.slug) === ""
          ? null
          : {
              name: text(plan.name) || text(plan.slug),
              status: text(plan.status),
              priceUsd: num(plan.price_usd),
            },
      renewal: text(record(body.renewal).text) || null,
      memory: quota(quotas.memory_mb),
      disk: quota(quotas.disk_gb),
      needs: list(body.needs_you).flatMap((need) => {
        const url = safeUrl(need.url, this.base);
        return text(need.say) === "" || url === null
          ? []
          : [{ text: text(need.say), url }];
      }),
      manageUrl: safeUrl(body.manage_url, this.base) ?? fallback,
    };
  }

  /** What an account without a plan can pay for. */
  async offers(): Promise<UnoOffers> {
    const body = await this.request("GET", "/api/v1/agent/next");
    const needs = record(record(body.whats_next).needs_a_computer);
    const trial = record(needs.card_trial);
    const plans = list(needs.plans);
    // Claude Code or Codex plus bb's daemon need more than Small's 1 GB.
    const plus = plans.find((plan) => plan.slug === "plus");
    return {
      offers: plans.flatMap((plan) => {
        const url = safeUrl(plan.checkout_url, this.base);
        return url === null
          ? []
          : [{ text: `${text(plan.name)}, $${num(plan.price_usd)}/mo + VAT`, url }];
      }),
      trial:
        text(trial.plan) === ""
          ? null
          : {
              slug: plus === undefined ? text(trial.plan) : "plus",
              name:
                plus === undefined
                  ? text(trial.plan_name) || text(trial.plan)
                  : text(plus.name),
              days: num(trial.days),
              thenUsd:
                plus === undefined
                  ? num(trial.then_usd_per_month)
                  : num(plus.price_usd),
            },
    };
  }

  /** A Stripe page: the card and the consent are the person's, on that page. */
  async trialLink(plan: string, country: string | null): Promise<string> {
    const body = await this.request("POST", "/api/v1/agent/card-link", {
      plan,
      ...(country === null ? {} : { exit_ip: country }),
    });
    const url = safeUrl(body.url, this.base);
    if (url === null) throw new UnoApiError(502, "NO_LINK", "Uno did not return a link");
    return url;
  }

  /** Any call the agent makes. Spark has its own host and a token only for it. */
  async call(
    method: string,
    path: string,
    body: unknown,
    code: string | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!path.startsWith("/v1/apps"))
      return this.request(method, path, body, signal);
    const token = text((await this.request("POST", "/api/v1/spark/token", {}, signal)).token);
    if (token === "") throw new UnoApiError(502, "NO_SPARK", "Spark is not available");
    const response = await this.fetchFn(`${SPARK_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(code === undefined
          ? body === undefined
            ? {}
            : { "content-type": "application/json" }
          : { "content-type": "text/plain" }),
      },
      ...(code !== undefined
        ? { body: code }
        : body !== undefined
          ? { body: JSON.stringify(body) }
          : {}),
      signal,
    });
    const parsed = await parse(response);
    if (!response.ok) throw errorOf(response.status, parsed);
    return parsed;
  }

  async guide(signal: AbortSignal): Promise<string> {
    const response = await this.fetchFn(`${this.base}/llms.txt`, { signal });
    if (!response.ok) throw new UnoApiError(response.status, "NO_GUIDE", "Could not read the guide");
    return response.text();
  }

  async publish(
    zip: Uint8Array,
    slug: string | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    const form = new FormData();
    form.append("file", new Blob([Uint8Array.from(zip)]), "site.zip");
    if (slug !== undefined) form.append("slug", slug);
    const response = await this.fetchFn(`${this.base}/api/v1/deploy`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey ?? ""}` },
      body: form,
      signal,
    });
    const parsed = await parse(response);
    if (!response.ok) throw errorOf(response.status, parsed);
    return parsed;
  }

  async run(
    id: number,
    request: UnoRunRequest,
    signal?: AbortSignal,
  ): Promise<UnoRun> {
    const body = await this.request(
      "POST",
      `/api/v1/boxes/${id}/run`,
      {
        script: request.script,
        timeout_s: request.timeoutS,
        shutdown: "keep",
        wait_s: 0,
      },
      signal,
    );
    return runOf(body);
  }

  async getRun(id: number, runId: string, signal?: AbortSignal): Promise<UnoRun> {
    const body = await this.request(
      "GET",
      `/api/v1/boxes/${id}/runs/${runId}`,
      undefined,
      signal,
    );
    return runOf(body);
  }

  async metrics(id: number, signal?: AbortSignal): Promise<UnoBoxMetrics> {
    const body = await this.request(
      "GET",
      `/api/v1/boxes/${id}/metrics`,
      undefined,
      signal,
    );
    const cpuRaw = record(body.cpu);
    const memRaw = record(body.mem);
    const diskRaw = record(body.disk);
    const finiteOrNull = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const cpuPct = finiteOrNull(cpuRaw.usage_pct);
    const cpuVcpu = finiteOrNull(cpuRaw.vcpu);
    const memUsed = finiteOrNull(memRaw.used_mb);
    const memLimit = finiteOrNull(memRaw.limit_mb);
    const diskUsed = finiteOrNull(diskRaw.used_gb);
    const diskTotal = finiteOrNull(diskRaw.total_gb);
    return {
      ok: body.ok !== false,
      boxId: finiteOrNull(body.box_id) ?? id,
      live: body.live === true,
      sampledAt: typeof body.sampled_at === "string" ? body.sampled_at : null,
      uptimeS: finiteOrNull(body.uptime_s) ?? 0,
      cpu:
        cpuPct !== null && cpuVcpu !== null
          ? { usagePct: cpuPct, vcpu: cpuVcpu }
          : null,
      mem:
        memUsed !== null && memLimit !== null
          ? { usedMb: memUsed, limitMb: memLimit }
          : null,
      disk:
        diskUsed !== null && diskTotal !== null
          ? { usedGb: diskUsed, totalGb: diskTotal }
          : null,
    };
  }
}
