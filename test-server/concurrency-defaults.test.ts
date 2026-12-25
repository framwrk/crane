import {
  DEFAULT_CONCURRENCY,
  DEFAULT_PREFERENCES,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
} from "../src/shared/prefs/prefs.constants";
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { SFTPWrapper } from "ssh2";
import { connectFakeSftp } from "./stand-ins/ssh-client";
import { join } from "node:path";
import { readFileSync } from "node:fs";

describe("concurrency defaults (Q30)", () => {
  test("DEFAULT_CONCURRENCY agrees with DEFAULT_PREFERENCES.defaultConcurrency", () => {
    expect(DEFAULT_CONCURRENCY).toBe(4);
    expect(DEFAULT_PREFERENCES.defaultConcurrency).toBe(DEFAULT_CONCURRENCY);
  });

  test("a ConnectProfile without concurrency uses the same pool size as the default preference", async () => {
    const { manager, sessionId, opened } = await connectFakeSftp({
      openChannel: () => Object.assign(new EventEmitter(), { end: () => {} }) as unknown as SFTPWrapper,
    });

    expect(manager.transferConcurrency(sessionId)).toBe(DEFAULT_PREFERENCES.defaultConcurrency);

    // Pool holds `concurrency` transfer streams + 1 reserved metadata channel.
    const expectedPoolSize = DEFAULT_PREFERENCES.defaultConcurrency + 1;
    const leases = await Promise.all(Array.from({ length: expectedPoolSize }, () => manager.acquireTransferChannel(sessionId)));
    const extra = manager.acquireTransferChannel(sessionId);
    await Bun.sleep(5);
    expect(opened).toHaveLength(expectedPoolSize);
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
