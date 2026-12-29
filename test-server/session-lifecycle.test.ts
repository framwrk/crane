import type { ConnectProfile, SessionStatusEvent } from "../src/shared/sftp/sftp.types";
import type { ConnectionAdapter, ConnectionContext, ConnectionEnding } from "../src/main/services/sftp/connection-adapter";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { S3ConnectionAdapter } from "../src/main/services/s3/s3-connection";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { SmbConnectionAdapter } from "../src/main/services/smb/smb-connection";
import { WebDavConnectionAdapter } from "../src/main/services/webdav/webdav-connection";

const profile: ConnectProfile = {
  protocol: "sftp",
  host: "example.test",
  port: 22,
  username: "crane",
  auth: { method: "password", password: "secret" },
};

/** A connection whose dial the test finishes by hand. */
class MemoryAdapter implements ConnectionAdapter {
  readonly endings: ConnectionEnding[] = [];
  succeed!: () => void;
  fail!: (err: Error) => void;
  private opening = new Promise<void>((resolve, reject) => {
    this.succeed = resolve;
    this.fail = reject;
  });
  path: () => Promise<string> = async () => "/home";

  constructor(readonly context: ConnectionContext) {}

  open(): Promise<void> {
    return this.opening;
  }

  initialPath(): Promise<string> {
    return this.path();
  }

  close(ending: ConnectionEnding): void {
    this.endings.push(ending);
  }

  isDrop(err: unknown): boolean {
    return (err as NodeJS.ErrnoException).code === "ECONNRESET";
  }

  drop(): void {
    this.context.onDrop();
  }
}

/** Reconnect timers wait here instead of on the clock. */
let timers: { delay: number; run: () => void }[] = [];
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

beforeEach(() => {
  timers = [];
  globalThis.setTimeout = ((run: () => void, delay: number) => {
    const timer = { delay, run };
    timers.push(timer);
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timer: unknown) => {
    timers = timers.filter((other) => other !== timer);
  }) as unknown as typeof clearTimeout;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
});

/** Let every pending promise callback run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fixture(options: { autoReconnect?: boolean } = {}): {
  manager: SessionManager;
  dials: MemoryAdapter[];
  statuses: () => string[];
  events: SessionStatusEvent[];
  /** Fire the one waiting reconnect timer and return its delay. */
  nextRetry: () => Promise<number>;
  connected: () => Promise<{ sessionId: string; adapter: MemoryAdapter }>;
} {
  const events: SessionStatusEvent[] = [];
  const dials: MemoryAdapter[] = [];
  const manager = new SessionManager(
    { verifyHostKey: async () => true, onStatus: (event) => events.push(event) },
    () => options,
    (_profile, context) => {
      const adapter = new MemoryAdapter(context);
      dials.push(adapter);
      return adapter;
    },
  );
  return {
    manager,
    dials,
    events,
    statuses: () => events.map(({ status, detail }) => (detail ? `${status}: ${detail}` : status)),
    nextRetry: async () => {
      expect(timers).toHaveLength(1);
      const [timer] = timers.splice(0);
      timer.run();
      await settle();
      return timer.delay;
    },
    connected: async () => {
      const connecting = manager.connect(profile);
      dials[0].succeed();
      const { sessionId } = await connecting;
      return { sessionId, adapter: dials[0] };
    },
  };
}

describe("connecting", () => {
  test("reports connecting, then connected, and resolves with the initial path", async () => {
    const { manager, dials, statuses } = fixture();
    const connecting = manager.connect(profile, "attempt");
    expect(statuses()).toEqual(["connecting"]);
    dials[0].succeed();
    expect(await connecting).toEqual({ sessionId: "s1", initialPath: "/home" });
    expect(statuses()).toEqual(["connecting", "connected"]);
    expect(manager.status("s1")).toBe("connected");
    expect(dials[0].endings).toEqual([]);

    // The attempt has settled, so cancelling it changes nothing.
    manager.cancelConnect("attempt");
    expect(manager.status("s1")).toBe("connected");
  });

  test("a failed dial rejects with its error and forgets the Session", async () => {
    const { manager, dials, statuses } = fixture();
    const connecting = manager.connect(profile);
    dials[0].fail(Object.assign(new Error("Refused"), { code: "ECONNREFUSED" }));
    await expect(connecting).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(manager.sessionCount()).toBe(0);
    expect(statuses()).toEqual(["connecting"]);
    expect(dials[0].endings).toEqual(["cancelled"]);
    expect(timers).toEqual([]);
  });

  test("a failed initial path closes the connection", async () => {
    const { manager, dials } = fixture();
    const connecting = manager.connect(profile);
    dials[0].path = async () => {
      throw new Error("No home");
    };
    dials[0].succeed();
    await expect(connecting).rejects.toThrow("No home");
    expect(manager.sessionCount()).toBe(0);
    expect(dials[0].endings).toEqual(["cancelled"]);
  });

  test("cancelling during the dial rejects at once and closes a connection that arrives later", async () => {
    const { manager, dials, statuses } = fixture();
    const connecting = manager.connect(profile, "attempt");
    manager.cancelConnect("attempt");
    await expect(connecting).rejects.toMatchObject({ code: "ECANCELED" });
    expect(manager.sessionCount()).toBe(0);
    expect(dials[0].endings).toEqual(["cancelled"]);

    dials[0].succeed();
    await settle();
    expect(dials[0].endings).toEqual(["cancelled", "cancelled"]);
    expect(statuses()).toEqual(["connecting", "disconnected: Connection cancelled"]);
  });

  test("a dial that finishes after disconnect is closed and never reported as connected", async () => {
    const { manager, dials, statuses } = fixture();
    const connecting = manager.connect(profile);
    manager.disconnect("s1");
    expect(manager.sessionCount()).toBe(0);
    dials[0].succeed();
    await expect(connecting).rejects.toThrow("Connection cancelled");
    expect(dials[0].endings).toEqual(["disconnected", "cancelled"]);
    expect(statuses()).toEqual(["connecting", "disconnected: Disconnected"]);
  });

  test("a disconnect while finding the initial path rejects the connect", async () => {
    const { manager, dials } = fixture();
    let found!: (path: string) => void;
    const connecting = manager.connect(profile);
    dials[0].path = () => new Promise((resolve) => (found = resolve));
    dials[0].succeed();
    await settle();
    manager.disconnect("s1");
    found("/home");
    await expect(connecting).rejects.toThrow("Connection cancelled");
    expect(dials[0].endings).toEqual(["disconnected"]);
  });

  test("a listener that disconnects on connected ends the Session", async () => {
    const dials: MemoryAdapter[] = [];
    const manager: SessionManager = new SessionManager(
      {
        verifyHostKey: async () => true,
        onStatus: (event) => {
          if (event.status === "connected") manager.disconnect(event.sessionId);
        },
      },
      undefined,
      (_profile, context) => {
        const adapter = new MemoryAdapter(context);
        dials.push(adapter);
        return adapter;
      },
    );
    const connecting = manager.connect(profile);
    dials[0].succeed();
    await expect(connecting).rejects.toThrow("Connection cancelled");
    expect(manager.sessionCount()).toBe(0);
    expect(dials[0].endings[0]).toBe("disconnected");
  });
});

describe("drops", () => {
  test("a drop during the dial is handled once the Session is connected", async () => {
    const { manager, dials, statuses } = fixture();
    const connecting = manager.connect(profile);
    dials[0].drop();
    expect(statuses()).toEqual(["connecting"]);
    dials[0].succeed();
    await connecting;
    expect(statuses()).toEqual(["connecting", "connected", "reconnecting: Attempt 1"]);
    expect(dials[0].endings).toEqual(["lost"]);
    expect(timers.map(({ delay }) => delay)).toEqual([1000]);
  });

  test("one drop reported twice schedules one reconnect", async () => {
    const { manager, statuses, connected } = fixture();
    const { sessionId, adapter } = await connected();
    adapter.drop();
    adapter.drop();
    manager.noteFailure(sessionId, Object.assign(new Error("Reset"), { code: "ECONNRESET" }));
    expect(statuses().slice(2)).toEqual(["reconnecting: Attempt 1"]);
    expect(adapter.endings).toEqual(["lost"]);
    expect(timers).toHaveLength(1);
  });

  test("reconnecting swaps in a new connection, resets the backoff, and ignores the old one", async () => {
    const { manager, dials, statuses, nextRetry, connected } = fixture();
    const { sessionId, adapter } = await connected();
    adapter.drop();
    expect(await nextRetry()).toBe(1000);
    dials[1].fail(new Error("Still down"));
    await settle();
    expect(await nextRetry()).toBe(2000);
    dials[2].succeed();
    await settle();
    expect(manager.status(sessionId)).toBe("connected");
    expect(statuses().slice(2)).toEqual(["reconnecting: Attempt 1", "reconnecting: Attempt 2", "connected"]);

    adapter.drop();
    expect(manager.status(sessionId)).toBe("connected");

    dials[2].drop();
    expect(statuses().at(-1)).toBe("reconnecting: Attempt 1");
    expect(timers.map(({ delay }) => delay)).toEqual([1000]);
  });

  test("gives up after five attempts, and a manual retry starts over", async () => {
    const { manager, dials, statuses, nextRetry, connected } = fixture();
    const { sessionId, adapter } = await connected();
    adapter.drop();
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      delays.push(await nextRetry());
      dials[attempt].fail(new Error("Still down"));
      await settle();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 15000]);
    expect(statuses().at(-1)).toBe("disconnected: Reconnect attempts exhausted");
    expect(timers).toEqual([]);
    expect(manager.sessionCount()).toBe(1);

    manager.reconnectNow(sessionId);
    expect(statuses().at(-1)).toBe("reconnecting: Manual retry");
    manager.reconnectNow(sessionId);
    expect(dials).toHaveLength(7);
    dials[6].fail(new Error("Still down"));
    await settle();
    expect(statuses().at(-1)).toBe("reconnecting: Attempt 1");
  });

  test("stays disconnected when automatic reconnect is off", async () => {
    const { manager, statuses, connected } = fixture({ autoReconnect: false });
    const { sessionId, adapter } = await connected();
    adapter.drop();
    expect(statuses().at(-1)).toBe("disconnected: Automatic reconnect is off");
    expect(manager.status(sessionId)).toBe("disconnected");
    expect(timers).toEqual([]);
  });

  test("disconnecting between attempts cancels the retry", async () => {
    const { manager, dials, statuses, connected } = fixture();
    const { sessionId, adapter } = await connected();
    adapter.drop();
    manager.disconnect(sessionId);
    expect(timers).toEqual([]);
    expect(dials).toHaveLength(1);
    expect(statuses().at(-1)).toBe("disconnected: Disconnected");
  });

  test("disconnecting during a reconnect closes the late connection quietly", async () => {
    const { manager, dials, statuses, nextRetry, connected } = fixture();
    const { sessionId, adapter } = await connected();
    adapter.drop();
    await nextRetry();
    manager.disconnect(sessionId);
    const before = statuses().length;
    dials[1].succeed();
    await settle();
    expect(dials[1].endings).toEqual(["disconnected", "cancelled"]);
    expect(statuses()).toHaveLength(before);
    expect(timers).toEqual([]);
  });
});

describe("failed operations", () => {
  test("only an error the adapter reads as a drop starts a reconnect", async () => {
    const { manager, statuses, connected } = fixture();
    const { sessionId } = await connected();
    manager.noteFailure(sessionId, Object.assign(new Error("Denied"), { code: "EACCES" }));
    expect(manager.status(sessionId)).toBe("connected");
    manager.noteFailure(sessionId, Object.assign(new Error("Reset"), { code: "ECONNRESET" }));
    expect(statuses().at(-1)).toBe("reconnecting: Attempt 1");
    manager.noteFailure("unknown", new Error("Ignored"));
  });

  const context: ConnectionContext = { verifyHostKey: async () => true, onDrop: () => {} };
  const adapters: [string, ConnectionAdapter][] = [
    ["S3", new S3ConnectionAdapter(profile)],
    ["SMB", new SmbConnectionAdapter(profile, context)],
    ["WebDAV", new WebDavConnectionAdapter(profile)],
  ];
  for (const [name, adapter] of adapters) {
    test(`${name} tells a lost connection from a refused operation`, () => {
      expect(adapter.isDrop?.(Object.assign(new Error("Reset"), { code: "ECONNRESET" }))).toBe(true);
      expect(adapter.isDrop?.(Object.assign(new Error("Denied"), { code: "EACCES" }))).toBe(false);
    });
  }
});
