import type {
  InterruptedTransfer,
  RecoveryCleanupResult,
  RecoveryReviewResult,
  RecoveryReviewSummary,
  RecoverySecrets,
} from "../src/shared/transfer/transfer-recovery.types";
import { InterruptedTransfersView, RecoverySummary } from "../src/renderer/src/components/transfer/InterruptedTransfers";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  closeRecoveryDialog,
  discardInterrupted,
  getTransferRecoveryState,
  loadInterruptedTransfers,
  resetTransferRecoveryForTests,
  resumeReviewed,
  reviewInterrupted,
  setRecoveryDecision,
  submitRecoverySecret,
} from "../src/renderer/src/store/transfer-recovery.store";
import { isModalOpen } from "../src/renderer/src/store/modal.store";
import { platform } from "../src/shared/platform/platform.utils";
import { renderToStaticMarkup } from "react-dom/server";

const JOB: InterruptedTransfer = {
  status: "reviewable",
  id: "job-1",
  state: "suspended",
  from: { kind: "local" },
  to: {
    kind: "favorite",
    favoriteId: "fav-1",
    protocol: "sftp",
    host: "files.example.test",
    port: 22,
    username: "crane",
    security: { kind: "sshHostKey" },
  },
  sourceBase: "/Users/me/Projects",
  destDir: "/srv/backup",
  names: ["site"],
  options: { verification: "metadata" },
  progress: { totalFiles: 10, completedFiles: 4, totalBytes: 10_000, completedBytes: 4_000 },
  createdAt: 1,
  updatedAt: 2,
};

const SUMMARY: RecoveryReviewSummary = {
  jobId: "job-1",
  from: JOB.from,
  to: JOB.to,
  sourceBase: "/Users/me/Projects",
  destDir: "/srv/backup",
  names: ["site"],
  files: [
    { relPath: "site/a.txt", status: "retain", allowed: [], size: 4_000 },
    { relPath: "site/b.txt", status: "copy", allowed: [], size: 2_000 },
    { relPath: "site/c.txt", status: "decide", reason: "destinationExists", allowed: ["recopy", "skip"], size: 3_000 },
  ],
  totals: { retainFiles: 1, retainBytes: 4_000, copyFiles: 1, copyBytes: 2_000, decideFiles: 1 },
  staleStagingFiles: 0,
};

interface Calls {
  list: number;
  review: RecoverySecrets[];
  cancelReview: string[];
  resume: Record<string, string>[];
  discard: number;
  other: string[];
}

let calls: Calls;
let reviewAnswers: RecoveryReviewResult[];
let discardAnswer: RecoveryCleanupResult;
const originalWindow = globalThis.window;

beforeEach(() => {
  calls = { list: 0, review: [], cancelReview: [], resume: [], discard: 0, other: [] };
  reviewAnswers = [];
  discardAnswer = { status: "removed" };
  // Any API the recovery store reaches besides these would be a startup side effect.
  const crane = new Proxy(
    {
      transferRecovery: {
        list: async () => {
          calls.list++;
          return [JOB];
        },
        review: async (_id: string, secrets: RecoverySecrets) => {
          calls.review.push({ ...secrets });
          return reviewAnswers.shift()!;
        },
        cancelReview: async (id: string) => {
          calls.cancelReview.push(id);
        },
        resume: async (_id: string, decisions: Record<string, string>) => {
          calls.resume.push(decisions);
          return { ok: true, queueJobId: "queue-1" };
        },
        discard: async () => {
          calls.discard++;
          return discardAnswer;
        },
        retryCleanup: async () => discardAnswer,
        forget: async () => {},
      },
    },
    {
      get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        calls.other.push(String(key));
        return undefined;
      },
    },
  );
  globalThis.window = { crane } as unknown as Window & typeof globalThis;
  resetTransferRecoveryForTests();
});

afterEach(() => {
  resetTransferRecoveryForTests();
  globalThis.window = originalWindow;
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("launching lists interrupted transfers without connecting or writing", async () => {
  await loadInterruptedTransfers();
  expect(calls.list).toBe(1);
  expect(calls.review).toEqual([]);
  expect(calls.discard).toBe(0);
  expect(calls.other).toEqual([]);
  expect(getTransferRecoveryState().interrupted).toEqual([JOB]);
  expect(isModalOpen()).toBe(false);
});

test("the section shows endpoints, paths and unverified recorded progress with Review and Discard", () => {
  const markup = renderToStaticMarkup(
    <InterruptedTransfersView
      interrupted={[JOB]}
      favorites={[]}
    />,
  );
  expect(markup).toContain("Interrupted transfers");
  expect(markup).toContain(platform.computerLabel);
  expect(markup).toContain("SFTP crane@files.example.test:22");
  expect(markup).toContain("/Users/me/Projects/site");
  expect(markup).toContain("/srv/backup");
  expect(markup).toContain("4 of 10 files");
  expect(markup).toContain("unverified");
  expect(markup).toContain("Review");
  expect(markup).toContain("Discard");
});

test("a cleanup-pending job offers Retry and Forget instead of Review", () => {
  const pending = { ...JOB, state: "cleanupPending" } as InterruptedTransfer;
  const markup = renderToStaticMarkup(
    <InterruptedTransfersView
      interrupted={[pending]}
      favorites={[]}
    />,
  );
  expect(markup).toContain("Cleanup pending");
  expect(markup).toContain("Retry");
  expect(markup).toContain("Forget");
  expect(markup).not.toContain(">Review<");
});

test("a blocked job explains why and can only be discarded", () => {
  const blocked = {
    ...JOB,
    status: "blocked",
    blocks: [{ side: "destination", code: "favoriteMissing" }],
  } as InterruptedTransfer;
  const markup = renderToStaticMarkup(
    <InterruptedTransfersView
      interrupted={[blocked]}
      favorites={[]}
    />,
  );
  expect(markup).toContain("The destination favorite was removed.");
  expect(markup).toContain("Discard");
  expect(markup).not.toContain(">Review<");
});

test("review asks for a missing password once, keeps it out of state, and guards the keyboard", async () => {
  await loadInterruptedTransfers();
  reviewAnswers = [
    {
      ok: false,
      problem: {
        code: "needsSecret",
        side: "destination",
        kind: "password",
        host: "files.example.test",
        username: "crane",
        rejected: false,
      },
    },
    { ok: true, review: SUMMARY },
  ];
  reviewInterrupted("job-1");
  expect(isModalOpen()).toBe(true);
  expect(getTransferRecoveryState().dialog?.phase.kind).toBe("checking");
  await settle();
  expect(getTransferRecoveryState().dialog?.phase.kind).toBe("secret");

  submitRecoverySecret("hunter2");
  await settle();
  expect(calls.review).toEqual([{}, { destination: "hunter2" }]);
  expect(getTransferRecoveryState().dialog?.phase.kind).toBe("ready");
  expect(JSON.stringify(getTransferRecoveryState())).not.toContain("hunter2");

  // Resume waits for every conflict to be decided.
  await resumeReviewed();
  expect(calls.resume).toEqual([]);
  setRecoveryDecision("site/c.txt", "skip");
  await resumeReviewed();
  expect(calls.resume).toEqual([{ "site/c.txt": "skip" }]);
  expect(getTransferRecoveryState().dialog).toBeNull();
  expect(getTransferRecoveryState().interrupted).toEqual([]);
  expect(isModalOpen()).toBe(false);
});

test("closing a review cancels it and disconnects", async () => {
  reviewAnswers = [
    {
      ok: false,
      problem: {
        code: "connectFailed",
        side: "destination",
        reason: "offline",
        message: "Crane couldn't reach crane@files.example.test.",
      },
    },
  ];
  reviewInterrupted("job-1");
  await settle();
  const dialog = getTransferRecoveryState().dialog;
  expect(dialog?.phase).toEqual({
    kind: "failed",
    problem: {
      code: "connectFailed",
      side: "destination",
      reason: "offline",
      message: "Crane couldn't reach crane@files.example.test.",
    },
  });
  closeRecoveryDialog();
  expect(calls.cancelReview).toEqual(["job-1"]);
  expect(isModalOpen()).toBe(false);
});

test("a discard that times out keeps the job as cleanup pending with its reason", async () => {
  await loadInterruptedTransfers();
  discardAnswer = { status: "cleanupPending", problem: { code: "timedOut", message: "Removing partial files took too long." } };
  await discardInterrupted("job-1");
  const state = getTransferRecoveryState();
  expect(state.interrupted[0]).toMatchObject({ id: "job-1", state: "cleanupPending" });
  expect(state.notes["job-1"]).toBe("Removing partial files took too long.");
  expect(state.dialog).toBeNull();
});

test("the summary shows kept files, files copied again, conflicts and bytes left", () => {
  const markup = renderToStaticMarkup(
    <RecoverySummary
      summary={SUMMARY}
      decisions={{ "site/c.txt": "recopy" }}
      disabled={false}
    />,
  );
  expect(markup).toContain("Files kept");
  expect(markup).toContain("Files copied again");
  expect(markup).toContain("Conflicts to decide");
  expect(markup).toContain("site/c.txt");
  expect(markup).toContain("A file already exists at the destination.");
  // 2,000 copied again plus 3,000 for the conflict chosen to be copied.
  expect(markup).toMatch(/data-recovery-total="bytes-left">5(\.0)?\s?KB/);
});
