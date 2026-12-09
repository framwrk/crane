import { describe, expect, test } from "bun:test";
import { pipelinedLeadBytes, pipelinedReadLength, pipelinedReadWindow } from "../src/main/services/sftp/pipelined-streams";

const CHUNK = 128 * 1024;

describe("SFTP paced read sizing", () => {
  test("keeps the full chunk and window while no limit is set", () => {
    expect(pipelinedReadLength(null)).toBe(CHUNK);
    expect(pipelinedReadWindow(null)).toBe(32);
    expect(pipelinedLeadBytes(null)).toBe(Infinity);
  });

  test("shrinks the read size with the rate and the stream share", () => {
    expect(pipelinedReadLength(100_000)).toBe(16 * 1024);
    expect(pipelinedReadLength(2_000_000)).toBe(100_000);
    expect(pipelinedReadLength(2_000_000, 4)).toBe(25_000);
    expect(pipelinedReadLength(10_000_000)).toBe(CHUNK);
  });

  test("shares a tenth of a second of budget across active streams", () => {
    expect(pipelinedLeadBytes(2_000_000)).toBe(200_000);
    expect(pipelinedLeadBytes(2_000_000, 4)).toBe(50_000);
    expect(pipelinedLeadBytes(100_000)).toBe(10_000);
  });

  test("fills the lead with 0.05 s reads", () => {
    expect(pipelinedReadWindow(2_000_000)).toBe(2);
    expect(pipelinedReadWindow(100_000)).toBe(1);
    expect(pipelinedReadWindow(10_000_000)).toBe(8);
  });

  test("keeps the total lead constant as streams join", () => {
    // Four downloads at 2 MB/s: 25 KB reads x 2 reads x 4 streams = 200 KB.
    expect(pipelinedReadWindow(2_000_000, 4)).toBe(2);
    expect(pipelinedReadWindow(2_000_000, 7)).toBe(2);
    expect(pipelinedReadWindow(10_000_000, 7)).toBe(2);
    expect(pipelinedReadWindow(2_000_000, 100)).toBe(1);
  });

  test("stays bounded at both ends", () => {
    expect(pipelinedReadWindow(1_000_000_000)).toBe(32);
    expect(pipelinedReadWindow(1, 1)).toBe(1);
  });
});
