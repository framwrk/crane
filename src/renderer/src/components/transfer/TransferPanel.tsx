import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ChartNoAxesColumn,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderSearch,
  Gauge,
  Pause,
  Play,
  RotateCcw,
  ScanSearch,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { TOAST_CLEARANCE_VAR, toastsClearTransferPanel } from "@/lib/toast-clearance.utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  TransferItemSnapshot,
  TransferJobSnapshot,
  TransferSpeedPoint,
  TransferSpeedStats,
  TransferState,
  TransferVerificationProgress,
} from "@shared/transfer/transfer.types";
import { clearFinishedJobs, itemAction, jobAction, removeJob, setPanelExpanded, useTransfers } from "@/store/transfer.store";
import {
  collapsedProgressText,
  collapsedTransferProgress,
  formatCompletedDetail,
  formatTransferDuration as formatDuration,
  formatFileProgress,
  formatTransferSize as formatSize,
  formatTransferSizePair,
  transferPercentOf as percentOf,
} from "@/lib/transfer-summary.utils";
import { formatBytes, formatSpeed } from "@/lib/format.utils";
import { showsHalfSpeedNote, speedLimitTooltip } from "@/lib/transfer-speed-limit.utils";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { InterruptedTransfersSection } from "./InterruptedTransfers";
import type { SpeedUnit } from "@shared/prefs/prefs.types";
import { TERMINAL_TRANSFER_STATES } from "@shared/transfer/transfer.constants";
import { cn } from "@/lib/utils";
import { compareAgainForJob } from "@/store/comparison.store";
import { notRecoverableMessage } from "@shared/transfer/transfer-recovery.utils";
import { usePreferences } from "@/store/preferences.store";
import { useTransferRecovery } from "@/store/transfer-recovery.store";

const LIST_ID = "transfer-panel-jobs";

/** Gap between a visible transfer panel and the toast stack above it. */
const PANEL_GAP_PX = 8;
const PANEL_BOTTOM_INSET_PX = 36;

const REMOVE_GUARD_MS = 400;

type RowState = TransferState;

function formatStatSpeed(bytesPerSec: number, speedUnit: SpeedUnit): string {
  return bytesPerSec > 0 ? formatSpeed(bytesPerSec, speedUnit) : "—";
}

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function jobPercent(job: TransferJobSnapshot): number {
  if (job.state === "completed") return 100;
  return percentOf(job.doneBytes, job.totalBytes);
}

function jobSpeed(job: TransferJobSnapshot): number {
  return job.state === "running" ? job.bytesPerSec : 0;
}

function jobTimeLeft(job: TransferJobSnapshot): string {
  if (job.state === "running") {
    const remaining = Math.max(0, job.totalBytes - job.doneBytes);
    if (remaining === 0) return job.verifyingFiles?.length ? "Verifying…" : "Finishing…";
    if (job.bytesPerSec > 0) return `${formatDuration((remaining / job.bytesPerSec) * 1000)} left`;
    return "Estimating…";
  }
  switch (job.state) {
    case "completed":
      return "Done";
    case "failed":
      return "Stopped";
    case "canceled":
      return "Canceled";
    case "paused":
      return job.autoPaused ? "Connection lost" : "Paused";
    case "waiting":
      return "On hold";
    case "queued":
      return "Waiting";
    case "enumerating":
      return "Scanning";
    default:
      return "";
  }
}

function jobName(job: TransferJobSnapshot): string {
  if (job.items.length === 1) return job.items[0]?.name ?? job.label;
  if (job.items.length > 1) return `${job.items.length} items`;
  return job.label;
}

function DirectionGlyph({
  job,
  compact = false,
  dimmed = false,
}: {
  job: TransferJobSnapshot;
  compact?: boolean;
  dimmed?: boolean;
}): React.JSX.Element {
  if (job.state === "failed")
    return (
      <AlertCircle
        aria-hidden
        strokeWidth={1.5}
        className={cn(compact ? "size-3.5" : "size-4", "text-danger-text shrink-0")}
      />
    );
  if (job.state === "completed")
    return (
      <CheckCircle2
        aria-hidden
        strokeWidth={1.5}
        className={cn(compact ? "size-3.5" : "size-4", "text-success-text shrink-0", dimmed && "opacity-80")}
      />
    );
  const Icon = job.direction === "download" ? ArrowDown : job.direction === "upload" ? ArrowUp : ArrowRight;
  const tone = job.state === "running" && job.direction !== "copy" ? "text-[var(--accent)]" : "text-text-tertiary";
  return (
    <Icon
      aria-hidden
      strokeWidth={1.5}
      className={cn(compact ? "size-3.5" : "size-4", tone, "shrink-0", dimmed && "opacity-70")}
    />
  );
}

const STATE_ICON_DEFS: { key: string; states: RowState[]; Icon: typeof CheckCircle2 }[] = [
  { key: "completed", states: ["completed"], Icon: CheckCircle2 },
  { key: "failed", states: ["failed"], Icon: AlertCircle },
  { key: "canceled", states: ["canceled"], Icon: XCircle },
  { key: "paused", states: ["paused"], Icon: Pause },
  { key: "waiting", states: ["waiting"], Icon: AlertCircle },
  { key: "enumerating", states: ["enumerating"], Icon: ScanSearch },
  { key: "running", states: ["running", "queued"], Icon: ArrowLeftRight },
];

function stateTone(state: RowState): string {
  switch (state) {
    case "completed":
      return "text-success-text";
    case "failed":
      return "text-danger-text";
    case "waiting":
      return "text-caution-text";
    case "paused":
    case "canceled":
    case "queued":
      return "text-text-tertiary";
    default:
      return "text-[var(--accent)]";
  }
}

function StateGlyph({ state, compact = false }: { state: RowState; compact?: boolean }): React.JSX.Element {
  const def = STATE_ICON_DEFS.find((entry) => entry.states.includes(state)) ?? STATE_ICON_DEFS[STATE_ICON_DEFS.length - 1];
  const Icon = def.Icon;
  const filled = state === "paused" || state === "running";
  return (
    <Icon
      aria-hidden
      strokeWidth={1.5}
      className={cn(compact ? "size-3.5" : "size-4", "shrink-0", stateTone(state), filled && "fill-current")}
    />
  );
}

function barTone(state: RowState): string {
  switch (state) {
    case "failed":
      return "bg-danger";
    case "completed":
      return "bg-success";
    case "waiting":
      return "bg-caution";
    case "paused":
    case "canceled":
    case "queued":
      return "bg-text-tertiary";
    default:
      return "bg-[var(--accent)]";
  }
}

function verificationText(files: TransferVerificationProgress[] | undefined): string | null {
  if (!files?.length) return null;
  const checked = files.reduce((sum, file) => sum + file.checkedBytes, 0);
  const total = files.reduce((sum, file) => sum + file.totalBytes, 0);
  return `Verifying… ${formatBytes(checked)} of ${formatBytes(total)} checked · ${files.map((file) => file.relPath).join(", ")}`;
}

function jobDetail(job: TransferJobSnapshot): { text: string; full: string; destructive: boolean } {
  if (job.state === "failed") {
    const error = job.errors[0]?.message;
    return { text: error ?? "Transfer failed", full: error ?? "Transfer failed", destructive: true };
  }
  const verifying = job.state === "running" ? verificationText(job.verifyingFiles) : null;
  if (verifying) return { text: verifying, full: verifying, destructive: false };
  if (job.state === "running" && job.currentFiles.length > 0) {
    const [first, ...rest] = job.currentFiles;
    return {
      text: rest.length > 0 ? `${first} +${rest.length} more` : first,
      full: job.currentFiles.join("\n"),
      destructive: false,
    };
  }
  switch (job.state) {
    case "queued":
      return { text: "Waiting to start", full: "Waiting to start", destructive: false };
    case "enumerating":
      return { text: "Scanning source…", full: "Scanning source", destructive: false };
    case "waiting":
      return { text: "Waiting for conflict decision", full: "Waiting for conflict decision", destructive: false };
    case "paused":
      return {
        text: job.autoPaused ? "Waiting for the connection to return" : "Paused",
        full: job.autoPaused ? "Waiting for the connection to return" : "Paused",
        destructive: false,
      };
    case "completed": {
      const done = formatCompletedDetail(job.skippedFiles, job.skippedSymlinks);
      return { ...done, destructive: false };
    }
    case "canceled":
      return { text: "Canceled before finishing", full: "Canceled before finishing", destructive: false };
    default:
      return { text: "Starting…", full: "Starting", destructive: false };
  }
}

function progressValueText(state: RowState, pct: number, sized: boolean): string {
  switch (state) {
    case "queued":
      return "Queued";
    case "enumerating":
      return "Scanning";
    case "completed":
      return "Completed";
    case "waiting":
      return `On hold, ${pct}%`;
    case "paused":
      return `Paused, ${pct}%`;
    case "failed":
      return `Failed, ${pct}%`;
    case "canceled":
      return `Canceled, ${pct}%`;
    default:
      return sized ? `${pct}%` : "Preparing";
  }
}

function itemDisplayState(job: TransferJobSnapshot, item: TransferItemSnapshot): RowState {
  if (item.state === "running" && job.state === "paused") return "paused";
  if (item.state === "running" && job.state === "waiting") return "waiting";
  if (item.state === "pending") {
    if (job.state === "queued") return "queued";
    if (job.state === "enumerating") return "enumerating";
    if (job.state === "waiting") return "waiting";
    if (job.state === "paused") return "paused";
    return "queued";
  }
  if (item.state === "skipped") return "canceled";
  return item.state;
}

function itemSummary(item: TransferItemSnapshot, state: RowState, job: TransferJobSnapshot, speedUnit: SpeedUnit): string {
  const bytes = item.totalBytes > 0 ? `${formatBytes(item.doneBytes)} of ${formatBytes(item.totalBytes)}` : null;
  if (state === "enumerating") return item.totalBytes > 0 ? `${formatBytes(item.totalBytes)} found` : "Preparing…";
  if (state === "queued") return "Queued";
  if (state === "waiting") return "On hold";
  if (state === "running") {
    return (
      verificationText(item.verifyingFiles) ??
      [bytes, item.bytesPerSec > 0 ? formatSpeed(item.bytesPerSec, speedUnit) : null].filter(Boolean).join(" · ")
    );
  }
  if (state === "paused") return !item.paused && job.autoPaused ? "Connection lost" : (bytes ?? "Paused");
  if (state === "completed") return item.doneBytes > 0 ? `${formatBytes(item.doneBytes)} moved` : "Completed";
  if (state === "failed") return bytes ?? "Failed";
  return item.state === "skipped" ? "Skipped" : (bytes ?? "Canceled");
}

function itemDetail(
  job: TransferJobSnapshot,
  item: TransferItemSnapshot,
  state: RowState,
): { text: string; full: string; destructive: boolean } {
  if (item.error) return { text: item.error, full: item.error, destructive: true };
  if (state === "failed") {
    const error = job.errors.find((e) => e.relPath === "")?.message;
    return { text: error ?? "Transfer failed", full: error ?? "Transfer failed", destructive: true };
  }
  const verifying = state === "running" ? verificationText(item.verifyingFiles) : null;
  if (verifying) return { text: verifying, full: verifying, destructive: false };
  if (state === "running") {
    const current = job.currentFiles
      .filter((path) => path === item.name || path.startsWith(`${item.name}/`))
      .map((path) => (path === item.name ? path : path.slice(item.name.length + 1)));
    if (current.length > 0) {
      const [first, ...rest] = current;
      return {
        text: rest.length > 0 ? `${first} +${rest.length} more` : first,
        full: current.join("\n"),
        destructive: false,
      };
    }
  }
  switch (state) {
    case "queued":
      return { text: "Queued", full: "Queued", destructive: false };
    case "enumerating":
      return { text: "Scanning source…", full: "Scanning source", destructive: false };
    case "waiting":
      return { text: "Waiting for conflict decision", full: "Waiting for conflict decision", destructive: false };
    case "paused":
      return {
        text: !item.paused && job.autoPaused ? "Waiting for the connection to return" : "Paused",
        full: !item.paused && job.autoPaused ? "Waiting for the connection to return" : "Paused",
        destructive: false,
      };
    case "completed": {
      const done = formatCompletedDetail(item.skippedFiles, item.skippedSymlinks);
      return { ...done, destructive: false };
    }
    case "canceled":
      return {
        text: item.state === "skipped" ? "Skipped" : "Canceled before finishing",
        full: item.state === "skipped" ? "Skipped" : "Canceled before finishing",
        destructive: false,
      };
    default:
      return { text: "Starting…", full: "Starting", destructive: false };
  }
}

function SpeedGraph({ points, speedUnit }: { points: TransferSpeedPoint[]; speedUnit: SpeedUnit }): React.JSX.Element {
  const last = points[points.length - 1];
  if (points.length < 2 || !last) {
    return (
      <div className="bg-fill text-text-secondary mt-1 flex h-12 items-center justify-center rounded-[8px] text-[11px]">
        Collecting speed samples…
      </div>
    );
  }

  const measured = points.filter((point) => point.elapsedMs > 0);
  const samples = measured.length > 0 ? measured : points;
  const peak = Math.max(...samples.map((point) => point.bytesPerSec), 0);
  const min = Math.min(...samples.map((point) => point.bytesPerSec));
  const top = Math.max(peak, 1);
  const start = points[0].elapsedMs;
  const span = Math.max(1, last.elapsedMs - start);
  const coords = points.map((point) => {
    const x = ((point.elapsedMs - start) / span) * 100;
    const y = 100 - 6 - (point.bytesPerSec / top) * 88;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const line = `M${coords.join(" L")}`;

  return (
    <figure className="mt-1">
      <div className="text-text-secondary mb-1 flex items-baseline justify-between gap-3 text-[11px]">
        <span>Speed</span>
        <span className="font-mono tabular-nums">
          Min {formatSpeed(min, speedUnit)} · Peak {formatSpeed(peak, speedUnit)}
        </span>
      </div>
      <div className="bg-fill h-12 overflow-hidden rounded-[8px]">
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          role="img"
          aria-label={`Transfer speed, minimum ${formatSpeed(min, speedUnit)}, peaking at ${formatSpeed(peak, speedUnit)}`}
          className="h-full w-full text-[var(--accent)]"
        >
          <line
            x1="0"
            x2="100"
            y1="50"
            y2="50"
            className="stroke-hairline"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={line}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
    </figure>
  );
}

function StatRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-text-secondary truncate text-[11px]">{label}</dt>
      <dd className="text-text shrink-0 font-mono text-[11px] tabular-nums">{value}</dd>
    </div>
  );
}

interface AdvancedStatsProps {
  id: string;
  state: RowState;
  speedStats: TransferSpeedStats;
  speedHistory: TransferSpeedPoint[];
  startedAt: number;
  finishedAt?: number;
  totalBytes: number;
  doneBytes: number;
  totalFiles: number;
  doneFiles: number;
  skippedFiles: number;
  skippedSymlinks: number;
  verifying: boolean;
}

function AdvancedStats({
  id,
  state,
  speedStats,
  speedHistory,
  startedAt,
  finishedAt,
  totalBytes,
  doneBytes,
  totalFiles,
  doneFiles,
  skippedFiles,
  skippedSymlinks,
  verifying,
}: AdvancedStatsProps): React.JSX.Element {
  const { speedStatsWindowSeconds, speedUnit } = usePreferences();
  const recentSpeedLabel = `Last ${speedStatsWindowSeconds}s`;
  const now = useNow();
  const elapsedMs = Math.max(0, (finishedAt ?? now) - startedAt);
  const remainingBytes = Math.max(0, totalBytes - doneBytes);
  const estimateRate = speedStats.recentAverageBytesPerSec;
  const etaMs = state === "running" && remainingBytes > 0 && estimateRate > 0 ? (remainingBytes / estimateRate) * 1000 : null;
  const timeLeft =
    state === "completed"
      ? "Done"
      : state === "failed" || state === "canceled"
        ? "Stopped"
        : state === "queued"
          ? "Waiting"
          : state === "paused"
            ? "Paused"
            : state === "running" && remainingBytes === 0 && totalBytes > 0
              ? verifying
                ? "Verifying…"
                : "Finishing…"
              : etaMs === null
                ? "Estimating…"
                : etaMs < 1000
                  ? "Almost done"
                  : `~${formatDuration(etaMs)}`;
  const files = formatFileProgress(doneFiles, totalFiles, skippedFiles, skippedSymlinks);

  return (
    <div
      id={id}
      className="bg-fill/60 mt-2 rounded-[10px] px-3 py-2.5 text-[11px]"
    >
      <SpeedGraph
        points={speedHistory}
        speedUnit={speedUnit}
      />
      <div className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">
        <div>
          <h4 className="text-text-secondary mb-1.5 text-[11px] font-medium">Throughput</h4>
          <dl className="space-y-1">
            <StatRow
              label="Average"
              value={formatStatSpeed(speedStats.averageBytesPerSec, speedUnit)}
            />
            <StatRow
              label="Median"
              value={formatStatSpeed(speedStats.medianBytesPerSec, speedUnit)}
            />
            <StatRow
              label={`${recentSpeedLabel} average`}
              value={formatStatSpeed(speedStats.recentAverageBytesPerSec, speedUnit)}
            />
            <StatRow
              label={`${recentSpeedLabel} median`}
              value={formatStatSpeed(speedStats.recentMedianBytesPerSec, speedUnit)}
            />
          </dl>
        </div>
        <div className="border-hairline border-t pt-2.5 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-6">
          <h4 className="text-text-secondary mb-1.5 text-[11px] font-medium">Progress</h4>
          <dl className="space-y-1">
            <StatRow
              label="Elapsed"
              value={formatDuration(elapsedMs)}
            />
            <StatRow
              label="Time left"
              value={timeLeft}
            />
            <StatRow
              label="Moved"
              value={totalBytes > 0 ? `${formatBytes(doneBytes)} of ${formatBytes(totalBytes)}` : formatBytes(doneBytes)}
            />
            <StatRow
              label="Files"
              value={files}
            />
          </dl>
        </div>
      </div>
      <p className="text-text-secondary border-hairline mt-2 border-t pt-1.5 text-[11px]">
        Rates are measured from bytes written to the destination.
      </p>
    </div>
  );
}

function focusJobPrimary(from: HTMLElement): void {
  from.closest("[data-job-row]")?.querySelector<HTMLElement>("[data-row-primary]")?.focus();
}

function RowAction({
  label,
  onClick,
  primary = false,
  children,
}: {
  label: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  primary?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className="text-text-secondary hover:bg-fill-pressed hover:text-text focus-visible:ring-ring/55 grid size-[22px] place-items-center rounded-[5px] transition-colors duration-[120ms] outline-none focus-visible:ring-2 motion-reduce:transition-none"
        aria-label={label}
        data-row-primary={primary || undefined}
        onKeyDown={(event) => {
          if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
        }}
        onClick={onClick}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

function DetailsToggle({
  expanded,
  controls,
  onClick,
}: {
  expanded: boolean;
  controls: string;
  onClick: () => void;
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className="text-text-secondary hover:text-text hover:bg-fill-hover focus-visible:ring-ring/55 flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] transition-colors duration-[120ms] outline-none focus-visible:ring-2 motion-reduce:transition-none"
        aria-expanded={expanded}
        aria-controls={controls}
        onClick={onClick}
      >
        <ChartNoAxesColumn className="size-3" />
        Details
        <ChevronDown
          className={cn("size-3 transition-transform duration-[150ms] motion-reduce:transition-none", expanded && "rotate-180")}
        />
      </TooltipTrigger>
      <TooltipContent side="top">{expanded ? "Hide details" : "Show details"}</TooltipContent>
    </Tooltip>
  );
}

function isClippedElement(element: HTMLElement): boolean {
  const clipped = (node: HTMLElement): boolean => {
    if (node.clientWidth === 0 && node.clientHeight === 0) return false;
    const style = getComputedStyle(node);
    const clippedX = style.overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1;
    const clippedY = style.overflowY !== "visible" && node.scrollHeight > node.clientHeight + 1;
    return clippedX || clippedY;
  };
  if (clipped(element)) return true;
  return [...element.querySelectorAll<HTMLElement>("*")].some(clipped);
}

function HoverText({
  text,
  className,
  children,
}: {
  text: string;
  className: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const focusable = clipped || focusWithin;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = (): void => setClipped(isClippedElement(node));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            ref={ref}
            className={cn(className, focusable && "focus-visible:ring-ring/55 rounded-[3px] outline-none focus-visible:ring-2")}
            tabIndex={focusable ? 0 : undefined}
            data-hover-text=""
            data-fulltext={focusable ? "" : undefined}
            onFocus={() => setFocusWithin(true)}
            onBlur={() => setFocusWithin(false)}
          >
            {children}
          </span>
        }
      />
      <TooltipContent
        side="top"
        className="max-w-80 break-words whitespace-pre-wrap"
      >
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

function ProgressTrack({
  value,
  state,
  label,
  text,
  indeterminate = false,
}: {
  value: number;
  state: RowState;
  label: string;
  text: string;
  indeterminate?: boolean;
}): React.JSX.Element {
  return (
    <div
      className="bg-fill-selected-inactive h-[3px] flex-1 overflow-hidden rounded-full"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : value}
      aria-valuetext={text}
    >
      <div
        className={cn(
          "h-full rounded-full",
          state === "running" && "transition-[width] duration-300 ease-linear motion-reduce:transition-none",
          barTone(state),
        )}
        style={{ width: `${indeterminate ? 0 : value}%` }}
      />
    </div>
  );
}

function ItemRow({
  job,
  item,
  speedUnit,
}: {
  job: TransferJobSnapshot;
  item: TransferItemSnapshot;
  speedUnit: SpeedUnit;
}): React.JSX.Element {
  const state = itemDisplayState(job, item);
  const pct = item.totalBytes > 0 ? percentOf(item.doneBytes, item.totalBytes) : 0;
  const barPct = item.state === "completed" || item.state === "skipped" ? 100 : pct;
  const indeterminate = state === "queued" || state === "enumerating" || (item.totalBytes === 0 && state !== "completed");
  const summary = itemSummary(item, state, job, speedUnit);
  const detail = itemDetail(job, item, state);
  const itemTerminal =
    item.state === "completed" || item.state === "skipped" || item.state === "failed" || item.state === "canceled";
  const jobActive = !TERMINAL_TRANSFER_STATES.includes(job.state);
  const canPauseItem = jobActive && job.state === "running" && !item.paused && !itemTerminal;
  const canResumeItem = jobActive && item.paused;
  const canCancelItem = jobActive && !itemTerminal;

  return (
    <div
      role="listitem"
      className="border-hairline/60 hover:bg-fill-hover flex items-start gap-2 border-t py-1.5 pr-2 pl-9"
    >
      <StateGlyph
        state={state}
        compact
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <HoverText
            text={item.name}
            className="text-text min-w-0 truncate text-[12px]"
          >
            {item.name}
          </HoverText>
          <span className="text-text-secondary ml-auto shrink-0 text-[11px] tabular-nums">{summary}</span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <ProgressTrack
            value={barPct}
            state={state}
            label={`${item.name} progress`}
            text={progressValueText(state, barPct, item.totalBytes > 0)}
            indeterminate={indeterminate}
          />
          <span className="text-text-secondary w-8 shrink-0 text-right text-[11px] tabular-nums">
            {state === "enumerating" || state === "queued" ? "—" : `${barPct}%`}
          </span>
        </div>
        {detail.text && (
          <HoverText
            text={detail.full}
            className={cn("mt-1 block truncate text-[11px]", detail.destructive ? "text-danger-text" : "text-text-secondary")}
          >
            {detail.text}
          </HoverText>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {(canPauseItem || canResumeItem) && (
          <RowAction
            label={`${canResumeItem ? "Resume" : "Pause"} ${item.name}`}
            onClick={() => itemAction(job.id, item.name, canResumeItem ? "resume" : "pause")}
          >
            {canResumeItem ? <Play className="size-3.5 fill-current" /> : <Pause className="size-3.5 fill-current" />}
          </RowAction>
        )}
        {canCancelItem && (
          <RowAction
            label={`Cancel ${item.name}`}
            onClick={(event) => {
              focusJobPrimary(event.currentTarget);
              itemAction(job.id, item.name, "cancel");
            }}
          >
            <X className="size-3.5" />
          </RowAction>
        )}
      </div>
    </div>
  );
}

/**
 * Every path a comparison copy could not write, and a way back to the review.
 * A partial copy leaves the folders different, so it never reads as in sync.
 */
function ComparisonOutcome({ job }: { job: TransferJobSnapshot }): React.JSX.Element {
  const notCopied = job.totalFiles - job.doneFiles;
  return (
    <div
      className="mt-1.5 text-[11px] leading-[15px]"
      data-testid="comparison-job-outcome"
    >
      {job.errors.length > 0 && (
        <ul
          aria-label="Files not copied"
          className="max-h-24 overflow-y-auto"
        >
          {job.errors.map((error, index) => (
            <li
              key={`${error.relPath}-${index}`}
              className="text-danger-text [overflow-wrap:anywhere]"
            >
              {error.relPath && <span className="font-mono">{error.relPath}: </span>}
              {error.message}
            </li>
          ))}
        </ul>
      )}
      <p className="text-text-secondary mt-0.5">
        {notCopied > 0
          ? `${notCopied === 1 ? "1 file" : `${notCopied} files`} not copied, so the folders still differ.`
          : "Some changes were not made, so the folders may still differ."}{" "}
        <button
          type="button"
          className="text-text hover:text-text focus-visible:ring-ring/55 rounded-[3px] underline underline-offset-2 outline-none focus-visible:ring-2"
          onClick={() => compareAgainForJob(job.id)}
        >
          Compare Again
        </button>
      </p>
    </div>
  );
}

function JobRow({
  job,
  index,
  speedUnit,
}: {
  job: TransferJobSnapshot;
  index: number;
  speedUnit: SpeedUnit;
}): React.JSX.Element {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [itemsOpen, setItemsOpen] = useState(false);
  const terminal = TERMINAL_TRANSFER_STATES.includes(job.state);
  const canDetails = job.state !== "queued" && job.state !== "enumerating" && job.state !== "waiting";
  const detailsId = `transfer-stats-${job.id}`;
  const itemsId = `transfer-items-${job.id}`;
  const pct = jobPercent(job);
  const sizeLabel = formatTransferSizePair(job.doneBytes, job.totalBytes);
  const detail = jobDetail(job);
  const completedFiles =
    job.state === "completed" && job.items.length > 1 ? `${job.items[0]?.name ?? "item"} and ${job.items.length - 1} more` : "";
  const lead =
    job.state === "completed"
      ? `Done · ${formatSize(job.doneBytes)} in ${formatDuration(Math.max(1000, (job.finishedAt ?? job.startedAt) - job.startedAt))}${
          completedFiles ? ` · ${completedFiles}` : ""
        }`
      : job.state === "failed"
        ? detail.text
        : job.state === "canceled"
          ? job.suspended
            ? "Saved for next launch"
            : `Canceled · ${formatSize(job.doneBytes)}`
          : job.state === "running"
            ? (verificationText(job.verifyingFiles) ?? "")
            : detail.text;
  const timing =
    job.state === "running"
      ? [job.bytesPerSec > 0 ? formatSpeed(job.bytesPerSec, speedUnit) : null, jobTimeLeft(job)].filter(Boolean).join(" · ")
      : "";
  const showDest = Boolean(job.destDir);
  const fullStatus = [lead, showDest && job.destDir ? `to ${job.destDir}` : "", timing].filter(Boolean).join("\n");
  const showDetails = job.items.length > 1 && canDetails;
  const actionsVisible = job.state === "failed" || job.state === "canceled";

  return (
    <div
      role="listitem"
      data-job-row=""
      className="group/row border-hairline border-t first:border-t-0"
      style={{ animationDelay: `${Math.min(index, 12) * 30}ms` }}
    >
      <div
        className={cn(
          "flex min-h-[80px] items-start gap-3 px-3 py-2.5",
          job.state === "failed" ? "bg-fill-hover" : "hover:bg-fill-hover",
        )}
      >
        <DirectionGlyph
          job={job}
          dimmed={job.state === "completed"}
        />
        <div className="min-w-0 flex-1">
          {job.state === "completed" && <span className="sr-only">Completed</span>}
          <div className="flex items-baseline gap-3">
            <HoverText
              text={jobName(job)}
              className="text-text min-w-0 truncate text-[13px] font-medium"
            >
              {jobName(job)}
            </HoverText>
            <span className="text-text-secondary ml-auto shrink-0 text-[12px] tabular-nums">{sizeLabel}</span>
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <div className={cn("flex min-w-0 flex-1 items-center", job.state === "completed" && "opacity-70")}>
              <ProgressTrack
                value={pct}
                state={job.state}
                label={`${jobName(job)} progress`}
                text={progressValueText(job.state, pct, job.totalBytes > 0)}
                indeterminate={job.state === "queued" || job.state === "enumerating"}
              />
            </div>
            <span className="text-text w-9 shrink-0 text-right text-[12px] font-medium tabular-nums">
              {job.state === "enumerating" || job.state === "queued" ? "—" : `${pct}%`}
            </span>
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px]">
            <HoverText
              text={fullStatus}
              className="flex min-w-0 flex-1 items-center gap-1.5"
            >
              {lead && (
                <span
                  className={cn(
                    "min-w-0 shrink truncate",
                    showDest ? "max-w-[45%]" : "flex-1",
                    detail.destructive ? "text-danger-text" : "text-text-secondary",
                  )}
                >
                  {lead}
                </span>
              )}
              {showDest && job.destDir && (
                <>
                  <span className="text-text-secondary shrink-0">{lead ? "· to" : "to"}</span>
                  <span className="text-text-secondary min-w-0 flex-1 truncate text-left [direction:rtl] [unicode-bidi:plaintext]">
                    {job.destDir}
                  </span>
                </>
              )}
              {timing && <span className="text-text-secondary shrink-0 tabular-nums">{timing}</span>}
            </HoverText>
            {showDetails && (
              <DetailsToggle
                expanded={detailsOpen}
                controls={detailsId}
                onClick={() => setDetailsOpen(!detailsOpen)}
              />
            )}
            {job.items.length > 1 && (
              <Tooltip>
                <TooltipTrigger
                  type="button"
                  className="text-text-secondary hover:text-text hover:bg-fill-hover focus-visible:ring-ring/55 grid size-[22px] shrink-0 place-items-center rounded-[5px] outline-none focus-visible:ring-2"
                  aria-label={itemsOpen ? "Hide items" : "Show items"}
                  aria-expanded={itemsOpen}
                  aria-controls={itemsId}
                  onClick={() => setItemsOpen(!itemsOpen)}
                >
                  <ChevronDown
                    className={cn(
                      "size-3.5 transition-transform duration-[150ms] motion-reduce:transition-none",
                      !itemsOpen && "-rotate-90",
                    )}
                  />
                </TooltipTrigger>
                <TooltipContent side="top">{itemsOpen ? "Hide items" : "Show items"}</TooltipContent>
              </Tooltip>
            )}
          </div>
          {job.startedBy && (
            <p
              data-started-by=""
              className="text-text-secondary mt-1 truncate text-[11px] leading-4"
            >
              Started by {job.startedBy}
            </p>
          )}
          {job.fromComparison && (job.state === "failed" || job.state === "canceled") && <ComparisonOutcome job={job} />}
          {!terminal && job.recovery?.kept === false && (
            <p
              data-not-recoverable=""
              className="text-text-secondary mt-1 text-[11px] leading-4 text-pretty"
            >
              {notRecoverableMessage(job.recovery.reason)}
            </p>
          )}
          {detailsOpen && showDetails && (
            <AdvancedStats
              id={detailsId}
              state={job.state}
              speedStats={job.speedStats}
              speedHistory={job.speedHistory}
              startedAt={job.startedAt}
              finishedAt={job.finishedAt}
              totalBytes={job.totalBytes}
              doneBytes={job.doneBytes}
              totalFiles={job.totalFiles}
              doneFiles={job.doneFiles}
              skippedFiles={job.skippedFiles}
              skippedSymlinks={job.skippedSymlinks}
              verifying={!!job.verifyingFiles?.length}
            />
          )}
        </div>
        <div
          className={cn(
            "flex shrink-0 items-center gap-0.5 self-center transition-opacity duration-[120ms] group-focus-within/row:opacity-100 group-hover/row:opacity-100",
            actionsVisible ? "opacity-100" : "opacity-0",
          )}
        >
          {(job.state === "running" || (job.state === "paused" && !job.autoPaused)) && (
            <RowAction
              label={job.state === "paused" ? "Resume transfer" : "Pause transfer"}
              onClick={(event) => {
                if (event.detail > 1) return;
                jobAction(job.id, job.state === "paused" ? "resume" : "pause");
              }}
            >
              {job.state === "paused" ? (
                <Play className="size-3.5 fill-current" />
              ) : (
                <Pause className="size-3.5 fill-current" />
              )}
            </RowAction>
          )}
          {job.fromComparison && (job.state === "failed" || job.state === "canceled") && (
            <RowAction
              label="Compare folders again"
              onClick={() => compareAgainForJob(job.id)}
            >
              <FolderSearch className="size-3.5" />
            </RowAction>
          )}
          {(job.state === "failed" || job.state === "canceled") && (
            <RowAction
              label="Retry transfer"
              onClick={(event) => {
                focusJobPrimary(event.currentTarget);
                jobAction(job.id, "retry");
              }}
            >
              <RotateCcw className="size-3.5" />
            </RowAction>
          )}
          <RowAction
            primary
            label={terminal ? "Remove transfer from list" : "Cancel transfer"}
            onClick={(event) => {
              if (!terminal) return jobAction(job.id, "cancel");
              if (event.detail > 1 || Date.now() - (job.finishedAt ?? 0) < REMOVE_GUARD_MS) return;
              removeJob(job.id);
            }}
          >
            {terminal ? <Trash2 className="size-3.5" /> : <X className="size-3.5" />}
          </RowAction>
        </div>
      </div>
      {job.items.length > 1 && itemsOpen && (
        <div
          id={itemsId}
          role="list"
          aria-label={`${jobName(job)} items`}
          className="border-hairline border-t"
        >
          {job.items.map((item, itemIndex) => (
            <ItemRow
              key={`${item.name}-${itemIndex}`}
              job={job}
              item={item}
              speedUnit={speedUnit}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function useToastClearance(ref: React.RefObject<HTMLElement | null>, active: boolean): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!active || !el) return;
    const update = (): void =>
      root.style.setProperty(TOAST_CLEARANCE_VAR, `${el.offsetHeight + PANEL_GAP_PX + PANEL_BOTTOM_INSET_PX}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty(TOAST_CLEARANCE_VAR);
    };
  }, [ref, active]);
}

/**
 * Floating transfer panel in a bottom corner of the workspace. It expands when
 * a transfer starts and collapses to a summary card that stays out of the way
 * while the panes remain usable underneath.
 */
export function TransferPanel(): React.JSX.Element {
  const { jobs, panelExpanded, announcement } = useTransfers();
  const { interrupted } = useTransferRecovery();
  const { transferPanelSide, speedLimitEnabled, speedLimitMBps, speedUnit } = usePreferences();
  const panelRef = useRef<HTMLElement>(null);
  useToastClearance(panelRef, toastsClearTransferPanel(jobs.length + interrupted.length));
  // Keep this mounted even before the queue has jobs: a failure can be the
  // first transfer event, and a live region must exist when its text arrives.
  const liveRegion = (
    <p
      className="sr-only"
      role="status"
      aria-live="polite"
      data-transfer-announcer=""
    >
      {announcement}
    </p>
  );
  if (jobs.length === 0) {
    if (interrupted.length === 0) return <>{liveRegion}</>;
    return (
      <>
        {liveRegion}
        <section
          ref={panelRef}
          aria-label="Interrupted transfers"
          className={cn(
            "crane-popover animate-in fade-in slide-in-from-bottom-2 ease-entrance absolute bottom-11 z-40 flex flex-col overflow-hidden rounded-[14px]",
            "max-h-[calc(100%-3.5rem)] w-[min(26.25rem,calc(100%-1.5rem))] motion-reduce:animate-none motion-reduce:transition-none",
            transferPanelSide === "left" ? "left-3" : "right-5",
          )}
        >
          <InterruptedTransfersSection interrupted={interrupted} />
        </section>
      </>
    );
  }

  const active = jobs.filter((job) => !TERMINAL_TRANSFER_STATES.includes(job.state));
  const failed = jobs.filter((job) => job.state === "failed");
  const completed = jobs.filter((job) => job.state === "completed");
  const finished = jobs.filter((job) => TERMINAL_TRANSFER_STATES.includes(job.state));
  const activeBytes = active.reduce((sum, job) => sum + job.totalBytes, 0);
  const activeDone = active.reduce((sum, job) => sum + job.doneBytes, 0);
  const activePct = percentOf(activeDone, activeBytes);
  const activeSpeed = active.reduce((sum, job) => sum + jobSpeed(job), 0);
  const activeRemaining = Math.max(0, activeBytes - activeDone);
  const activeEta = activeSpeed > 0 && activeRemaining > 0 ? (activeRemaining / activeSpeed) * 1000 : null;
  const completedBytes = completed.reduce((sum, job) => sum + job.doneBytes, 0);
  const completedElapsed =
    completed.length > 0
      ? Math.max(...completed.map((job) => job.finishedAt ?? job.startedAt)) -
        Math.min(...completed.map((job) => job.startedAt))
      : 0;
  const activeItems = active.reduce((sum, job) => {
    const remaining = job.items.filter(
      (item) => item.state === "pending" || item.state === "running" || item.state === "paused",
    ).length;
    return sum + Math.max(1, remaining);
  }, 0);
  const failedBytes = failed.reduce((sum, job) => sum + job.totalBytes, 0);
  const failedDone = failed.reduce((sum, job) => sum + job.doneBytes, 0);
  const failedState = active.length === 0 && failed.length > 0;
  const completedState = active.length === 0 && failed.length === 0 && completed.length > 0;
  const { pct: fillPct, summary } = collapsedTransferProgress({
    activeCount: active.length,
    activeItems,
    activePct,
    activeEtaMs: activeEta,
    completedCount: completed.length,
    completedBytes,
    completedElapsedMs: completedElapsed,
    failedCount: failed.length,
    failedDoneBytes: failedDone,
    failedTotalBytes: failedBytes,
    finishedCount: finished.length,
  });
  const fillTone = failedState
    ? "bg-[color-mix(in_srgb,var(--danger)_14%,var(--raised))] dark:bg-[color-mix(in_srgb,var(--danger)_26%,var(--raised))]"
    : completedState
      ? "bg-[color-mix(in_srgb,var(--success)_18%,var(--raised))] dark:bg-[color-mix(in_srgb,var(--success)_22%,var(--raised))]"
      : "bg-[color-mix(in_srgb,var(--accent)_16%,var(--raised))] dark:bg-[color-mix(in_srgb,var(--accent)_30%,var(--raised))]";
  const summaryJob = active[0] ?? failed[0] ?? completed[0];
  const activeCopy = `${activePct}% · ${activeEta === null ? "estimating" : `${formatDuration(activeEta)} left`}`;
  const orderedJobs = [
    ...active,
    ...failed,
    ...completed,
    ...finished.filter((job) => job.state !== "failed" && job.state !== "completed"),
  ];
  const toggleLabel = panelExpanded ? "Collapse transfers" : "Expand transfers";
  const speedLimitLabel = speedLimitTooltip(speedLimitMBps, showsHalfSpeedNote(active), speedUnit);

  return (
    <>
      {liveRegion}
      <section
        ref={panelRef}
        aria-label="Transfer queue"
        className={cn(
          "crane-popover animate-in fade-in slide-in-from-bottom-2 ease-entrance absolute bottom-11 z-40 flex flex-col overflow-hidden rounded-[14px]",
          "max-h-[calc(100%-3.5rem)] motion-reduce:animate-none motion-reduce:transition-none",
          transferPanelSide === "left" ? "left-3" : "right-5",
          panelExpanded ? "w-[min(26.25rem,calc(100%-1.5rem))]" : "h-10 w-[340px] max-w-[calc(100%-1.5rem)]",
        )}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !panelExpanded) return;
          event.stopPropagation();
          setPanelExpanded(false);
        }}
      >
        {!panelExpanded && (
          <div
            className={cn("pointer-events-none absolute inset-y-0 left-0", fillTone)}
            style={{ width: `${fillPct}%` }}
            role="progressbar"
            aria-label="Overall transfer progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={fillPct}
            aria-valuetext={collapsedProgressText(fillPct, summary)}
          />
        )}
        <div
          className={cn(
            "relative flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3",
            !panelExpanded && "hover:bg-fill-hover cursor-pointer transition-colors duration-[120ms]",
          )}
          onClick={panelExpanded ? undefined : () => setPanelExpanded(true)}
        >
          {!panelExpanded && summaryJob && <DirectionGlyph job={summaryJob} />}
          <div className="flex min-w-0 flex-1 items-baseline gap-2 text-[13px]">
            <span className="text-text shrink-0 font-semibold">Transfers</span>
            {!panelExpanded &&
              (active.length > 0 ? (
                <span className="truncate text-[12px] text-[var(--pill-text2)] tabular-nums">{activeCopy}</span>
              ) : failedState ? (
                <span className="flex min-w-0 items-center gap-1 text-[12px]">
                  {completed.length > 0 && <span className="shrink-0 text-[var(--pill-text2)]">{completed.length} done ·</span>}
                  <span className="text-text shrink-0 font-semibold">{failed.length} failed</span>
                </span>
              ) : (
                <span className="truncate text-[12px] text-[var(--pill-text2)] tabular-nums">{summary}</span>
              ))}
          </div>
          <div className="relative flex shrink-0 items-center gap-1.5">
            {speedLimitEnabled && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="img"
                      tabIndex={0}
                      aria-label={speedLimitLabel}
                      className="focus-visible:ring-ring/55 grid size-4 place-items-center rounded-[3px] text-[var(--pill-text2)] outline-none focus-visible:ring-2"
                    />
                  }
                >
                  <Gauge
                    aria-hidden="true"
                    className="size-3"
                  />
                </TooltipTrigger>
                <TooltipContent side="top">{speedLimitLabel}</TooltipContent>
              </Tooltip>
            )}
            {!panelExpanded && activeSpeed > 0 && (
              <span className="font-mono text-[11px] text-[var(--pill-text2)] tabular-nums">
                {formatSpeed(activeSpeed, speedUnit)}
              </span>
            )}
            {!panelExpanded && failed.length > 0 && !failedState && (
              <span className="text-danger-text flex items-center gap-1 text-[11px]">
                <AlertCircle className="size-3" /> {failed.length} failed
              </span>
            )}
            {panelExpanded && finished.length > 0 && (
              <button
                type="button"
                className="text-text-secondary hover:text-text hover:bg-fill-hover focus-visible:ring-ring/55 rounded-[5px] px-1.5 py-0.5 text-[11px] transition-colors duration-[120ms] outline-none focus-visible:ring-2 motion-reduce:transition-none"
                aria-label="Clear"
                onClick={clearFinishedJobs}
              >
                Clear
              </button>
            )}
            {panelExpanded && finished.length > 0 && (
              <div
                aria-hidden
                className="bg-hairline-strong mx-1 h-3.5 w-px shrink-0"
              />
            )}
            <Tooltip>
              <TooltipTrigger
                type="button"
                className="hover:text-text hover:bg-fill-hover focus-visible:ring-ring/55 grid size-[22px] place-items-center rounded-[5px] text-[var(--pill-text2)] transition-colors duration-[120ms] outline-none focus-visible:ring-2 motion-reduce:transition-none"
                aria-label={toggleLabel}
                aria-expanded={panelExpanded}
                aria-controls={LIST_ID}
                onClick={(event) => {
                  event.stopPropagation();
                  setPanelExpanded(!panelExpanded);
                }}
              >
                {panelExpanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
              </TooltipTrigger>
              <TooltipContent side="top">{toggleLabel}</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <div
          className={cn(
            "ease-onscreen min-h-0 overflow-hidden transition-[height] [interpolate-size:allow-keywords] motion-reduce:transition-none",
            panelExpanded ? "h-auto duration-[220ms]" : "h-0 duration-[180ms]",
          )}
        >
          <div
            id={LIST_ID}
            role="list"
            className="bg-raised border-hairline max-h-[calc(100vh-11rem)] overflow-y-auto overscroll-contain border-t"
            aria-hidden={!panelExpanded || undefined}
            inert={!panelExpanded}
          >
            {interrupted.length > 0 && (
              <div role="listitem">
                <InterruptedTransfersSection interrupted={interrupted} />
              </div>
            )}
            {orderedJobs.map((job, index) => (
              <JobRow
                key={job.id}
                job={job}
                index={index}
                speedUnit={speedUnit}
              />
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
