// Uno API, the few calls this plugin needs. The key comes from the agent
// device flow (POST /api/v1/agent/connect): it can wake, sleep and run commands
// on a computer, but it cannot create one or spend money.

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
}

export interface UnoRun {
  id: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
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

async function parse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return { error: text.slice(0, 200) };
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
  async claimKey(deviceCode: string, waitS: number): Promise<string | null> {
    try {
      const body = await this.request("POST", "/api/v1/agent/connect/token", {
        device_code: deviceCode,
        wait: waitS,
        format: "json",
      });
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
        ? [{ id: row.id, name: row.name, status: String(row.status ?? "") }]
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
}
