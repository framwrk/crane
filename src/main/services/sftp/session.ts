import type { ConnectProfile, SessionStatus } from "@shared/sftp/sftp.types";
import type { ConnectionAdapter, ConnectionEnding } from "./connection-adapter";
import { ConnectionCancelledError } from "@shared/sftp/sftp-errors";

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

export interface SessionHooks {
  /** A fresh adapter for one dial. */
  createAdapter(onDrop: () => void): ConnectionAdapter;
  autoReconnect(): boolean;
  onStatus(status: SessionStatus, detail?: string): void;
  /** The Session is over for good. Runs once, before any final status. */
  onEnd(): void;
}

/**
 * The lifecycle of one Session, the same for every protocol: connect, cancel,
 * reconnect with backoff, and disconnect. Each dial gets its own adapter, so
 * anything reported by an adapter that is no longer `adapter` is out of date.
 */
export class Session {
  status: SessionStatus = "connecting";
  /** The connection that is opening or live; null between a drop and the next dial, and once over. */
  adapter: ConnectionAdapter | null = null;
  private ended = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly id: string,
    readonly profile: ConnectProfile,
    private hooks: SessionHooks,
  ) {}

  /** Connect for the first time. Resolves with the initial path; a failure ends the Session. */
  async start(): Promise<string> {
    try {
      this.setStatus("connecting");
      const adapter = await this.dial();
      const initialPath = await adapter.initialPath();
      if (this.ended) throw new ConnectionCancelledError();
      return initialPath;
    } catch (err) {
      this.end("cancelled");
      throw err;
    }
  }

  /** Abandon a connect that is still opening. */
  cancel(): void {
    if (this.end("cancelled")) this.setStatus("disconnected", "Connection cancelled");
  }

  disconnect(): void {
    if (this.end("disconnected")) this.setStatus("disconnected", "Disconnected");
  }

  /** User-triggered retry after reconnects were exhausted. */
  reconnectNow(): void {
    if (this.status !== "disconnected") return;
    this.reconnectAttempt = 0;
    this.setStatus("reconnecting", "Manual retry");
    void this.redial();
  }

  /** An operation failed. Only an error the adapter reads as a drop starts a reconnect. */
  noteFailure(err: unknown): void {
    const adapter = this.adapter;
    if (adapter && this.status === "connected" && adapter.isDrop?.(err)) this.lose(adapter);
  }

  private setStatus(status: SessionStatus, detail?: string): void {
    this.status = status;
    this.hooks.onStatus(status, detail);
  }

  private async dial(): Promise<ConnectionAdapter> {
    if (this.ended) throw new ConnectionCancelledError();
    let dropped = false;
    const adapter: ConnectionAdapter = this.hooks.createAdapter(() => {
      dropped = true;
      this.lose(adapter);
    });
    this.adapter = adapter;
    try {
      await adapter.open();
      if (!this.ended) {
        this.reconnectAttempt = 0;
        this.setStatus("connected");
        // It may have dropped before there was a connected Session to lose it.
        if (dropped) this.lose(adapter);
      }
      // Ended during the dial, or by whoever just heard it connected.
      if (this.ended) throw new ConnectionCancelledError();
      return adapter;
    } catch (err) {
      adapter.close("cancelled");
      if (this.adapter === adapter) this.adapter = null;
      throw err;
    }
  }

  private lose(adapter: ConnectionAdapter): void {
    if (this.adapter !== adapter || this.status !== "connected") return;
    this.adapter = null;
    adapter.close("lost");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.hooks.autoReconnect()) {
      this.setStatus("disconnected", "Automatic reconnect is off");
      return;
    }
    const attempt = this.reconnectAttempt;
    if (attempt >= RECONNECT_DELAYS_MS.length) {
      this.setStatus("disconnected", "Reconnect attempts exhausted");
      return;
    }
    this.reconnectAttempt = attempt + 1;
    this.setStatus("reconnecting", `Attempt ${attempt + 1}`);
    if (this.ended) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.redial();
    }, RECONNECT_DELAYS_MS[attempt]);
  }

  private async redial(): Promise<void> {
    try {
      await this.dial();
    } catch {
      if (!this.ended) this.scheduleReconnect();
    }
  }

  /** Release everything without a status event. False when the Session was already over. */
  private end(ending: ConnectionEnding): boolean {
    if (this.ended) return false;
    this.ended = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const adapter = this.adapter;
    this.adapter = null;
    adapter?.close(ending);
    this.hooks.onEnd();
    return true;
  }
}
