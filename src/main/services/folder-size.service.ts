import { type Dirent, promises as fs } from "fs";
import type { RemoteFiles } from "./remote-files/remote-files";
import type { SizeTarget } from "@shared/fs/fs.types";
import { join } from "path";
import { mapLimit } from "../utils/concurrency";

const LOCAL_WALK_CONCURRENCY = 32;

const LOCAL_JOBS = 4;

/**
 * Remote sizing jobs per session — deliberately one. A session already holds
 * the browse channel plus up to MAX_CONCURRENCY + 1 transfer channels, which
 * at the top of the range is 9 of OpenSSH's default MaxSessions of 10. One
 * more is all that fits for the sizing walk.
 */
const REMOTE_JOBS_PER_SESSION = 1;

function cacheKey(target: SizeTarget, path: string): string {
  return target.kind === "local" ? `local\0${path}` : `${target.sessionId}\0${path}`;
}

class Gate {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private limit: number) {}

  async run<T>(fn: () => Promise<T>, cancelled: () => boolean): Promise<T | null> {
    let waited = false;
    if (this.active >= this.limit) {
      waited = true;
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    if (cancelled()) {
      if (waited) this.next();
      return null;
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.next();
    }
  }

  private next(): void {
    this.queue.shift()?.();
  }
}

async function walkLocal(root: string): Promise<number> {
  let total = 0;
  let level = [root];
  while (level.length > 0) {
    const next: string[] = [];
    // Each directory returns its own subtotal. Accumulating into a shared
    // `total` here would lose updates: `total += await …` reads total before
    // it suspends, so concurrent directories overwrite each other.
    const subtotals = await mapLimit(level, LOCAL_WALK_CONCURRENCY, async (dir): Promise<number> => {
      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return 0;
      }
      let subtotal = 0;
      for (const dirent of dirents) {
        const full = join(dir, dirent.name);
        // Dirent types come from lstat, so a symlink to a directory is not a
        // directory here and is never descended into.
        if (dirent.isDirectory()) {
          next.push(full);
          continue;
        }
        try {
          const { size } = await fs.lstat(full);
          subtotal += size;
        } catch {
          // Vanished between readdir and lstat.
        }
      }
      return subtotal;
    });
    for (const subtotal of subtotals) total += subtotal;
    level = next;
  }
  return total;
}

export class FolderSizes {
  private cache = new Map<string, number>();
  private inflight = new Map<string, Promise<number | null>>();
  private wanted = new Set<string>();
  private localGate = new Gate(LOCAL_JOBS);
  private remoteGates = new Map<string, Gate>();

  constructor(private files: Pick<RemoteFiles, "folderSize">) {}

  private remoteGate(sessionId: string): Gate {
    let gate = this.remoteGates.get(sessionId);
    if (!gate) {
      gate = new Gate(REMOTE_JOBS_PER_SESSION);
      this.remoteGates.set(sessionId, gate);
    }
    return gate;
  }

  /**
   * Total bytes under `path`, from cache when possible. Resolves null when the
   * request was cancelled before it started.
   */
  get(target: SizeTarget, path: string): Promise<number | null> {
    const key = cacheKey(target, path);
    const cached = this.cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const existing = this.inflight.get(key);
    if (existing) {
      this.wanted.add(key);
      return existing;
    }

    this.wanted.add(key);
    const cancelled = (): boolean => !this.wanted.has(key);
    const gate = target.kind === "local" ? this.localGate : this.remoteGate(target.sessionId);
    const job = gate
      .run(() => this.compute(target, path), cancelled)
      .then((total) => {
        if (total !== null) this.cache.set(key, total);
        return total;
      })
      .finally(() => {
        this.inflight.delete(key);
        this.wanted.delete(key);
      });
    this.inflight.set(key, job);
    return job;
  }

  private async compute(target: SizeTarget, path: string): Promise<number> {
    if (target.kind === "local") return walkLocal(path);
    return this.files.folderSize(target.sessionId, path);
  }

  /** Drop a queued request; work already started still finishes and caches. */
  cancel(target: SizeTarget, path: string): void {
    this.wanted.delete(cacheKey(target, path));
  }

  /** Forget cached totals for `path` and everything under it. */
  invalidate(target: SizeTarget, path: string): void {
    const self = cacheKey(target, path);
    const under = self.endsWith("/") ? self : `${self}/`;
    for (const key of this.cache.keys()) {
      if (key === self || key.startsWith(under)) this.cache.delete(key);
    }
  }

  /** Forget everything for a session, on disconnect or a dropped connection. */
  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    this.remoteGates.delete(sessionId);
  }
}
