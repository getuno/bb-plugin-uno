import { UnoApiError, type UnoClient } from "./uno-client.js";

const POLL_WAIT_S = 20;

export interface ConnectionState {
  approveUrl: string | null;
  error: string | null;
}

/** bb asks for a key, the person approves it in the Uno console, bb picks it up. */
export class Connection {
  private attempt: AbortController | null = null;
  private current: ConnectionState = { approveUrl: null, error: null };

  constructor(
    private readonly deps: {
      client(): Promise<UnoClient>;
      clientName: string;
      onKey(key: string): Promise<void>;
      onChange(): void;
    },
  ) {}

  get state(): ConnectionState {
    return this.current;
  }

  private set(state: ConnectionState): void {
    this.current = state;
    this.deps.onChange();
  }

  async start(): Promise<string> {
    this.attempt?.abort();
    const attempt = new AbortController();
    this.attempt = attempt;
    const uno = await this.deps.client();
    const device = await uno.startDeviceFlow(this.deps.clientName);
    if (attempt.signal.aborted) throw new Error("Cancelled.");
    this.set({ approveUrl: device.verificationUrl, error: null });
    void this.wait(uno, device.deviceCode, attempt.signal);
    return device.verificationUrl;
  }

  cancel(): void {
    this.attempt?.abort();
    this.attempt = null;
    this.set({ approveUrl: null, error: null });
  }

  dispose(): void {
    this.attempt?.abort();
  }

  private async wait(
    uno: UnoClient,
    deviceCode: string,
    signal: AbortSignal,
  ): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const key = await uno.claimKey(deviceCode, POLL_WAIT_S, signal);
        if (signal.aborted) return;
        failures = 0;
        if (key === null) continue;
        await this.deps.onKey(key);
        this.set({ approveUrl: null, error: null });
        return;
      } catch (error) {
        if (signal.aborted) return;
        const final =
          error instanceof UnoApiError && error.status < 500 && error.status !== 429;
        failures += 1;
        if (final || failures > 20) {
          this.set({ approveUrl: null, error: connectError(error) });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }
}

export function connectError(error: unknown): string {
  if (error instanceof UnoApiError) {
    if (error.code === "ACCESS_DENIED") return "You declined the request.";
    if (error.code === "EXPIRED_CODE") return "The request ran out. Connect again.";
    return error.message;
  }
  return "Could not reach Uno. Check your connection and try again.";
}
