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

  test("leads the limit by about a tenth of a second of reads", () => {
    // ceil(2 MB/s × 0.1 s ÷ 100 KB) = 2 reads.
    expect(pipelinedReadWindow(2_000_000)).toBe(2);
    // ceil(0.1 MB/s × 0.1 s ÷ 16 KB) = 1 read.
    expect(pipelinedReadWindow(100_000)).toBe(1);
    // ceil(10 MB/s × 0.1 s ÷ 128 KB) = 8.
    expect(pipelinedReadWindow(10_000_000)).toBe(8);
  });

  test("shares the read-ahead across concurrent paced streams", () => {
    // Four downloads at 2 MB/s: one 100 KB read each, about 400 KB total
    // instead of 2 MB.
    expect(pipelinedReadWindow(2_000_000, 4)).toBe(1);
    expect(pipelinedReadWindow(2_000_000, 7)).toBe(1);
    expect(pipelinedReadWindow(10_000_000, 7)).toBe(2);
    expect(pipelinedReadWindow(2_000_000, 100)).toBe(1);
  });

  test("stays bounded at both ends", () => {
    expect(pipelinedReadWindow(1_000_000_000)).toBe(32);
    expect(pipelinedReadWindow(1, 1)).toBe(1);
  });
});
