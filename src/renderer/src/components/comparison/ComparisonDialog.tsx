import { ArrowDown, ArrowRight, ArrowUp, Ban } from "lucide-react";
import { type ComparisonCopyPlan, planComparisonCopy } from "@shared/comparison/comparison-plan";
import {
  type ComparisonDialogRequest,
  type ComparisonDialogSide,
  type PaneId,
  comparisonDialog,
  useAppState,
} from "@/store/pane.store";
import type { ComparisonEntry, ComparisonExecuteResult, ComparisonObservation } from "@shared/comparison/comparison.types";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  REVIEW_FILTERS,
  type ReviewFilter,
  type ReviewModel,
  type ReviewSort,
  type ReviewSortKey,
  classificationLabel,
  comparisonPanesMatch,
  comparisonSides,
  comparisonStartRequest,
  confirmationLines,
  isSelectable,
  rowAction,
  rowFilter,
  selectionCounts,
  visibleRows,
} from "@/lib/comparison-review.utils";
import { type ScanView, executeEnabled, scanStatusText, useComparisonScan } from "./comparison-scan";
import { closeComparisonDialog, rememberComparisonJob } from "@/store/comparison.store";
import { formatBytes, formatModified } from "@/lib/format.utils";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import { ROW_HEIGHTS } from "@shared/prefs/prefs.constants";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import type { RowDensity } from "@shared/prefs/prefs.types";
import { cn } from "@/lib/utils";
import { setPanelExpanded } from "@/store/transfer.store";
import { usePreferences } from "@/store/preferences.store";
import { useVirtualizer } from "@tanstack/react-virtual";

// Fixed-maximum tracks fill first, then the path takes the rest; the minimums
// fit the dialog at the window's 820px minimum width.
const GRID_COLS =
  "grid-cols-[1.5rem_minmax(7rem,1fr)_minmax(3.5rem,4.5rem)_minmax(6.5rem,9.5rem)_minmax(3.5rem,4.5rem)_minmax(6.5rem,9.5rem)_minmax(7rem,9rem)]";
const NUMBER = new Intl.NumberFormat();

function paneLabel(id: PaneId): string {
  return id === "left" ? "Left" : "Right";
}

/** One side of the comparison: role, pane, connection, and the full path. */
function SideCard({ role, side }: { role: "Source" | "Destination"; side: ComparisonDialogSide }): React.JSX.Element {
  return (
    <section
      aria-label={`${role}: ${side.name}`}
      data-testid={`comparison-${role.toLowerCase()}`}
      className="border-border/60 bg-fill/40 min-w-0 rounded-[10px] border-[0.5px] px-3 py-2"
    >
      <p className="text-muted-foreground text-[11px] leading-[14px] font-medium">
        {role} · {paneLabel(side.paneId)} pane
      </p>
      <p
        className="mt-0.5 text-[13px] leading-[18px] font-semibold [overflow-wrap:anywhere]"
        data-testid="comparison-connection"
      >
        {side.name}
        {side.detail && (
          <span className="text-muted-foreground block font-mono text-[11px] leading-[15px] font-normal">{side.detail}</span>
        )}
      </p>
      <p
        data-testid="comparison-path"
        className="mt-1 max-h-[3.2rem] overflow-y-auto font-mono text-[12px] leading-[16px] [overflow-wrap:anywhere] select-text"
      >
        {side.path}
      </p>
    </section>
  );
}

function DirectionControl({ source, onChange }: { source: PaneId; onChange: (source: PaneId) => void }): React.JSX.Element {
  const labelId = useId();
  const options: { value: PaneId; label: string }[] = [
    { value: "left", label: "Left to Right" },
    { value: "right", label: "Right to Left" },
  ];
  return (
    <div className="flex items-center gap-3">
      <span
        id={labelId}
        className="text-muted-foreground text-[12px] font-medium"
      >
        Direction
      </span>
      <RadioGroup
        aria-labelledby={labelId}
        value={source}
        onValueChange={(value) => onChange(value as PaneId)}
        className="bg-fill flex rounded-[8px] p-0.5"
        data-testid="comparison-direction"
      >
        {options.map((option) => (
          <Radio.Root
            key={option.value}
            value={option.value}
            className={cn(
              "text-muted-foreground flex h-6 items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium outline-none",
              "focus-visible:ring-ring/55 focus-visible:ring-2",
              "data-checked:bg-background data-checked:text-foreground data-checked:shadow-sm",
            )}
          >
            {option.label}
          </Radio.Root>
        ))}
      </RadioGroup>
    </div>
  );
}

function sizeText(obs: ComparisonObservation | null): string {
  if (!obs) return "—";
  return obs.kind === "file" ? formatBytes(obs.size) : "--";
}

function timeText(obs: ComparisonObservation | null): string {
  if (!obs) return "—";
  return obs.mtimeMs === null ? "No time" : formatModified(obs.mtimeMs);
}

const HEADERS: { key: ReviewSortKey; label: string; align?: "right" }[] = [
  { key: "path", label: "Path" },
  { key: "sourceSize", label: "Source Size", align: "right" },
  { key: "sourceTime", label: "Source Modified" },
  { key: "destinationSize", label: "Dest. Size", align: "right" },
  { key: "destinationTime", label: "Dest. Modified" },
  { key: "classification", label: "Status" },
];

function HeaderRow({ sort, onSort }: { sort: ReviewSort; onSort: (key: ReviewSortKey) => void }): React.JSX.Element {
  return (
    <div
      role="row"
      aria-rowindex={1}
      className={cn(
        // The gutter matches the rows' scrollbar when scroll bars are always shown.
        "border-border/60 text-muted-foreground grid h-7 shrink-0 [scrollbar-gutter:stable] items-center gap-2 overflow-y-hidden border-b-[0.5px] px-2 text-[11px] font-medium",
        GRID_COLS,
      )}
    >
      {/* The cell stays in the grid flow; only its text is visually hidden. */}
      <span role="columnheader">
        <span className="sr-only">Selected</span>
      </span>
      {HEADERS.map((h) => {
        const active = sort.key === h.key;
        return (
          <span
            key={h.key}
            role="columnheader"
            aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
            className={cn("min-w-0", h.align === "right" && "text-right")}
          >
            <button
              type="button"
              tabIndex={-1}
              onClick={() => onSort(h.key)}
              className={cn(
                "hover:text-foreground inline-flex max-w-full items-center gap-0.5 truncate",
                active && "text-foreground",
              )}
            >
              {h.label}
              {active && (sort.dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
            </button>
          </span>
        );
      })}
    </div>
  );
}

const STATUS_TONE: Record<ReturnType<typeof rowAction>, string> = {
  copy: "text-foreground",
  replace: "text-caution-text",
  blocked: "text-destructive",
  none: "text-muted-foreground",
};

function ReviewGrid({
  rows,
  model,
  sort,
  onSort,
  onToggle,
  rowDensity,
  emptyText,
}: {
  rows: readonly ComparisonEntry[];
  model: ReviewModel;
  sort: ReviewSort;
  onSort: (key: ReviewSortKey) => void;
  onToggle: (id: number) => void;
  rowDensity: RowDensity;
  emptyText: string;
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowHeight = ROW_HEIGHTS[rowDensity];
  const [cursorId, setCursorId] = useState<number | null>(null);
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
  });
  // The cursor follows a row, not a position, so sorting and filtering keep it.
  const cursor = cursorId === null ? -1 : rows.findIndex((r) => r.id === cursorId);

  function moveTo(index: number): void {
    if (rows.length === 0) return;
    const next = Math.max(0, Math.min(rows.length - 1, index));
    setCursorId(rows[next].id);
    virtualizer.scrollToIndex(next, { align: "auto" });
  }

  function onKeyDown(e: React.KeyboardEvent): void {
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? rowHeight) / rowHeight) - 1);
    const from = cursor < 0 ? -1 : cursor;
    switch (e.key) {
      case "ArrowDown":
        moveTo(from + 1);
        break;
      case "ArrowUp":
        moveTo(from < 0 ? 0 : from - 1);
        break;
      case "Home":
        moveTo(0);
        break;
      case "End":
        moveTo(rows.length - 1);
        break;
      case "PageDown":
        moveTo(from + page);
        break;
      case "PageUp":
        moveTo(from - page);
        break;
      case " ":
        if (cursor >= 0) onToggle(rows[cursor].id);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  return (
    <div
      role="grid"
      tabIndex={0}
      aria-label="Comparison results"
      aria-rowcount={rows.length + 1}
      aria-multiselectable
      data-testid="comparison-grid"
      // Like the file list, the grid keeps DOM focus and exposes the cursor row
      // through aria-activedescendant, so rows can mount and unmount freely.
      aria-activedescendant={cursor >= 0 ? `crane-comparison-row-${rows[cursor].id}` : undefined}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === e.currentTarget && cursor < 0 && rows.length > 0) setCursorId(rows[0].id);
      }}
      className="border-border/60 focus-visible:ring-ring/55 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border-[0.5px] outline-none focus-visible:ring-2"
    >
      <HeaderRow
        sort={sort}
        onSort={onSort}
      />
      <div
        ref={scrollRef}
        data-testid="comparison-rows"
        className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto"
      >
        <div
          className="relative w-full"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {rows.length === 0 && (
            <div className="text-muted-foreground absolute inset-x-0 top-6 text-center text-[12px]">{emptyText}</div>
          )}
          {virtualizer.getVirtualItems().map((item) => {
            const entry = rows[item.index];
            const action = rowAction(entry);
            const selectable = isSelectable(entry);
            const checked = model.selected.has(entry.id);
            const depth = entry.relPath.split("/").length - 1;
            return (
              <div
                key={entry.id}
                id={`crane-comparison-row-${entry.id}`}
                role="row"
                aria-rowindex={item.index + 2}
                aria-selected={checked}
                aria-disabled={!selectable || undefined}
                data-action={action}
                data-cursor={item.index === cursor || undefined}
                onMouseDown={() => setCursorId(entry.id)}
                className={cn(
                  "font-file absolute inset-x-0 grid items-center gap-2 px-2 text-[12px]",
                  GRID_COLS,
                  item.index === cursor && "bg-fill-hover",
                  item.index === cursor && "outline-ring/60 outline-1 -outline-offset-1",
                )}
                style={{ height: rowHeight, transform: `translateY(${item.start}px)` }}
              >
                <span
                  role="gridcell"
                  className="flex items-center justify-center"
                >
                  {action === "blocked" ? (
                    <Ban
                      aria-label="Blocked"
                      className="text-destructive size-3.5"
                    />
                  ) : (
                    <Checkbox
                      tabIndex={-1}
                      checked={checked}
                      disabled={!selectable}
                      aria-label={`Copy ${entry.relPath}`}
                      onCheckedChange={() => onToggle(entry.id)}
                    />
                  )}
                </span>
                <span
                  role="gridcell"
                  className="min-w-0 truncate"
                  title={entry.relPath}
                  style={{ paddingLeft: depth * 12 }}
                >
                  {entry.relPath}
                </span>
                <span
                  role="gridcell"
                  className="text-muted-foreground truncate text-right tabular-nums"
                >
                  {sizeText(entry.source)}
                </span>
                <span
                  role="gridcell"
                  className="text-muted-foreground truncate"
                  title={timeText(entry.source)}
                >
                  {timeText(entry.source)}
                </span>
                <span
                  role="gridcell"
                  className="text-muted-foreground truncate text-right tabular-nums"
                >
                  {sizeText(entry.destination)}
                </span>
                <span
                  role="gridcell"
                  className="text-muted-foreground truncate"
                  title={timeText(entry.destination)}
                >
                  {timeText(entry.destination)}
                </span>
                <span
                  role="gridcell"
                  className={cn("truncate", STATUS_TONE[action])}
                  title={entry.message ?? classificationLabel(entry)}
                >
                  {classificationLabel(entry)}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function precisionNote(ms: number): string | null {
  if (ms <= 1000) return null;
  const unit = ms >= 60_000 ? "minute" : `${Math.round(ms / 1000)} seconds`;
  return `Some modification times are only known to the ${unit}, so a change inside that window can look the same.`;
}

/** Review of the selection before anything is queued. */
export function ComparisonConfirm({
  plan,
  destination,
  pending,
  onBack,
  onConfirm,
}: {
  plan: ComparisonCopyPlan;
  destination: ComparisonDialogSide;
  pending: boolean;
  onBack: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  const headingId = useId();
  const files = plan.filesCreated + plan.filesReplaced;
  const fileCount = files === 1 ? "1 File" : `${NUMBER.format(files)} Files`;
  return (
    <section
      aria-labelledby={headingId}
      data-testid="comparison-confirm"
      className="border-border/60 bg-fill/40 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] border-[0.5px] px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <p
          id={headingId}
          className="text-[13px] leading-[18px] font-semibold"
        >
          Copy to {destination.name}?
        </p>
        <ul
          className="mt-0.5 flex flex-wrap gap-x-3 text-[12px] leading-4"
          data-testid="comparison-confirm-summary"
        >
          {confirmationLines(plan).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p className="text-muted-foreground mt-1 text-[11px] leading-[14px]">
          Nothing on the destination is deleted. Each file is checked again before it is written; a file that changed since the
          comparison is left alone for you to review.
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onBack}
          disabled={pending}
        >
          Back
        </Button>
        <Button
          size="sm"
          data-testid="comparison-confirm-copy"
          disabled={pending}
          onClick={onConfirm}
        >
          {files === 0 ? "Create Folders" : `Copy ${fileCount}`}
        </Button>
      </div>
    </section>
  );
}

export interface ComparisonDialogBodyProps {
  request: ComparisonDialogRequest;
  source: PaneId;
  onSourceChange: (source: PaneId) => void;
  scan: ScanView;
  onToggle: (id: number) => void;
  onCancel: () => void;
  onRetry: () => void;
  onClose: () => void;
  rowDensity: RowDensity;
  /** The dialog title and description; omitted where there is no dialog around the body. */
  heading?: React.ReactNode;
  /** Queue the selected rows; the comparison is used up whatever the result. */
  onExecute?: (rowIds: number[]) => Promise<ComparisonExecuteResult>;
  /** Called once the copy is queued. */
  onExecuted?: (result: Extract<ComparisonExecuteResult, { ok: true }>) => void;
  /** Set when a pane no longer shows the compared folder. */
  staleReason?: string | null;
}

/** Everything inside the dialog; rendered statically by the offline tests. */
export function ComparisonDialogBody({
  request,
  source,
  onSourceChange,
  scan,
  onToggle,
  onCancel,
  onRetry,
  onClose,
  rowDensity,
  heading,
  onExecute,
  onExecuted,
  staleReason = null,
}: ComparisonDialogBodyProps): React.JSX.Element {
  const sides = comparisonSides(request, source);
  const [hidden, setHidden] = useState<ReadonlySet<ReviewFilter>>(() => new Set());
  const [sort, setSort] = useState<ReviewSort>({ key: "path", dir: "asc" });
  const rows = useMemo(() => visibleRows(scan.model.rows, hidden, sort), [scan.model.rows, hidden, sort]);
  const counts = selectionCounts(scan.model, hidden);
  const byFilter = useMemo(() => {
    const out: Record<ReviewFilter, number> = { copy: 0, replace: 0, blocked: 0, "destination-only": 0, same: 0 };
    for (const row of scan.model.rows) out[rowFilter(row)]++;
    return out;
  }, [scan.model.rows]);
  const summary = scan.summary;
  const scanning = scan.phase === "starting" || scan.phase === "scanning";
  const staging = summary ? summary.excludedStaging.source + summary.excludedStaging.destination : 0;
  const precision = summary ? precisionNote(summary.timePrecisionMs) : null;
  const [plan, setPlan] = useState<ComparisonCopyPlan | null>(null);
  const [pending, setPending] = useState(false);
  /** Set once the comparison was used by a copy the service refused. */
  const [refused, setRefused] = useState<string | null>(null);
  const blocked = staleReason ?? refused;
  const canExecute = executeEnabled(scan) && counts.selected > 0 && !blocked && !!onExecute;

  function review(): void {
    const result = planComparisonCopy(scan.model.rows, [...scan.model.selected]);
    if (result.ok) setPlan(result.plan);
    else setRefused(result.message);
  }

  async function confirm(): Promise<void> {
    if (!onExecute || pending) return;
    setPending(true);
    const result = await onExecute([...scan.model.selected]);
    setPending(false);
    setPlan(null);
    if (result.ok) onExecuted?.(result);
    else setRefused(result.message);
  }

  return (
    <>
      {heading}

      <DirectionControl
        source={source}
        onChange={onSourceChange}
      />

      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        <SideCard
          role="Source"
          side={sides.source}
        />
        <ArrowRight
          aria-hidden="true"
          className="text-muted-foreground size-4"
        />
        <SideCard
          role="Destination"
          side={sides.destination}
        />
      </div>

      {scan.refusal ? (
        <p
          role="alert"
          className="bg-caution/10 text-caution-text rounded-[8px] px-3 py-2 text-[12px] leading-4"
          data-testid="comparison-refusal"
        >
          {scan.refusal}
        </p>
      ) : (
        <>
          <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
            <span
              data-testid="comparison-status"
              className={cn(scan.phase === "failed" && "text-destructive")}
            >
              {scanStatusText(scan)}
            </span>
            {scanning && (
              <Button
                variant="outline"
                size="xs"
                onClick={onCancel}
                disabled={scan.phase === "starting"}
              >
                Cancel
              </Button>
            )}
            {!scanning && scan.phase !== "complete" && (
              <Button
                variant="outline"
                size="xs"
                onClick={onRetry}
              >
                Compare Again
              </Button>
            )}
            <span
              className="text-muted-foreground ml-auto"
              data-testid="comparison-notes"
            >
              Hidden files are included.
              {summary && (
                <>
                  {" "}
                  {staging === 1 ? "1 staging file" : `${NUMBER.format(staging)} staging files`} ({PART_SUFFIX}) excluded.
                </>
              )}
            </span>
          </div>
          {precision && <p className="text-muted-foreground -mt-2 text-[11px] leading-[14px]">{precision}</p>}

          <div
            role="group"
            aria-label="Show"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="text-muted-foreground mr-1 text-[11px] font-medium">Show</span>
            {REVIEW_FILTERS.map((f) => {
              const shown = !hidden.has(f.id);
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={shown}
                  data-filter={f.id}
                  onClick={() =>
                    setHidden((prev) => {
                      const next = new Set(prev);
                      if (next.has(f.id)) next.delete(f.id);
                      else next.add(f.id);
                      return next;
                    })
                  }
                  className={cn(
                    "focus-visible:ring-ring/55 h-6 rounded-full border-[0.5px] px-2.5 text-[11px] font-medium outline-none focus-visible:ring-2",
                    shown
                      ? "bg-fill text-foreground border-[var(--hairline-strong)]"
                      : "text-muted-foreground border-dashed border-[var(--hairline-strong)] line-through",
                  )}
                >
                  {f.label} {NUMBER.format(byFilter[f.id])}
                </button>
              );
            })}
          </div>

          <ReviewGrid
            rows={rows}
            model={scan.model}
            sort={sort}
            onSort={(key) => setSort((prev) => ({ key, dir: prev.key === key && prev.dir === "asc" ? "desc" : "asc" }))}
            onToggle={onToggle}
            rowDensity={rowDensity}
            emptyText={
              scan.model.rows.length === 0 ? (scanning ? "Scanning…" : "Both folders are empty.") : "No rows match the filters."
            }
          />
        </>
      )}

      {blocked && (
        <div
          role="alert"
          data-testid="comparison-execute-error"
          className="bg-caution/10 text-caution-text flex items-center gap-3 rounded-[8px] px-3 py-2 text-[12px] leading-4"
        >
          <span className="min-w-0 flex-1">{blocked}</span>
          {refused && !staleReason && (
            <Button
              variant="outline"
              size="xs"
              onClick={onRetry}
            >
              Compare Again
            </Button>
          )}
        </div>
      )}

      {plan && !blocked ? (
        <ComparisonConfirm
          plan={plan}
          destination={sides.destination}
          pending={pending}
          onBack={() => setPlan(null)}
          onConfirm={() => void confirm()}
        />
      ) : (
        <div className="flex items-center gap-2">
          <span
            className="text-muted-foreground text-[12px]"
            data-testid="comparison-selection"
            aria-live="polite"
          >
            {NUMBER.format(counts.selected)} selected
            {counts.replace > 0 && ` (${NUMBER.format(counts.replace)} replacing)`}
            {counts.selectedHidden > 0 && `, ${NUMBER.format(counts.selectedHidden)} hidden by filters`}
          </span>
          <div className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            onClick={onClose}
          >
            Close
          </Button>
          <Button
            size="sm"
            disabled={!canExecute}
            data-testid="comparison-execute"
            title={executeEnabled(scan) ? undefined : "Available once the comparison is complete"}
            onClick={review}
          >
            Copy Selected…
          </Button>
        </div>
      )}
    </>
  );
}

/** A comparison for one direction; remounted when the direction or attempt changes. */
function ComparisonReview({
  request,
  source,
  onSourceChange,
  onRetry,
}: {
  request: ComparisonDialogRequest;
  source: PaneId;
  onSourceChange: (source: PaneId) => void;
  onRetry: () => void;
}): React.JSX.Element {
  const app = useAppState();
  const { rowDensity } = usePreferences();
  const start = useMemo(() => comparisonStartRequest(request, source), [request, source]);
  const { scan, toggle, cancel, execute, release } = useComparisonScan(start);
  const sides = comparisonSides(request, source);
  const current = comparisonPanesMatch(request, app);
  // A pane that connects elsewhere, drops, or moves makes this comparison unusable.
  useEffect(() => {
    if (!current) release();
  }, [current, release]);
  return (
    <ComparisonDialogBody
      request={request}
      source={source}
      onSourceChange={onSourceChange}
      scan={scan}
      onToggle={toggle}
      onCancel={cancel}
      onRetry={onRetry}
      onClose={closeComparisonDialog}
      rowDensity={rowDensity}
      onExecute={execute}
      onExecuted={(result) => {
        rememberComparisonJob(result.jobId, request, source);
        closeComparisonDialog();
        setPanelExpanded(true);
      }}
      staleReason={
        current
          ? null
          : "A pane no longer shows these folders, so this comparison can no longer be used. Close and compare again from the panes."
      }
      heading={
        <DialogHeader className="gap-0.5 pr-8">
          <DialogTitle className="text-[15px] leading-5 font-semibold tracking-[-0.01em]">Compare Folders</DialogTitle>
          <DialogDescription className="text-text-secondary text-[12px] leading-4">
            Review what would be copied from {sides.source.name} to {sides.destination.name}. Nothing changes until you copy.
          </DialogDescription>
        </DialogHeader>
      }
    />
  );
}

function ComparisonSession({ request }: { request: ComparisonDialogRequest }): React.JSX.Element {
  const [source, setSource] = useState<PaneId>(request.initialSource);
  const [attempt, setAttempt] = useState(0);
  return (
    <ComparisonReview
      key={`${source}:${attempt}`}
      request={request}
      source={source}
      onSourceChange={setSource}
      onRetry={() => setAttempt((n) => n + 1)}
    />
  );
}

/**
 * Compare Folders review. Read-only: it never changes either pane, and Base
 * UI returns focus to whatever held it when the dialog opened.
 */
export function ComparisonDialog(): React.JSX.Element {
  const app = useAppState();
  const request = app.comparisonDialog;
  return (
    <ModalDialog
      dialog={comparisonDialog}
      onOpenChange={(open) => !open && closeComparisonDialog()}
    >
      <DialogContent
        data-testid="comparison-dialog"
        className="flex h-[min(760px,calc(100vh-4rem))] flex-col gap-3 sm:max-w-[min(1120px,calc(100vw-4rem))]"
      >
        {request && <ComparisonSession request={request} />}
      </DialogContent>
    </ModalDialog>
  );
}
