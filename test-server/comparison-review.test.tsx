import type {
  ComparisonClassification,
  ComparisonEntry,
  ComparisonObservation,
  ComparisonSummary,
} from "../src/shared/comparison/comparison.types";
import { ComparisonConfirm, ComparisonDialogBody } from "../src/renderer/src/components/comparison/ComparisonDialog";
import type { ComparisonDialogRequest, PaneBackend, PaneState } from "../src/renderer/src/store/pane.store";
import {
  type ReviewFilter,
  type ReviewModel,
  appendRows,
  compareFoldersMenuItem,
  comparisonPanesMatch,
  comparisonRequestForPane,
  comparisonStartRequest,
  confirmationLines,
  emptyReview,
  isSelectable,
  rowAction,
  selectionCounts,
  toggleRow,
  visibleRows,
} from "../src/renderer/src/lib/comparison-review.utils";
import {
  type ScanView,
  executeEnabled,
  scanPhase,
  scanStatusText,
} from "../src/renderer/src/components/comparison/comparison-scan";
import { describe, expect, test } from "bun:test";
import { planComparisonCopy } from "../src/shared/comparison/comparison-plan";
import { platform } from "../src/shared/platform/platform.utils";
import { renderToStaticMarkup } from "react-dom/server";

const { isModalOpen } = await import("../src/renderer/src/store/modal.store");
const { getState, setBackend, setComparisonDialog, setGoToOpen } = await import("../src/renderer/src/store/pane.store");
const { requestComparePane, closeComparisonDialog } = await import("../src/renderer/src/store/comparison.store");

// ── Fixtures ─────────────────────────────────────────────────────────────

const file = (size = 10, mtimeMs: number | null = 1_700_000_000_000): ComparisonObservation => ({
  kind: "file",
  size,
  mtimeMs,
  timePrecisionMs: 1,
});
const dir = (): ComparisonObservation => ({ kind: "dir", size: 0, mtimeMs: 1_700_000_000_000, timePrecisionMs: 1 });
const link = (): ComparisonObservation => ({ kind: "symlink", size: 0, mtimeMs: 1_700_000_000_000, timePrecisionMs: 1 });

function rows(
  specs: [string, ComparisonClassification, ComparisonObservation | null, ComparisonObservation | null][],
): ComparisonEntry[] {
  return specs.map(([relPath, classification, source, destination], id): ComparisonEntry => ({
    id,
    relPath,
    classification,
    source,
    destination,
    ...(classification === "unknown" ? { reason: "permission-denied" as const } : {}),
  }));
}

/** One row of every kind the review distinguishes, parents before children. */
const MIXED = rows([
  ["new.txt", "source-only", file(), null],
  ["newdir", "source-only", dir(), null],
  ["newdir/a.txt", "source-only", file(), null],
  ["newdir/sub", "source-only", dir(), null],
  ["newdir/sub/b.txt", "source-only", file(), null],
  ["changed.txt", "changed", file(20), file(10)],
  ["same.txt", "same-metadata", file(), file()],
  ["both", "matched-directory", dir(), dir()],
  ["old.txt", "destination-only", null, file()],
  ["clash", "type-conflict", file(), dir()],
  ["link", "symlink", link(), null],
  ["locked", "unknown", null, null],
]);

const id = (relPath: string): number => MIXED.find((r) => r.relPath === relPath)!.id;
const names = (model: ReviewModel): string[] => [...model.selected].map((i) => model.rows[i].relPath).sort();

// ── Default selection and blocked rows (workflow step 4) ─────────────────

describe("review defaults", () => {
  test("source-only files and folders start selected; changed files need an explicit choice", () => {
    const model = appendRows(emptyReview(), MIXED);
    expect(names(model)).toEqual(["new.txt", "newdir", "newdir/a.txt", "newdir/sub", "newdir/sub/b.txt"].sort());
    expect(model.selected.has(id("changed.txt"))).toBe(false);
    expect(isSelectable(MIXED[id("changed.txt")])).toBe(true);
  });

  test("type conflicts, symlinks and scan errors are blocked and cannot be selected", () => {
    let model = appendRows(emptyReview(), MIXED);
    for (const path of ["clash", "link", "locked"]) {
      expect(rowAction(MIXED[id(path)])).toBe("blocked");
      model = toggleRow(model, id(path));
      expect(model.selected.has(id(path))).toBe(false);
    }
  });

  test("destination-only, same and matched-folder rows have nothing to copy", () => {
    let model = appendRows(emptyReview(), MIXED);
    for (const path of ["old.txt", "same.txt", "both"]) {
      expect(rowAction(MIXED[id(path)])).toBe("none");
      model = toggleRow(model, id(path));
      expect(model.selected.has(id(path))).toBe(false);
    }
  });

  test("a changed file can be selected for replacement and counted as such", () => {
    const model = toggleRow(appendRows(emptyReview(), MIXED), id("changed.txt"));
    expect(model.selected.has(id("changed.txt"))).toBe(true);
    expect(selectionCounts(model, new Set()).replace).toBe(1);
  });

  test("a source-only folder carries its contents, and selecting a child brings its folders back", () => {
    let model = appendRows(emptyReview(), MIXED);
    model = toggleRow(model, id("newdir"));
    expect(names(model)).toEqual(["new.txt"]);
    model = toggleRow(model, id("newdir/sub/b.txt"));
    expect(names(model)).toEqual(["new.txt", "newdir", "newdir/sub", "newdir/sub/b.txt"]);
  });

  test("rows that arrive under a folder the user turned off mid-scan stay off", () => {
    let model = appendRows(emptyReview(), MIXED.slice(0, 3));
    model = toggleRow(model, id("newdir"));
    model = appendRows(model, MIXED.slice(3));
    expect(model.selected.has(id("newdir/sub"))).toBe(false);
    expect(model.selected.has(id("newdir/sub/b.txt"))).toBe(false);
    expect(model.selected.has(id("new.txt"))).toBe(true);
  });

  test("pages that overlap or repeat rows do not duplicate them", () => {
    const model = appendRows(appendRows(emptyReview(), MIXED.slice(0, 4)), MIXED.slice(2));
    expect(model.rows.map((r) => r.id)).toEqual(MIXED.map((r) => r.id));
  });
});

// ── Filters and sorting never change the selection ──────────────────────

describe("filters and sorting", () => {
  const ALL: ReviewFilter[] = ["copy", "replace", "blocked", "destination-only", "same"];

  test("hiding rows keeps them selected and reports how many selected rows are hidden", () => {
    const model = toggleRow(appendRows(emptyReview(), MIXED), id("changed.txt"));
    const before = names(model);
    const hidden = new Set<ReviewFilter>(["copy"]);
    const shown = visibleRows(model.rows, hidden, { key: "path", dir: "asc" });
    expect(shown.some((r) => r.classification === "source-only")).toBe(false);
    expect(names(model)).toEqual(before);
    expect(selectionCounts(model, hidden)).toEqual({ selected: 6, selectedHidden: 5, copy: 5, replace: 1 });
    expect(visibleRows(model.rows, new Set(ALL), { key: "path", dir: "asc" })).toEqual([]);
  });

  test("every sort order shows every row once and leaves selection keyed by id", () => {
    const model = appendRows(emptyReview(), MIXED);
    for (const key of ["path", "classification", "sourceSize", "sourceTime", "destinationSize", "destinationTime"] as const) {
      for (const dir of ["asc", "desc"] as const) {
        const sorted = visibleRows(model.rows, new Set(), { key, dir });
        expect(sorted.map((r) => r.id).sort((a, b) => a - b)).toEqual(MIXED.map((r) => r.id));
      }
    }
    const desc = visibleRows(model.rows, new Set(), { key: "path", dir: "desc" });
    expect(desc[0].relPath).toBe("same.txt");
    // Toggling the first row of a sorted view toggles that row, wherever it sits in discovery order.
    const target = visibleRows(model.rows, new Set(), { key: "sourceSize", dir: "desc" })[0];
    expect(target.relPath).toBe("changed.txt");
    expect(toggleRow(model, target.id).selected.has(id("changed.txt"))).toBe(true);
  });

  test("paths sort naturally", () => {
    const model = appendRows(
      emptyReview(),
      rows([
        ["file10", "source-only", file(), null],
        ["file2", "source-only", file(), null],
        ["File1", "source-only", file(), null],
      ]),
    );
    expect(visibleRows(model.rows, new Set(), { key: "path", dir: "asc" }).map((r) => r.relPath)).toEqual([
      "File1",
      "file2",
      "file10",
    ]);
  });
});

// ── 10,000-entry model ───────────────────────────────────────────────────

test("a 10,000-entry comparison builds, filters and sorts without losing selections", () => {
  const big: ComparisonEntry[] = [];
  for (let i = 0; i < 10_000; i++) {
    const classification: ComparisonClassification = i % 4 === 0 ? "changed" : i % 4 === 1 ? "same-metadata" : "source-only";
    big.push({
      id: i,
      relPath: `dir${Math.floor(i / 500)}/file-${i}.txt`,
      classification,
      source: file(i),
      destination: classification === "source-only" ? null : file(classification === "changed" ? i + 1 : i),
    });
  }
  let model = emptyReview();
  for (let offset = 0; offset < big.length; offset += 1000) model = appendRows(model, big.slice(offset, offset + 1000));
  expect(model.rows.length).toBe(10_000);
  expect(model.selected.size).toBe(5000);
  model = toggleRow(model, 4);
  const hidden = new Set<ReviewFilter>(["same", "replace"]);
  const start = performance.now();
  const shown = visibleRows(model.rows, hidden, { key: "sourceTime", dir: "desc" });
  expect(performance.now() - start).toBeLessThan(500);
  expect(shown.length).toBe(5000);
  expect(selectionCounts(model, hidden)).toEqual({ selected: 5001, selectedHidden: 1, copy: 5000, replace: 1 });
});

// ── Availability and direction ──────────────────────────────────────────

function withPanes(left: Partial<PaneState>, right: Partial<PaneState>): ReturnType<typeof getState> {
  const base = getState();
  return {
    ...base,
    panes: { left: { ...base.panes.left, ...left }, right: { ...base.panes.right, ...right } },
  };
}

const remote = (overrides: Partial<Extract<PaneBackend, { kind: "sftp" }>> = {}): PaneBackend => ({
  kind: "sftp",
  protocol: "sftp",
  sessionId: "s1",
  host: "files.example.test",
  username: "alice",
  identity: { protocol: "sftp", host: "files.example.test", port: 22, username: "alice" },
  status: "connected",
  ...overrides,
});

describe("Compare Folders availability", () => {
  const local: PaneBackend = { kind: "local" };

  test("a local folder and a connected SFTP folder can be compared, invoking pane first", () => {
    const state = withPanes({ backend: local, cwd: "/Users/crane/site" }, { backend: remote(), cwd: "/srv/site" });
    const result = comparisonRequestForPane("right", state);
    if (!("request" in result)) throw new Error(result.reason);
    expect(result.request.initialSource).toBe("right");
    expect(result.request.left).toEqual({
      paneId: "left",
      path: "/Users/crane/site",
      ref: { kind: "local" },
      name: platform.computerLabel,
    });
    expect(result.request.right).toMatchObject({
      path: "/srv/site",
      ref: { kind: "sftp", sessionId: "s1" },
      name: "files.example.test",
      detail: "SFTP alice@files.example.test:22",
    });
    expect(compareFoldersMenuItem("right", state)).toEqual({ id: "compare", label: "Compare Folders…" });
  });

  test("each unavailable case disables the menu item with a reason", () => {
    const cases: [Partial<PaneState>, Partial<PaneState>, string][] = [
      [{ backend: local, cwd: "/a" }, { backend: { kind: "none" }, cwd: "" }, "both panes"],
      [{ backend: local, cwd: "/a" }, { backend: remote({ protocol: "s3" }), cwd: "/b" }, "S3"],
      [{ backend: local, cwd: "/a" }, { backend: remote({ protocol: "smb" }), cwd: "/b" }, "SMB"],
      [{ backend: local, cwd: "/a" }, { backend: remote({ protocol: "webdavs" }), cwd: "/b" }, "WebDAV"],
      [{ backend: local, cwd: "/a" }, { backend: remote({ status: "disconnected" }), cwd: "/b" }, "Reconnect"],
      [{ backend: local, cwd: "" }, { backend: remote(), cwd: "/b" }, "no folder listed"],
      [{ backend: local, cwd: "/a", loading: true }, { backend: remote(), cwd: "/b" }, "still loading"],
      [
        { backend: local, cwd: "/a", error: { path: "/a", message: "EACCES" } },
        { backend: remote(), cwd: "/b" },
        "could not be listed",
      ],
      [{ backend: local, cwd: "/a" }, { backend: local, cwd: "/A" }, "same folder"],
      [{ backend: local, cwd: "/a" }, { backend: local, cwd: "/a/b" }, "inside the other"],
    ];
    for (const [left, right, reason] of cases) {
      const item = compareFoldersMenuItem(
        "left",
        withPanes({ error: null, loading: false, ...left }, { error: null, loading: false, ...right }),
      );
      expect(item.enabled).toBe(false);
      expect(item.sublabel).toContain(reason);
      expect(item.toolTip).toBe(item.sublabel);
    }
  });

  test("FTP, FTPS and SCP panes are in scope", () => {
    for (const protocol of ["ftp", "ftps", "ftps-implicit", "scp"] as const) {
      const state = withPanes(
        { backend: local, cwd: "/a", error: null, loading: false },
        { backend: remote({ protocol }), cwd: "/b", error: null, loading: false },
      );
      expect(compareFoldersMenuItem("left", state).enabled).toBeUndefined();
    }
  });

  test("reversing the direction swaps source and destination", () => {
    const state = withPanes(
      { backend: local, cwd: "/Users/crane/site", error: null, loading: false },
      { backend: remote(), cwd: "/srv/site", error: null, loading: false },
    );
    const result = comparisonRequestForPane("left", state);
    if (!("request" in result)) throw new Error(result.reason);
    expect(comparisonStartRequest(result.request, "left")).toEqual({
      source: { ref: { kind: "local" }, path: "/Users/crane/site" },
      destination: { ref: { kind: "sftp", sessionId: "s1" }, path: "/srv/site" },
    });
    expect(comparisonStartRequest(result.request, "right")).toEqual({
      source: { ref: { kind: "sftp", sessionId: "s1" }, path: "/srv/site" },
      destination: { ref: { kind: "local" }, path: "/Users/crane/site" },
    });
  });
});

describe("modal state", () => {
  test("the open dialog counts as a modal, and Compare Folders does not open behind another modal", () => {
    expect(isModalOpen()).toBe(false);
    setComparisonDialog(REQUEST);
    expect(isModalOpen()).toBe(true);
    closeComparisonDialog();
    expect(isModalOpen()).toBe(false);

    setBackend("right", { kind: "local" });
    setGoToOpen(true);
    requestComparePane("left");
    expect(getState().comparisonDialog).toBeNull();
    setGoToOpen(false);
  });

  test("an unavailable comparison explains itself instead of opening", () => {
    setBackend("right", { kind: "none" });
    requestComparePane("left");
    expect(getState().comparisonDialog).toBeNull();
    expect(getState().toasts.at(-1)?.message).toContain("both panes");
  });
});

// ── Dialog body ─────────────────────────────────────────────────────────

const REQUEST: ComparisonDialogRequest = {
  left: { paneId: "left", path: "/Users/crane/site", ref: { kind: "local" }, name: platform.computerLabel },
  right: {
    paneId: "right",
    path: "/srv/site",
    ref: { kind: "sftp", sessionId: "s1" },
    name: "Web Server",
    detail: "SFTP alice@files.example.test:22",
  },
  initialSource: "left",
};

function summary(overrides: Partial<ComparisonSummary> = {}): ComparisonSummary {
  return {
    comparisonId: "c1",
    status: "scanning",
    executable: false,
    examined: 1234,
    total: MIXED.length,
    counts: {
      "source-only": 0,
      "destination-only": 0,
      "same-metadata": 0,
      changed: 0,
      "matched-directory": 0,
      "type-conflict": 0,
      symlink: 0,
      unknown: 0,
    },
    excludedStaging: { source: 2, destination: 1 },
    includesHidden: true,
    followsSymlinks: false,
    timePrecisionMs: 1,
    ...overrides,
  };
}

function scanView(s: ComparisonSummary, fetched = MIXED.length): ScanView {
  return { phase: scanPhase(s, fetched), summary: s, refusal: null, model: appendRows(emptyReview(), MIXED.slice(0, fetched)) };
}

function render(scan: ScanView, source: "left" | "right" = "left"): string {
  const noop = (): void => {};
  return renderToStaticMarkup(
    <ComparisonDialogBody
      request={REQUEST}
      source={source}
      onSourceChange={noop}
      scan={scan}
      onToggle={noop}
      onCancel={noop}
      onRetry={noop}
      onClose={noop}
      onExecute={async () => ({ ok: false, message: "not in this test" })}
      rowDensity="compact"
    />,
  );
}

/** Visible text only: attribute values such as inline styles may contain "%". */
function text(markup: string): string {
  return markup.replace(/<[^>]*>/g, " ");
}

function isDisabled(button: string): boolean {
  return /\sdisabled=""/.test(button);
}

function executeButton(markup: string): string {
  const match = /<button[^>]*data-testid="comparison-execute"[^>]*>/.exec(markup);
  if (!match) throw new Error("no execute button");
  return match[0];
}

describe("dialog body", () => {
  test("while scanning: a count of examined entries and Cancel, no percentage, execution disabled", () => {
    const markup = render(scanView(summary()));
    expect(markup).toContain("Scanning… 1,234 entries examined");
    expect(markup).toContain(">Cancel<");
    expect(text(markup)).not.toContain("%");
    expect(isDisabled(executeButton(markup))).toBe(true);
  });

  test("shows both paths and connections and the hidden-file and staging notes", () => {
    const markup = render(scanView(summary()));
    expect(markup).toContain("/Users/crane/site");
    expect(markup).toContain("/srv/site");
    expect(markup).toContain(platform.computerLabel);
    expect(markup).toContain("Web Server");
    expect(markup).toContain("SFTP alice@files.example.test:22");
    expect(markup).toContain("Hidden files are included.");
    expect(markup).toContain("3 staging files (.crane-part) excluded.");
  });

  test("reversing the direction swaps the source and destination labels", () => {
    const source = (markup: string): string =>
      /data-testid="comparison-source"[\s\S]*?data-testid="comparison-connection"[^>]*>([^<]*)/.exec(markup)![1];
    const destination = (markup: string): string =>
      /data-testid="comparison-destination"[\s\S]*?data-testid="comparison-connection"[^>]*>([^<]*)/.exec(markup)![1];
    const forward = render(scanView(summary()), "left");
    expect(source(forward)).toBe(platform.computerLabel);
    expect(destination(forward)).toBe("Web Server");
    expect(forward).toContain("Source · Left pane");
    const reversed = render(scanView(summary()), "right");
    expect(source(reversed)).toBe("Web Server");
    expect(destination(reversed)).toBe(platform.computerLabel);
    expect(reversed).toContain("Source · Right pane");
    expect(reversed).toContain("Destination · Left pane");
  });

  test("execution is enabled only for a complete scan whose rows have all been fetched", () => {
    const done = summary({ status: "complete", executable: true });
    expect(executeEnabled(scanView(done, MIXED.length - 1))).toBe(false);
    expect(executeEnabled(scanView(done))).toBe(true);
    expect(isDisabled(executeButton(render(scanView(done))))).toBe(false);
    for (const status of ["canceled", "disconnected", "failed"] as const) {
      const view = scanView(summary({ status, executable: false, error: `The comparison was ${status}.` }));
      expect(executeEnabled(view)).toBe(false);
      const markup = render(view);
      expect(isDisabled(executeButton(markup))).toBe(true);
      expect(markup).toContain("Compare Again");
      expect(scanStatusText(view)).toContain("Nothing can be copied");
    }
  });

  test("coarse modification times are disclosed", () => {
    expect(render(scanView(summary({ timePrecisionMs: 60_000 })))).toContain("only known to the minute");
    expect(render(scanView(summary()))).not.toContain("only known to the");
  });

  test("a refused comparison shows the reason instead of results", () => {
    const markup = render({
      phase: "refused",
      summary: null,
      refusal: "Both folders are the same folder.",
      model: emptyReview(),
    });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Both folders are the same folder.");
    expect(isDisabled(executeButton(markup))).toBe(true);
  });
});

// ── Copy plan and confirmation (workflow step 5) ────────────────────────

describe("copy plan", () => {
  const plan = (...paths: string[]): ReturnType<typeof planComparisonCopy> => planComparisonCopy(MIXED, paths.map(id));

  test("a selected folder is created without its unselected children", () => {
    const result = plan("newdir/sub");
    if (!result.ok) throw new Error(result.message);
    expect(result.plan.dirs).toEqual([
      { relPath: "newdir", create: true },
      { relPath: "newdir/sub", create: true },
    ]);
    expect(result.plan.files).toEqual([]);
    expect(result.plan).toMatchObject({ filesCreated: 0, filesReplaced: 0, foldersCreated: 2, totalBytes: 0 });
  });

  test("files bring the folders they need; replacements keep the recorded destination", () => {
    const result = plan("newdir/sub/b.txt", "changed.txt", "new.txt");
    if (!result.ok) throw new Error(result.message);
    expect(result.plan.dirs.map((d) => d.relPath)).toEqual(["newdir", "newdir/sub"]);
    expect(result.plan.files.map((f) => [f.relPath, f.action])).toEqual([
      ["changed.txt", "replace"],
      ["new.txt", "create"],
      ["newdir/sub/b.txt", "create"],
    ]);
    expect(result.plan.files[0].destination).toEqual(file(10));
    expect(result.plan).toMatchObject({ filesCreated: 2, filesReplaced: 1, totalBytes: 40 });
  });

  test("rows with nothing to copy, unknown ids and blocked parents refuse the whole selection", () => {
    for (const path of ["same.txt", "both", "old.txt", "clash", "link", "locked"]) {
      expect(plan("new.txt", path).ok).toBe(false);
    }
    expect(planComparisonCopy(MIXED, [MIXED.length]).ok).toBe(false);
    expect(planComparisonCopy(MIXED, [-1]).ok).toBe(false);
    const underConflict = rows([
      ["clash", "type-conflict", dir(), file()],
      ["clash/inner.txt", "source-only", file(), null],
    ]);
    expect(planComparisonCopy(underConflict, [1])).toMatchObject({ ok: false });
    const underMatched = rows([
      ["both", "matched-directory", dir(), dir()],
      ["both/inner.txt", "source-only", file(), null],
    ]);
    expect(planComparisonCopy(underMatched, [1])).toMatchObject({
      ok: true,
      plan: { dirs: [{ relPath: "both", create: false }] },
    });
  });

  test("the confirmation counts created and replaced files and total bytes", () => {
    const result = plan("newdir/a.txt", "changed.txt");
    if (!result.ok) throw new Error(result.message);
    expect(confirmationLines(result.plan)).toEqual([
      "1 file created",
      "1 file replaced",
      "1 folder created",
      "30 bytes in total",
    ]);
    const markup = renderToStaticMarkup(
      <ComparisonConfirm
        plan={result.plan}
        destination={REQUEST.right}
        pending={false}
        onBack={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(markup).toContain("Copy to Web Server?");
    expect(markup).toContain("Copy 2 Files");
    expect(markup).toContain("Nothing on the destination is deleted.");
  });

  test("a comparison goes stale when either pane moves or its connection drops", () => {
    const left = { backend: { kind: "local" } as PaneBackend, cwd: "/Users/crane/site" };
    const right = { backend: remote(), cwd: "/srv/site" };
    expect(comparisonPanesMatch(REQUEST, withPanes(left, right))).toBe(true);
    expect(comparisonPanesMatch(REQUEST, withPanes({ ...left, cwd: "/Users/crane" }, right))).toBe(false);
    expect(comparisonPanesMatch(REQUEST, withPanes(left, { ...right, backend: remote({ status: "reconnecting" }) }))).toBe(
      false,
    );
    expect(comparisonPanesMatch(REQUEST, withPanes(left, { ...right, backend: remote({ sessionId: "s2" }) }))).toBe(false);
    expect(comparisonPanesMatch(REQUEST, withPanes(left, { ...right, backend: { kind: "local" } }))).toBe(false);
  });
});
