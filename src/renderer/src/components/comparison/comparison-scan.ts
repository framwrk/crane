import type { ComparisonExecuteResult, ComparisonRequest, ComparisonSummary } from "@shared/comparison/comparison.types";
import { type ReviewModel, appendRows, emptyReview, toggleRow } from "@/lib/comparison-review.utils";
import { useCallback, useEffect, useRef, useState } from "react";

/** Rows per page request; the service's maximum. */
export const COMPARISON_PAGE_SIZE = 1000;

/**
 * - `starting`: waiting for the service to accept the request.
 * - `scanning`: rows arrive as the scan finds them.
 * - `complete`: the scan finished and every row has been fetched.
 * - `refused`: the service would not compare these folders.
 */
export type ScanPhase = "starting" | "scanning" | "complete" | "canceled" | "disconnected" | "failed" | "refused";

export interface ScanView {
  phase: ScanPhase;
  summary: ComparisonSummary | null;
  /** Set when phase is `refused`. */
  refusal: string | null;
  model: ReviewModel;
}

export function initialScan(): ScanView {
  return { phase: "starting", summary: null, refusal: null, model: emptyReview() };
}

/** Phase for a summary, once `fetched` rows of it are in the review. */
export function scanPhase(summary: ComparisonSummary, fetched: number): ScanPhase {
  if (summary.status === "complete") return fetched >= summary.total ? "complete" : "scanning";
  return summary.status;
}

/** Copying needs a complete scan with every row on screen; nothing partial is executable. */
export function executeEnabled(scan: ScanView): boolean {
  return scan.phase === "complete" && scan.summary?.executable === true;
}

const NUMBER = new Intl.NumberFormat();

function examined(n: number): string {
  return n === 1 ? "1 entry examined" : `${NUMBER.format(n)} entries examined`;
}

/** The status line. While scanning it is a count, never a percentage: the total is unknown. */
export function scanStatusText(scan: ScanView): string {
  const summary = scan.summary;
  switch (scan.phase) {
    case "starting":
      return "Starting comparison…";
    case "scanning":
      return `Scanning… ${examined(summary?.examined ?? 0)}`;
    case "complete":
      return `Comparison complete: ${examined(summary?.examined ?? 0)}.`;
    case "canceled":
      return `Canceled after ${examined(summary?.examined ?? 0)}. Nothing can be copied from an incomplete comparison.`;
    case "disconnected":
      return `${summary?.error ?? "A connection closed during the comparison."} Nothing can be copied from an incomplete comparison.`;
    case "failed":
      return `${summary?.error ?? "The comparison failed."} Nothing can be copied from an incomplete comparison.`;
    case "refused":
      return scan.refusal ?? "These folders cannot be compared.";
  }
}

function newer(a: ComparisonSummary | null, b: ComparisonSummary): ComparisonSummary {
  if (!a) return b;
  if (a.status !== "scanning") return a;
  if (b.status !== "scanning") return b;
  return b.examined >= a.examined ? b : a;
}

/**
 * Run one comparison: start it, follow its progress, page its rows into the
 * review, and release it when the dialog closes or the direction changes.
 */
export function useComparisonScan(request: ComparisonRequest): {
  scan: ScanView;
  toggle: (id: number) => void;
  cancel: () => void;
  execute: (rowIds: number[]) => Promise<ComparisonExecuteResult>;
  release: () => void;
} {
  const [scan, setScan] = useState<ScanView>(initialScan);
  const idRef = useRef<string | null>(null);

  useEffect(() => {
    const api = window.crane.comparison;
    let disposed = false;
    let id: string | null = null;
    let latest: ComparisonSummary | null = null;
    /** Highest row count either a summary or a page has reported. */
    let known = 0;
    let fetched = 0;
    let pumping = false;
    // Progress for a comparison can arrive before start() resolves with its id.
    const early = new Map<string, ComparisonSummary>();

    const publish = (): void => {
      const summary = latest;
      if (!summary) return;
      setScan((prev) => ({ ...prev, summary, phase: scanPhase(summary, fetched) }));
    };

    const pump = async (): Promise<void> => {
      if (pumping || disposed || id === null) return;
      pumping = true;
      try {
        while (!disposed && fetched < known) {
          const page = await api.page(id, fetched, COMPARISON_PAGE_SIZE);
          if (disposed) return;
          known = Math.max(known, page.total);
          if (page.entries.length === 0) break;
          fetched += page.entries.length;
          const entries = page.entries;
          setScan((prev) => ({ ...prev, model: appendRows(prev.model, entries) }));
          publish();
        }
      } catch {
        // A released or failed comparison stops paging; its summary says why.
      } finally {
        pumping = false;
      }
      if (!disposed && fetched < known) void pump();
      else publish();
    };

    const onSummary = (summary: ComparisonSummary): void => {
      latest = newer(latest, summary);
      known = Math.max(known, latest.total);
      publish();
      void pump();
    };

    const unsubscribe = api.onProgress((summary) => {
      if (disposed) return;
      if (id === null) early.set(summary.comparisonId, newer(early.get(summary.comparisonId) ?? null, summary));
      else if (summary.comparisonId === id) onSummary(summary);
    });

    api.start(request).then(
      (result) => {
        if (!result.ok) {
          if (!disposed) setScan((prev) => ({ ...prev, phase: "refused", refusal: result.message }));
          return;
        }
        if (disposed) {
          void api.release(result.summary.comparisonId);
          return;
        }
        id = result.summary.comparisonId;
        idRef.current = id;
        const buffered = early.get(id);
        early.clear();
        onSummary(buffered ? newer(result.summary, buffered) : result.summary);
      },
      (err: unknown) => {
        if (disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        setScan((prev) => ({ ...prev, phase: "refused", refusal: message }));
      },
    );

    return () => {
      disposed = true;
      unsubscribe();
      idRef.current = null;
      if (id !== null) void api.release(id).catch(() => undefined);
    };
  }, [request]);

  const toggle = useCallback((rowId: number) => {
    setScan((prev) => ({ ...prev, model: toggleRow(prev.model, rowId) }));
  }, []);

  const cancel = useCallback(() => {
    const id = idRef.current;
    if (id !== null) void window.crane.comparison.cancel(id).catch(() => undefined);
  }, []);

  /** Copy the selected rows. The comparison is used up either way, so the id is dropped first. */
  const execute = useCallback(
    async (rowIds: number[]): Promise<ComparisonExecuteResult> => {
      const id = idRef.current;
      idRef.current = null;
      if (id === null) {
        return { ok: false, message: "This comparison has already been used or no longer exists. Compare the folders again." };
      }
      try {
        return await window.crane.comparison.execute({ comparisonId: id, direction: request, rowIds });
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    [request],
  );

  /** Give up a comparison that no longer matches the panes. */
  const release = useCallback(() => {
    const id = idRef.current;
    idRef.current = null;
    if (id !== null) void window.crane.comparison.release(id).catch(() => undefined);
  }, []);

  return { scan, toggle, cancel, execute, release };
}
