import { expect, test } from "bun:test";
import { runCleanup } from "../src/main/services/cleanup";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("cleanup caps a hung edit recovery but still disconnects", async () => {
  const calls: string[] = [];
  let releaseEdits!: () => void;
  const edits = new Promise<void>((resolve) => {
    releaseEdits = resolve;
  });
  const startedAt = Date.now();

  const result = await runCleanup(
    {
      shutdownTransfers: async () => ({ timedOut: false, remaining: 0 }),
      closeTerminals: () => calls.push("terminals"),
      pendingEdits: () => 3,
      closeEdits: () => edits,
      disconnectAll: () => calls.push("disconnect"),
      log: (...parts) => calls.push(parts.join(" ")),
    },
    40,
  );

  expect(Date.now() - startedAt).toBeLessThan(500);
  expect(result.editsTimedOut).toBe(true);
  expect(calls).toContain("terminals");
  expect(calls).toContain("disconnect");
  expect(calls.some((line) => line.includes("3 edited file(s)"))).toBe(true);
  releaseEdits();
});

test("cleanup starts edit recovery while transfers are still cancelling", async () => {
  const calls: string[] = [];
  const startedAt = Date.now();
  let closeEditsAt = 0;
  let transfersDoneAt = 0;

  await runCleanup(
    {
      shutdownTransfers: async () => {
        await delay(40);
        transfersDoneAt = Date.now();
        return { timedOut: false, remaining: 0 };
      },
      closeTerminals: () => calls.push("terminals"),
      pendingEdits: () => {
        calls.push("pending");
        return 1;
      },
      closeEdits: async () => {
        closeEditsAt = Date.now();
        calls.push("edits");
      },
      disconnectAll: () => calls.push("disconnect"),
      log: (...parts) => calls.push(parts.join(" ")),
    },
    500,
  );

  expect(closeEditsAt).toBeGreaterThan(0);
  expect(closeEditsAt - startedAt).toBeLessThan(transfersDoneAt - startedAt);
  expect(calls.indexOf("edits")).toBeLessThan(calls.indexOf("terminals"));
});

test("cleanup spends the remaining budget on edits and logs transfer cleanup", async () => {
  const calls: string[] = [];
  const result = await runCleanup(
    {
      shutdownTransfers: async () => {
        await delay(20);
        return { timedOut: true, remaining: 2 };
      },
      closeTerminals: () => calls.push("terminals"),
      pendingEdits: () => 1,
      closeEdits: async () => {
        calls.push("edits");
      },
      disconnectAll: () => calls.push("disconnect"),
      log: (...parts) => calls.push(parts.join(" ")),
    },
    100,
  );

  expect(result).toEqual({ timedOut: true, remaining: 2, editsTimedOut: false });
  expect(calls).toContain("edits");
  expect(calls).toContain("disconnect");
  expect(calls.some((line) => line.includes("2 transfer(s)"))).toBe(true);
});
