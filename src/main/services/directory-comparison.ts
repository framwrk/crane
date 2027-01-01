import type {
  ComparisonClassification,
  ComparisonEntry,
  ComparisonExecuteRequest,
  ComparisonExecuteResult,
  ComparisonObservation,
  ComparisonPage,
  ComparisonRefusal,
  ComparisonRequest,
  ComparisonSide,
  ComparisonStartResult,
  ComparisonStatus,
  ComparisonSummary,
  ComparisonUnknownReason,
} from "@shared/comparison/comparison.types";
import type { ConnectionProtocol, SessionStatusEvent } from "@shared/sftp/sftp.types";
import { type EndpointStat, type TransferEndpoint, joinPath, makeEndpoint, pathLibFor } from "./transfer/transfer-endpoint";
import {
  compareFiles,
  comparisonUnsupportedReason,
  foldKey,
  isSelfOrParent,
  isStagingName,
  isValidEntryName,
  normalizeComparisonRoot,
  rootOverlap,
} from "@shared/comparison/comparison.utils";
import type { PreparedCopy } from "./transfer/transfer-queue";
import type { SessionManager } from "./sftp/session-manager";
import { promises as fs } from "fs";
import { planComparisonCopy } from "@shared/comparison/comparison-plan";
import { randomUUID } from "crypto";

/**
 * The only endpoint methods a comparison may call. Typing the scan against
 * this subset keeps every write method (mkdirp, setMeta, renameReplacing,
 * removeFile, write streams) out of reach at compile time.
 */
export type ReadOnlyEndpoint = Pick<TransferEndpoint, "statOrNull" | "listEntries" | "fileVersion">;

/** A comparison side after its endpoint, identity, and limits are known. */
export interface ResolvedComparisonSide {
  endpoint: ReadOnlyEndpoint;
  /** Normalized absolute root that is scanned. */
  root: string;
  /** Equal identities may be the same filesystem, so their roots must not overlap. */
  identity: string;
  /** Requests with the same key share one concurrency limit across every comparison. */
  limiterKey: string;
  /** Requests allowed in flight for limiterKey. One per remote session. */
  concurrency: number;
  /** Granularity of listing modification times, in milliseconds. */
  listingPrecisionMs: number;
  /** fileVersion reports seconds; used to refine coarse listing times of equal-size files. */
  preciseVersions: boolean;
  /** Remote session whose disconnection invalidates the comparison. */
  sessionId?: string;
}

export type ComparisonSideResolver = (
  side: ComparisonSide,
  role: "source" | "destination",
) => Promise<ResolvedComparisonSide | ComparisonRefusal>;

export interface DirectoryComparisonOptions {
  /** Throttled progress for scanning comparisons, plus one final summary. */
  onProgress?: (summary: ComparisonSummary) => void;
  progressIntervalMs?: number;
}

const MAX_PAGE = 1000;
const LOCAL_CONCURRENCY = 8;
/** FTP LIST times are often only known to the minute. */
const FTP_LISTING_PRECISION_MS = 60_000;
const SECOND_MS = 1000;

const CLASSIFICATIONS: readonly ComparisonClassification[] = [
  "source-only",
  "destination-only",
  "same-metadata",
  "changed",
  "matched-directory",
  "type-conflict",
  "symlink",
  "unknown",
];

/** Concurrency limit whose queued requests are skipped once their comparison is canceled. */
class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(private limit: number) {}

  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      // Cancellation stops scheduling: a queued request never reaches the server.
      signal.throwIfAborted();
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

type Listing =
  | { ok: true; entries: { name: string; stat: EndpointStat }[] }
  | { ok: false; reason: ComparisonUnknownReason; message: string };

/** One name in a folder, as each side listed it. */
interface Pair {
  source?: EndpointStat;
  destination?: EndpointStat;
  /** Why this name cannot be copied, when it cannot. */
  invalid?: string;
}

interface ScanSide {
  resolved: ResolvedComparisonSide;
  limiter: Limiter;
}

interface Comparison {
  id: string;
  /** The sides as the renderer asked for them; execute must name the same ones. */
  request: ComparisonRequest;
  status: ComparisonStatus;
  controller: AbortController;
  source: ScanSide;
  destination: ScanSide;
  entries: ComparisonEntry[];
  counts: Record<ComparisonClassification, number>;
  examined: number;
  excludedStaging: { source: number; destination: number };
  timePrecisionMs: number;
  error?: string;
  lastProgressAt: number;
}

/** Thrown when an id names no comparison (never started, or released). */
export class UnknownComparisonError extends Error {
  code = "ECOMPARISON";
  constructor() {
    super("This comparison no longer exists. Compare the folders again.");
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Map an adapter error to a reason, keeping not-found apart from access and network failures. */
export function comparisonErrorReason(err: unknown): ComparisonUnknownReason {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return "not-found";
  if (code === "EACCES" || code === "EPERM") return "permission-denied";
  // LocalEndpoint.listEntries throws this when a child vanishes between readdir and lstat.
  if (/^Source disappeared:/.test(errorMessage(err))) return "changed-during-scan";
  // Anything else, an FTP refusal that doesn't say why included, is a failed read, never proof of absence.
  return "read-failed";
}

function observe(stat: EndpointStat, precisionMs: number): ComparisonObservation {
  const typeBits = stat.mode & 0o170000;
  const kind = stat.isSymlink ? "symlink" : stat.isDir ? "dir" : typeBits !== 0 && typeBits !== 0o100000 ? "special" : "file";
  const mtimeMs = Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? stat.mtimeMs : null;
  return { kind, size: stat.size, mtimeMs, timePrecisionMs: precisionMs };
}

function joinRel(parent: string, name: string): string {
  return parent === "" ? name : `${parent}/${name}`;
}

function abortError(): Error {
  const err = new Error("Comparison canceled");
  err.name = "AbortError";
  return err;
}

/**
 * Read-only comparison of two folder trees. The main process owns every
 * observation; the renderer reads summaries and pages by comparison id.
 */
export class DirectoryComparisons {
  private comparisons = new Map<string, Comparison>();
  private limiters = new Map<string, Limiter>();
  private progressIntervalMs: number;

  constructor(
    private resolveSide: ComparisonSideResolver,
    private options: DirectoryComparisonOptions = {},
  ) {
    this.progressIntervalMs = options.progressIntervalMs ?? 200;
  }

  private limiter(side: ResolvedComparisonSide): Limiter {
    let limiter = this.limiters.get(side.limiterKey);
    if (!limiter) {
      limiter = new Limiter(Math.max(1, side.concurrency));
      this.limiters.set(side.limiterKey, limiter);
    }
    return limiter;
  }

  /** Validate both sides and start scanning. Refusals happen before any listing. */
  async start(request: ComparisonRequest): Promise<ComparisonStartResult> {
    const shape = checkRequestShape(request);
    if (shape) return shape;
    const source = await this.resolveSide(request.source, "source");
    if ("ok" in source) return source;
    const destination = await this.resolveSide(request.destination, "destination");
    if ("ok" in destination) return destination;

    if (source.identity === destination.identity) {
      const overlap = rootOverlap(source.root, destination.root);
      if (overlap === "same") {
        return { ok: false, reason: "same-folder", message: "Source and destination are the same folder." };
      }
      if (overlap === "nested") {
        return {
          ok: false,
          reason: "overlapping-folders",
          message: "One folder is inside the other. Choose two folders that do not contain each other.",
        };
      }
    }

    const comparison: Comparison = {
      id: randomUUID(),
      request: { source: { ...request.source }, destination: { ...request.destination } },
      status: "scanning",
      controller: new AbortController(),
      source: { resolved: source, limiter: this.limiter(source) },
      destination: { resolved: destination, limiter: this.limiter(destination) },
      entries: [],
      counts: Object.fromEntries(CLASSIFICATIONS.map((c) => [c, 0])) as Record<ComparisonClassification, number>,
      examined: 0,
      excludedStaging: { source: 0, destination: 0 },
      timePrecisionMs: 1,
      lastProgressAt: 0,
    };

    const roots = await Promise.all(
      (["source", "destination"] as const).map(async (role) => {
        const side = comparison[role];
        try {
          const stat = await side.limiter.run(comparison.controller.signal, () =>
            side.resolved.endpoint.statOrNull(side.resolved.root),
          );
          if (stat?.isDir && !stat.isSymlink) return null;
          if (stat?.isSymlink) return `The ${role} folder is a symbolic link. Open the folder it points to instead.`;
          return stat ? `The ${role} is not a folder.` : `The ${role} folder does not exist.`;
        } catch (err) {
          return `The ${role} folder could not be read: ${errorMessage(err)}`;
        }
      }),
    );
    const rootProblem = roots.findIndex((problem) => problem !== null);
    if (rootProblem !== -1) {
      return {
        ok: false,
        reason: "root-unavailable",
        message: roots[rootProblem]!,
        side: rootProblem === 0 ? "source" : "destination",
      };
    }

    this.comparisons.set(comparison.id, comparison);
    void this.scan(comparison);
    return { ok: true, summary: this.summarize(comparison) };
  }

  private async scan(comparison: Comparison): Promise<void> {
    try {
      const root = await Promise.all([this.list(comparison, "source", ""), this.list(comparison, "destination", "")]);
      const failed = root.find((listing): listing is Extract<Listing, { ok: false }> => !listing.ok);
      if (failed) throw new Error(failed.message);
      await this.merge(comparison, "", root[0], root[1]);
      this.finish(comparison, "complete");
    } catch (err) {
      this.finish(comparison, "failed", errorMessage(err));
    }
  }

  /** Move a scanning comparison to a final status. Later results are ignored. */
  private finish(comparison: Comparison, status: Exclude<ComparisonStatus, "scanning">, error?: string): void {
    if (comparison.status !== "scanning") return;
    comparison.status = status;
    if (error) comparison.error = error;
    comparison.controller.abort();
    this.options.onProgress?.(this.summarize(comparison));
  }

  private live(comparison: Comparison): boolean {
    return comparison.status === "scanning" && !comparison.controller.signal.aborted;
  }

  private async list(comparison: Comparison, role: "source" | "destination", rel: string): Promise<Listing> {
    const side = comparison[role];
    const path = rel === "" ? side.resolved.root : joinPath(side.resolved.root, rel);
    for (let attempt = 0; ; attempt++) {
      try {
        const entries = await side.limiter.run(comparison.controller.signal, () => side.resolved.endpoint.listEntries(path));
        return { ok: true, entries };
      } catch (err) {
        if (comparison.controller.signal.aborted) throw abortError();
        const reason = comparisonErrorReason(err);
        // A folder that changed under one listing usually lists cleanly a moment later.
        if (reason === "changed-during-scan" && attempt === 0) continue;
        return { ok: false, reason, message: errorMessage(err) };
      }
    }
  }

  private emit(comparison: Comparison, row: Omit<ComparisonEntry, "id">): void {
    if (!this.live(comparison)) throw abortError();
    const entry: ComparisonEntry = { id: comparison.entries.length, ...row };
    comparison.entries.push(entry);
    comparison.counts[entry.classification]++;
    const now = Date.now();
    if (now - comparison.lastProgressAt >= this.progressIntervalMs) {
      comparison.lastProgressAt = now;
      this.options.onProgress?.(this.summarize(comparison));
    }
  }

  /** Classify the children of `rel` from both listings and descend into folders. */
  private async merge(comparison: Comparison, rel: string, sourceList: Listing, destList: Listing): Promise<void> {
    const pairs = new Map<string, Pair>();
    const destNameProblem = pathLibFor(comparison.request.destination.ref).nameProblem;
    for (const [role, listing] of [
      ["source", sourceList],
      ["destination", destList],
    ] as const) {
      if (!listing.ok) continue;
      for (const { name, stat } of listing.entries) {
        if (isSelfOrParent(name)) continue;
        comparison.examined++;
        if (isStagingName(name)) {
          comparison.excludedStaging[role]++;
          continue;
        }
        const pair = pairs.get(name) ?? {};
        pair[role] = stat;
        const problem = isValidEntryName(name) ? destNameProblem(name) : "This name cannot be copied safely.";
        if (problem) pair.invalid = problem;
        pairs.set(name, pair);
      }
    }

    const byFold = new Map<string, string[]>();
    for (const name of pairs.keys()) {
      const key = foldKey(name);
      byFold.set(key, [...(byFold.get(key) ?? []), name]);
    }

    const folders: Promise<void>[] = [];
    try {
      this.classify(comparison, rel, pairs, byFold, folders);
    } finally {
      // Promise.all also observes the siblings of a rejection, so none goes unhandled.
      await Promise.all(folders);
    }
  }

  private classify(
    comparison: Comparison,
    rel: string,
    pairs: Map<string, Pair>,
    byFold: Map<string, string[]>,
    folders: Promise<void>[],
  ): void {
    for (const [name, pair] of pairs) {
      const relPath = joinRel(rel, name);
      const source = pair.source ? observe(pair.source, comparison.source.resolved.listingPrecisionMs) : null;
      const destination = pair.destination
        ? observe(pair.destination, comparison.destination.resolved.listingPrecisionMs)
        : null;
      const unknown = (reason: ComparisonUnknownReason, message: string): void =>
        this.emit(comparison, { relPath, classification: "unknown", source, destination, reason, message });

      if (pair.invalid) {
        unknown("invalid-name", pair.invalid);
        continue;
      }
      if ((byFold.get(foldKey(name))?.length ?? 0) > 1) {
        unknown("name-collision", "Another name here differs only by letter case or Unicode form.");
        continue;
      }
      if (source?.kind === "symlink" || destination?.kind === "symlink") {
        this.emit(comparison, { relPath, classification: "symlink", source, destination });
        continue;
      }
      if (source?.kind === "special" || destination?.kind === "special") {
        unknown("special-file", "Devices, sockets, and pipes are not compared.");
        continue;
      }
      if (source && destination && (source.kind === "dir") !== (destination.kind === "dir")) {
        this.emit(comparison, { relPath, classification: "type-conflict", source, destination });
        continue;
      }
      if (!source) {
        // Destination-only folders are not descended: nothing below them can be copied.
        this.emit(comparison, { relPath, classification: "destination-only", source, destination });
        continue;
      }
      if (source.kind === "dir") {
        folders.push(this.folder(comparison, relPath, source, destination));
        continue;
      }
      if (!destination) {
        this.emit(comparison, { relPath, classification: "source-only", source, destination });
        continue;
      }
      folders.push(this.files(comparison, relPath, source, destination));
    }
  }

  /** List a folder on each side that has it; an unreadable side makes the folder unknown, never absent. */
  private async folder(
    comparison: Comparison,
    relPath: string,
    source: ComparisonObservation,
    destination: ComparisonObservation | null,
  ): Promise<void> {
    const empty: Listing = { ok: true, entries: [] };
    const [sourceList, destList] = await Promise.all([
      this.list(comparison, "source", relPath),
      destination ? this.list(comparison, "destination", relPath) : Promise.resolve(empty),
    ]);
    const failed = !sourceList.ok ? sourceList : !destList.ok ? destList : null;
    if (failed) {
      const where = !sourceList.ok ? "source" : "destination";
      this.emit(comparison, {
        relPath,
        classification: "unknown",
        source,
        destination,
        reason: failed.reason,
        message: `The ${where} folder could not be read: ${failed.message}`,
      });
      return;
    }
    this.emit(comparison, {
      relPath,
      classification: destination ? "matched-directory" : "source-only",
      source,
      destination,
    });
    await this.merge(comparison, relPath, sourceList, destList);
  }

  /** Compare two regular files, refining coarse listing times where the adapter can. */
  private async files(
    comparison: Comparison,
    relPath: string,
    source: ComparisonObservation,
    destination: ComparisonObservation,
  ): Promise<void> {
    let refined: [ComparisonObservation, ComparisonObservation];
    try {
      refined = await Promise.all([
        source.size === destination.size ? this.refine(comparison, "source", relPath, source) : source,
        source.size === destination.size ? this.refine(comparison, "destination", relPath, destination) : destination,
      ]);
    } catch (err) {
      if (comparison.controller.signal.aborted) throw abortError();
      this.emit(comparison, {
        relPath,
        classification: "unknown",
        source,
        destination,
        reason: comparisonErrorReason(err),
        message: errorMessage(err),
      });
      return;
    }
    const [s, d] = refined;
    const verdict = compareFiles(s, d);
    // Times only decide the verdict for equal sizes.
    if (s.size === d.size) {
      comparison.timePrecisionMs = Math.max(comparison.timePrecisionMs, s.timePrecisionMs, d.timePrecisionMs);
    }
    this.emit(comparison, {
      relPath,
      classification: verdict.classification,
      source: s,
      destination: d,
      ...(verdict.reason ? { reason: verdict.reason, message: "A modification time is missing, so equality is unknown." } : {}),
    });
  }

  private async refine(
    comparison: Comparison,
    role: "source" | "destination",
    relPath: string,
    observation: ComparisonObservation,
  ): Promise<ComparisonObservation> {
    const side = comparison[role].resolved;
    const fileVersion = side.endpoint.fileVersion?.bind(side.endpoint);
    if (!side.preciseVersions || !fileVersion || observation.timePrecisionMs <= SECOND_MS) return observation;
    const version = await comparison[role].limiter.run(comparison.controller.signal, () =>
      fileVersion(joinPath(side.root, relPath)),
    );
    const mtimeMs = Number.isFinite(version.mtimeMs) && version.mtimeMs > 0 ? version.mtimeMs : null;
    return { ...observation, size: version.size, mtimeMs, timePrecisionMs: SECOND_MS };
  }

  private mustGet(comparisonId: string): Comparison {
    const comparison = this.comparisons.get(comparisonId);
    if (!comparison) throw new UnknownComparisonError();
    return comparison;
  }

  private summarize(comparison: Comparison): ComparisonSummary {
    return {
      comparisonId: comparison.id,
      status: comparison.status,
      executable: comparison.status === "complete",
      examined: comparison.examined,
      total: comparison.entries.length,
      counts: { ...comparison.counts },
      excludedStaging: { ...comparison.excludedStaging },
      includesHidden: true,
      followsSymlinks: false,
      timePrecisionMs: comparison.timePrecisionMs,
      ...(comparison.error ? { error: comparison.error } : {}),
    };
  }

  summary(comparisonId: string): ComparisonSummary {
    return this.summarize(this.mustGet(comparisonId));
  }

  /** Rows in discovery order. Ids equal positions, so pages stay stable while scanning. */
  page(comparisonId: string, offset: number, limit: number): ComparisonPage {
    const comparison = this.mustGet(comparisonId);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const count = Math.min(MAX_PAGE, Math.max(0, Math.floor(Number(limit) || 0)));
    return {
      comparisonId,
      status: comparison.status,
      offset: start,
      total: comparison.entries.length,
      entries: comparison.entries.slice(start, start + count),
    };
  }

  /** Stop a scan. Queued reads are dropped and late results discarded; it never becomes executable. */
  cancel(comparisonId: string): ComparisonSummary {
    const comparison = this.mustGet(comparisonId);
    this.finish(comparison, "canceled", "The comparison was canceled before it finished.");
    return this.summarize(comparison);
  }

  /**
   * Copy the selected rows of a finished comparison, once. The id is used up
   * before anything else happens, so a second click or a stale dialog cannot
   * start a second copy. Paths come only from this comparison's own rows, and
   * both roots are resolved and checked for overlap again before queueing.
   */
  async execute(request: ComparisonExecuteRequest, enqueue: (copy: PreparedCopy) => string): Promise<ComparisonExecuteResult> {
    const comparison = typeof request?.comparisonId === "string" ? this.comparisons.get(request.comparisonId) : undefined;
    if (!comparison) {
      return { ok: false, message: "This comparison has already been used or no longer exists. Compare the folders again." };
    }
    this.comparisons.delete(comparison.id);
    if (comparison.status !== "complete") {
      this.finish(comparison, "canceled");
      return { ok: false, message: comparison.error ?? "This comparison did not finish, so nothing can be copied from it." };
    }
    const refuse = (message: string): ComparisonExecuteResult => ({ ok: false, message });
    const direction = request.direction as Partial<ComparisonRequest> | undefined;
    if (
      !sameSide(comparison.request.source, direction?.source) ||
      !sameSide(comparison.request.destination, direction?.destination)
    ) {
      return refuse("The copy direction does not match this comparison. Compare the folders again.");
    }
    if (!Array.isArray(request.rowIds) || !request.rowIds.every((id) => Number.isInteger(id))) {
      return refuse("The selection does not match this comparison. Compare the folders again.");
    }
    const planned = planComparisonCopy(comparison.entries, request.rowIds);
    if (!planned.ok) return refuse(planned.message);
    const { plan } = planned;
    if (plan.files.length === 0 && plan.foldersCreated === 0) return refuse("Nothing was selected to copy.");

    const source = await this.resolveSide(comparison.request.source, "source");
    if ("ok" in source) return refuse(source.message);
    const destination = await this.resolveSide(comparison.request.destination, "destination");
    if ("ok" in destination) return refuse(destination.message);
    const recorded = [comparison.source.resolved, comparison.destination.resolved];
    if (
      source.root !== recorded[0].root ||
      destination.root !== recorded[1].root ||
      source.identity !== recorded[0].identity ||
      destination.identity !== recorded[1].identity
    ) {
      return refuse("A folder now resolves to a different place than when it was compared. Compare the folders again.");
    }
    if (source.identity === destination.identity && rootOverlap(source.root, destination.root)) {
      return refuse("Source and destination are the same folder or contain each other, so nothing was copied.");
    }

    try {
      const jobId = enqueue({
        from: comparison.request.source.ref,
        to: comparison.request.destination.ref,
        sourceRoot: source.root,
        destRoot: destination.root,
        dirs: plan.dirs,
        files: plan.files,
      });
      return {
        ok: true,
        jobId,
        filesCreated: plan.filesCreated,
        filesReplaced: plan.filesReplaced,
        foldersCreated: plan.foldersCreated,
        totalBytes: plan.totalBytes,
      };
    } catch (err) {
      return refuse(errorMessage(err));
    }
  }

  /** Forget a comparison and its rows. */
  release(comparisonId: string): void {
    const comparison = this.comparisons.get(comparisonId);
    if (!comparison) return;
    this.finish(comparison, "canceled");
    this.comparisons.delete(comparisonId);
  }

  /** A dropped session invalidates every comparison that read from it, finished or not. */
  handleSessionStatus(event: SessionStatusEvent): void {
    if (event.status !== "disconnected" && event.status !== "reconnecting") return;
    for (const comparison of this.comparisons.values()) {
      const uses = [comparison.source, comparison.destination].some((s) => s.resolved.sessionId === event.sessionId);
      if (!uses || comparison.status === "canceled" || comparison.status === "failed") continue;
      const error = "The connection dropped, so this comparison can no longer be used. Compare the folders again.";
      if (comparison.status === "scanning") {
        this.finish(comparison, "disconnected", error);
      } else if (comparison.status === "complete") {
        comparison.status = "disconnected";
        comparison.error = error;
        this.options.onProgress?.(this.summarize(comparison));
      }
    }
    if (event.status === "disconnected") this.limiters.delete(`session:${event.sessionId}`);
  }
}

function sameSide(a: ComparisonSide, b: ComparisonSide | undefined): boolean {
  if (!b || typeof b.path !== "string" || a.path !== b.path || a.ref.kind !== b.ref?.kind) return false;
  return a.ref.kind === "local" || (b.ref.kind === "sftp" && a.ref.sessionId === b.ref.sessionId);
}

function checkRequestShape(request: ComparisonRequest): ComparisonRefusal | null {
  for (const role of ["source", "destination"] as const) {
    const side = (request as Partial<ComparisonRequest> | null)?.[role];
    const ref = side?.ref as { kind?: unknown; sessionId?: unknown } | undefined;
    const valid =
      typeof side?.path === "string" && (ref?.kind === "local" || (ref?.kind === "sftp" && typeof ref.sessionId === "string"));
    if (!valid) return { ok: false, reason: "invalid-path", message: `The ${role} folder is not valid.`, side: role };
  }
  return null;
}

/** Resolve pane sides against live sessions using the transfer adapters. */
export function sessionSideResolver(
  sessions: SessionManager,
  realpath: (path: string) => Promise<string> = (path) => fs.realpath(path),
): ComparisonSideResolver {
  return async (side, role) => {
    const lib = pathLibFor(side.ref);
    const root = normalizeComparisonRoot(side.path, lib);
    if (!root) {
      return { ok: false, reason: "invalid-path", message: `The ${role} folder path is not valid.`, side: role };
    }
    if (side.ref.kind === "local") {
      // The real path catches aliases such as /tmp and /private/tmp, and makes a
      // symlinked pane folder scannable without following links below it.
      let canonical = root;
      try {
        canonical = normalizeComparisonRoot(await realpath(root), lib) ?? root;
      } catch {
        // The root stat that follows reports a missing folder.
      }
      return {
        endpoint: makeEndpoint(sessions, { kind: "local" }),
        root: canonical,
        identity: "local",
        limiterKey: "local",
        concurrency: LOCAL_CONCURRENCY,
        listingPrecisionMs: 1,
        preciseVersions: false,
      };
    }
    const { sessionId } = side.ref;
    let protocol: ConnectionProtocol;
    let host: string;
    try {
      if (sessions.status(sessionId) !== "connected") throw new Error("not connected");
      protocol = sessions.protocol(sessionId);
      host = sessions.host(sessionId);
    } catch {
      return { ok: false, reason: "not-connected", message: `The ${role} connection is not connected.`, side: role };
    }
    const unsupported = comparisonUnsupportedReason(protocol);
    if (unsupported) return { ok: false, reason: "unsupported-protocol", message: unsupported, side: role, protocol };
    const ftp = protocol !== "sftp" && protocol !== "scp";
    return {
      endpoint: makeEndpoint(sessions, side.ref),
      root,
      // Same host means possibly the same files, whatever the user, port, or
      // protocol. Treating aliases as one filesystem refuses rather than guesses.
      identity: `host:${host.toLowerCase()}`,
      limiterKey: `session:${sessionId}`,
      concurrency: 1,
      listingPrecisionMs: ftp ? FTP_LISTING_PRECISION_MS : SECOND_MS,
      preciseVersions: ftp,
      sessionId,
    };
  };
}
