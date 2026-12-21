import { type Lease, LeasePool, type LeasePoolOptions } from "../src/main/services/sftp/lease-pool";
import { describe, expect, test } from "bun:test";

class Channel {
  ended = 0;
  dead = false;
  closed: () => void = () => {};
  /** The server dropped it. */
  drop(): void {
    this.dead = true;
    this.closed();
  }
}

function fixture(
  size: number,
  options: Partial<LeasePoolOptions<Channel>> = {},
): { pool: LeasePool<Channel>; opened: Channel[] } {
  const opened: Channel[] = [];
  const pool = new LeasePool<Channel>({
    size,
    open: async () => {
      const channel = new Channel();
      opened.push(channel);
      return channel;
    },
    close: (channel) => {
      channel.ended++;
      channel.drop();
    },
    onClosed: (channel, closed) => {
      channel.closed = closed;
    },
    ...options,
  });
  return { pool, opened };
}

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** "waiting", or how the acquire ended so far. */
function track(pending: Promise<Lease<Channel>>): { state: string; lease?: Lease<Channel> } {
  const seen: { state: string; lease?: Lease<Channel> } = { state: "waiting" };
  pending.then(
    (lease) => Object.assign(seen, { state: "served", lease }),
    (err: Error) => Object.assign(seen, { state: err.message }),
  );
  return seen;
}

describe("LeasePool", () => {
  test("reuses released resources and never opens more than its size", async () => {
    const { pool, opened } = fixture(2);
    const a = await pool.acquire();
    const b = await pool.acquire();
    const waiting = track(pool.acquire());
    await tick();
    expect(waiting.state).toBe("waiting");
    a.release();
    a.release();
    await tick();
    expect(waiting.lease?.resource).toBe(a.resource);
    expect(opened).toHaveLength(2);
    b.release();
    expect(pool.size).toBe(2);
  });

  test("shared callers join one resource and coalesce its open", async () => {
    const { pool, opened } = fixture(4);
    const leases = await Promise.all(Array.from({ length: 12 }, () => pool.acquireShared()));
    expect(opened).toHaveLength(1);
    expect(new Set(leases.map((lease) => lease.resource)).size).toBe(1);
  });

  test("exclusive and shared leases never hold the same resource", async () => {
    const { pool } = fixture(2);
    const shared = await pool.acquireShared();
    const exclusive = await pool.acquire();
    expect(exclusive.resource).not.toBe(shared.resource);
    const waiting = track(pool.acquire());
    const joined = await pool.acquireShared();
    expect(joined.resource).toBe(shared.resource);
    shared.release();
    await tick();
    expect(waiting.state).toBe("waiting");
    joined.release();
    await tick();
    expect(waiting.lease?.resource).toBe(shared.resource);
  });

  for (const kind of ["exclusive", "shared"] as const) {
    for (const how of ["is released as broken", "closes on its own"] as const) {
      test(`when an ${kind} resource ${how}, one waiter gets a fresh one and the rest keep waiting`, async () => {
        const { pool, opened } = fixture(2);
        const failing = await (kind === "shared" ? pool.acquireShared() : pool.acquire());
        const healthy = await pool.acquire();
        const first = track(pool.acquire());
        const second = track(pool.acquire());
        if (how === "closes on its own") failing.resource.drop();
        else failing.release(true);
        await tick();
        expect(first.lease?.resource).toBe(opened[2]);
        expect(second.state).toBe("waiting");
        expect(failing.resource.ended).toBe(1);
        failing.release(true);
        expect(pool.size).toBe(2);
        healthy.release();
        await tick();
        expect(second.lease?.resource).toBe(healthy.resource);
      });
    }
  }

  test("a failed open rejects only its caller, then the next waiter tries", async () => {
    let attempts = 0;
    const { pool } = fixture(1, {
      open: async () => {
        await tick();
        if (++attempts === 1) throw new Error("refused");
        return new Channel();
      },
    });
    const first = track(pool.acquire());
    const second = track(pool.acquire());
    await tick(30);
    expect(first.state).toBe("refused");
    expect(second.state).toBe("served");
    expect(attempts).toBe(2);
  });

  test("a failed shared open passes to the next shared caller", async () => {
    let attempts = 0;
    const { pool } = fixture(2, {
      open: async () => {
        if (++attempts === 1) throw new Error("refused");
        return new Channel();
      },
    });
    const callers = Array.from({ length: 3 }, () => track(pool.acquireShared()));
    await tick();
    expect(callers.map((caller) => caller.state)).toEqual(["refused", "served", "served"]);
    expect(attempts).toBe(2);
  });

  test("an open that throws synchronously rejects its caller and frees the slot", async () => {
    const { pool } = fixture(1, {
      open: () => {
        throw new Error("Not connected");
      },
    });
    await expect(pool.acquire()).rejects.toThrow("Not connected");
    expect(pool.size).toBe(0);
  });

  test("aborting a waiter removes it from the queue", async () => {
    const { pool } = fixture(1);
    const held = await pool.acquire();
    const controller = new AbortController();
    const aborted = track(pool.acquire(controller.signal));
    const next = track(pool.acquire());
    controller.abort();
    held.release();
    await tick();
    expect(aborted.state).toBe("Transfer aborted");
    expect(next.state).toBe("served");
  });

  test("aborting during an open rejects at once and keeps the resource for the next caller", async () => {
    let finish!: (channel: Channel) => void;
    const { pool } = fixture(1, { open: () => new Promise((resolve) => (finish = resolve)) });
    const controller = new AbortController();
    const aborted = track(pool.acquire(controller.signal));
    const next = track(pool.acquire());
    await tick();
    controller.abort();
    await tick();
    expect(aborted.state).toBe("Transfer aborted");
    expect(next.state).toBe("waiting");
    const channel = new Channel();
    finish(channel);
    await tick();
    expect(next.lease?.resource).toBe(channel);
  });

  test("waiting too long rejects with ETIMEDOUT and leaves the pool usable", async () => {
    const { pool } = fixture(1, { timeoutMs: 20 });
    const held = await pool.acquire();
    await expect(pool.acquire()).rejects.toMatchObject({ code: "ETIMEDOUT" });
    held.release();
    expect((await pool.acquire()).resource).toBe(held.resource);
  });

  test("an open that is too slow rejects with ETIMEDOUT, and its late resource is closed", async () => {
    let finish!: (channel: Channel) => void;
    const { pool } = fixture(1, { timeoutMs: 20, open: () => new Promise((resolve) => (finish = resolve)) });
    await expect(pool.acquire()).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(pool.size).toBe(0);
    const late = new Channel();
    finish(late);
    await tick();
    expect(late.ended).toBe(1);
  });

  test("an idle resource that died is not handed out again", async () => {
    const { pool, opened } = fixture(2, { onClosed: undefined, isClosed: (channel) => channel.dead });
    const first = await pool.acquire();
    first.release();
    first.resource.dead = true;
    expect((await pool.acquire()).resource).toBe(opened[1]);
    expect(pool.size).toBe(1);
  });

  test("closing the pool rejects waiters and closes everything, exclusive resources on release", async () => {
    const { pool, opened } = fixture(3);
    const exclusive = await pool.acquire();
    const shared = await pool.acquireShared();
    const idle = await pool.acquire();
    const waiting = track(pool.acquire());
    idle.release();
    await tick();
    waiting.lease!.release();
    const held = await pool.acquire();
    const queued = track(pool.acquire());
    pool.close(new Error("Connection lost"));
    await tick();
    expect(queued.state).toBe("Connection lost");
    expect(shared.resource.ended).toBe(1);
    expect(exclusive.resource.ended).toBe(0);
    exclusive.release();
    held.release();
    shared.release();
    expect(opened.map((channel) => channel.ended)).toEqual([1, 1, 1]);
    await expect(pool.acquire()).rejects.toThrow("Connection lost");
  });

  test("a resource that finishes opening after the pool closed is closed too", async () => {
    let finish!: (channel: Channel) => void;
    const { pool } = fixture(1, { open: () => new Promise((resolve) => (finish = resolve)) });
    const pending = track(pool.acquire());
    await tick();
    pool.close(new Error("Connection replaced"));
    await tick();
    expect(pending.state).toBe("Connection replaced");
    const late = new Channel();
    finish(late);
    await tick();
    expect(late.ended).toBe(1);
  });
});
