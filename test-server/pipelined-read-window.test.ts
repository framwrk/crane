import { describe, expect, test } from "bun:test";
import { pipelinedReadWindow } from "../src/main/services/sftp/pipelined-streams";

describe("SFTP pipelined read window", () => {
  test("keeps the full window while no limit is set", () => {
    expect(pipelinedReadWindow(null)).toBe(32);
  });

  test("leads the limit by about a quarter second of reads", () => {
    // ceil(2 MB/s × 0.25 s ÷ 128 KiB) = 4 reads (512 KiB in flight).
    expect(pipelinedReadWindow(2_000_000)).toBe(4);
    // ceil(10 MB/s × 0.25 s ÷ 128 KiB) = 20.
    expect(pipelinedReadWindow(10_000_000)).toBe(20);
  });

  test("stays bounded at both ends while a limit is on", () => {
    expect(pipelinedReadWindow(100_000)).toBe(2);
    expect(pipelinedReadWindow(1_000_000_000)).toBe(32);
  });
});
