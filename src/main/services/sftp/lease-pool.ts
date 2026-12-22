import { boundedAcquire } from "../../utils/concurrency";

const LEASE_TIMEOUT_MS = 20_000;

export interface Lease<T> {
  resource: T;
  /** Idempotent. Pass true when the resource failed, so it is closed instead of reused. */
  release(broken?: boolean): void;
}

export interface LeasePoolOptions<T> {
  /** Most resources open at once, counting ones still opening. */
  size: number;
  open(): Promise<T>;
  close(resource: T): void;
  /** Checked before reuse, for resources that only expose a flag when they die. */
  isClosed?(resource: T): boolean;
  /** Subscribe to a resource closing on its own, so its slot is freed at once. */
  onClosed?(resource: T, closed: () => void): void;
  /** Bounds waiting for a slot and opening a resource, each on its own clock. */
  timeoutMs?: number;
}

interface Slot<T> {
  resource: T;
  users: number;
  shared: boolean;
}

interface Request<T> {
  shared: boolean;
  settled: boolean;
  resolve(lease: Lease<T>): void;
  reject(err: Error): void;
  /** The wait is over because an open started for this request; that has its own limit. */
  stopWaiting(): void;
}

/**
 * Leases the channels or clients of one live connection. Exclusive and shared
 * leases draw on the same slots, and every change that could free one ends in
 * `serve()`, so a waiter never sits beside free capacity. When the connection
 * is lost or replaced, close the pool and make a new one.
 */
export class LeasePool<T> {
  private slots: Slot<T>[] = [];
  private queue: Request<T>[] = [];
  private opening = new Set<Request<T>>();
  private closedWith: Error | null = null;

  constructor(private options: LeasePoolOptions<T>) {}

  /** Resources open or opening. */
  get size(): number {
    return this.slots.length + this.opening.size;
  }

  /** Sole use of a resource. */
  acquire(signal?: AbortSignal): Promise<Lease<T>> {
    return this.request(false, signal);
  }

  /** Use of a resource alongside other shared leases; joins one already open when it can. */
  acquireShared(signal?: AbortSignal): Promise<Lease<T>> {
    return this.request(true, signal);
  }

  /** Reject everyone waiting and close every resource; exclusive ones close when released. */
  close(err: Error): void {
    if (this.closedWith) return;
    this.closedWith = err;
    const slots = this.slots;
    this.slots = [];
    for (const request of [...this.queue, ...this.opening]) request.reject(err);
    for (const slot of slots) if (slot.shared || slot.users === 0) this.closeResource(slot.resource);
  }

  private async request(shared: boolean, signal?: AbortSignal): Promise<Lease<T>> {
    signal?.throwIfAborted();
    if (this.closedWith) throw this.closedWith;
    return new Promise((resolve, reject) => {
      const settle = (): boolean => {
        if (request.settled) return false;
        request.settled = true;
        request.stopWaiting();
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const request: Request<T> = {
        shared,
        settled: false,
        resolve: (lease) => {
          if (settle()) resolve(lease);
        },
        reject: (err) => {
          if (settle()) reject(err);
        },
        stopWaiting: () => {
          clearTimeout(timer);
          const index = this.queue.indexOf(request);
          if (index !== -1) this.queue.splice(index, 1);
        },
      };
      const onAbort = (): void => request.reject(Object.assign(new Error("Transfer aborted"), { name: "AbortError" }));
      const timer = setTimeout(
        () => request.reject(Object.assign(new Error("Transfer connection timed out"), { code: "ETIMEDOUT" })),
        this.options.timeoutMs ?? LEASE_TIMEOUT_MS,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(request);
      this.serve();
    });
  }

  /** Give waiters whatever is available, in arrival order. */
  private serve(): void {
    if (this.closedWith) return;
    for (const slot of [...this.slots]) {
      if (slot.users === 0 && this.options.isClosed?.(slot.resource)) this.retire(slot);
    }
    for (const request of [...this.queue]) {
      if (request.settled) continue;
      const slot = request.shared ? this.slotToShare() : this.idleSlot(false);
      if (slot) {
        this.grant(slot, request);
        continue;
      }
      // Shared callers wait for a shared resource that is already opening.
      if (request.shared && [...this.opening].some((other) => other.shared)) continue;
      if (this.size < this.options.size) {
        void this.openFor(request);
        continue;
      }
      const reclaimed = request.shared ? undefined : this.idleSlot(true);
      if (reclaimed) this.grant(reclaimed, request);
    }
  }

  private idleSlot(shared: boolean): Slot<T> | undefined {
    return this.slots.findLast((slot) => slot.users === 0 && slot.shared === shared);
  }

  private slotToShare(): Slot<T> | undefined {
    let best: Slot<T> | undefined;
    for (const slot of this.slots) {
      if (slot.shared && (!best || slot.users < best.users)) best = slot;
    }
    return best ?? this.idleSlot(false);
  }

  private grant(slot: Slot<T>, request: Request<T>): void {
    slot.shared = request.shared;
    slot.users++;
    let released = false;
    request.resolve({
      resource: slot.resource,
      release: (broken = false) => {
        if (released) return;
        released = true;
        this.release(slot, broken);
      },
    });
  }

  private release(slot: Slot<T>, broken: boolean): void {
    slot.users--;
    if (this.closedWith) {
      // Shared resources were closed with the pool.
      if (!slot.shared) this.closeResource(slot.resource);
      return;
    }
    if (broken || this.options.isClosed?.(slot.resource)) this.retire(slot);
    this.serve();
  }

  private async openFor(request: Request<T>): Promise<void> {
    request.stopWaiting();
    this.opening.add(request);
    try {
      const resource = await boundedAcquire(
        (async () => this.options.open())(),
        (late) => this.closeResource(late),
        this.options.timeoutMs ?? LEASE_TIMEOUT_MS,
      );
      this.opening.delete(request);
      if (this.closedWith) {
        this.closeResource(resource);
        return;
      }
      const slot: Slot<T> = { resource, users: 0, shared: request.shared };
      this.slots.push(slot);
      this.options.onClosed?.(resource, () => {
        this.retire(slot);
        this.serve();
      });
      // A caller that gave up meanwhile leaves the resource for the next one.
      if (!request.settled) this.grant(slot, request);
    } catch (err) {
      this.opening.delete(request);
      request.reject(err as Error);
    }
    this.serve();
  }

  private retire(slot: Slot<T>): void {
    const index = this.slots.indexOf(slot);
    if (index === -1) return;
    this.slots.splice(index, 1);
    this.closeResource(slot.resource);
  }

  private closeResource(resource: T): void {
    try {
      this.options.close(resource);
    } catch {
      // already dead
    }
  }
}
