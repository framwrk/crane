import { describe, expect, test } from "bun:test";
import { pipelinedReadLength, pipelinedReadWindow } from "../src/main/services/sftp/pipelined-streams";

const CHUNK = 128 * 1024;

describe("SFTP paced read sizing", () => {
  test("keeps the full chunk and window while no limit is set", () => {
    expect(pipelinedReadLength(null)).toBe(CHUNK);
    expect(pipelinedReadWindow(null)).toBe(32);
  });

  test("shrinks the read size with the rate", () => {
    expect(pipelinedReadLength(100_000)).toBe(16 * 1024);
    expect(pipelinedReadLength(2_000_000)).toBe(100_000);
    expect(pipelinedReadLength(10_000_000)).toBe(CHUNK);
  });

  test("leads the limit by about a quarter second of reads", () => {
    // ceil(2 MB/s × 0.25 s ÷ 100 KB) = 5 reads.
    expect(pipelinedReadWindow(2_000_000)).toBe(5);
    // ceil(0.1 MB/s × 0.25 s ÷ 16 KB) = 2 reads.
    expect(pipelinedReadWindow(100_000)).toBe(2);
    // ceil(10 MB/s × 0.25 s ÷ 128 KB) = 20.
    expect(pipelinedReadWindow(10_000_000)).toBe(20);
  });

  test("shares the read-ahead across concurrent paced streams", () => {
    // Seven downloads at 2 MB/s: each keeps one 100 KB read in flight,
    // about 700 KB total instead of 3.5 MB.
    expect(pipelinedReadWindow(2_000_000, 7)).toBe(1);
    expect(pipelinedReadWindow(10_000_000, 7)).toBe(3);
    expect(pipelinedReadWindow(2_000_000, 100)).toBe(1);
  });

  test("stays bounded at both ends", () => {
    expect(pipelinedReadWindow(1_000_000_000)).toBe(32);
    expect(pipelinedReadWindow(1, 1)).toBe(1);
  });
});
