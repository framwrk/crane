import {
  DEFAULT_CONCURRENCY,
  DEFAULT_PREFERENCES,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
} from "../src/shared/prefs/prefs.constants";
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { join } from "node:path";
import { readFileSync } from "node:fs";

describe("concurrency defaults (Q30)", () => {
  test("DEFAULT_CONCURRENCY agrees with DEFAULT_PREFERENCES.defaultConcurrency", () => {
    expect(DEFAULT_CONCURRENCY).toBe(4);
    expect(DEFAULT_PREFERENCES.defaultConcurrency).toBe(DEFAULT_CONCURRENCY);
  });

  test("a ConnectProfile without concurrency uses the same pool size as the default preference", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    let opened = 0;
    const session = {
      id: "default-concurrency",
      generation: 1,
      status: "connected",
      closing: false,
      profile: {
        protocol: "sftp" as const,
        host: "example.test",
        port: 22,
        username: "alice",
        auth: { method: "agent" as const },
      },
      client: {
        sftp(callback: (err: Error | null, channel: unknown) => void) {
          opened++;
          const channel = Object.assign(new EventEmitter(), { end: () => {} });
          callback(null, channel);
        },
      },
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(session.id, session);

    expect(manager.transferConcurrency(session.id)).toBe(DEFAULT_PREFERENCES.defaultConcurrency);

    // Pool holds `concurrency` transfer streams + 1 reserved metadata channel.
    const expectedPoolSize = DEFAULT_PREFERENCES.defaultConcurrency + 1;
    const leases = await Promise.all(
      Array.from({ length: expectedPoolSize }, () => manager.acquireTransferChannel(session.id)),
    );
    const extra = manager.acquireTransferChannel(session.id);
    await Bun.sleep(5);
    expect(opened).toBe(expectedPoolSize);
    for (const lease of leases) lease.release();
    (await extra).release();
  });

  test("ConnectProfile concurrency comment matches MIN_CONCURRENCY–MAX_CONCURRENCY (1–7)", () => {
    const sftpTypesPath = join(import.meta.dir, "..", "src", "shared", "sftp", "sftp.types.ts");
    const src = readFileSync(sftpTypesPath, "utf8");
    const range = `${MIN_CONCURRENCY}–${MAX_CONCURRENCY}`;
    expect(src).toContain(`(${range})`);
    expect(src).not.toContain("(1–8)");
  });
});
