import type { ComparisonClassification, ComparisonObservation, ComparisonUnknownReason } from "./comparison.types";
import type { ConnectionProtocol } from "../sftp/sftp.types";
import { PART_SUFFIX } from "../transfer/transfer.constants";

/** Protocols whose listing metadata has been checked against the classification rules. */
export const COMPARISON_PROTOCOLS: readonly ConnectionProtocol[] = ["sftp", "scp", "ftp", "ftps", "ftps-implicit"];

const UNSUPPORTED_REASONS: Partial<Record<ConnectionProtocol, string>> = {
  s3: "S3 has no real folders, so Compare Folders is not available for S3 connections yet.",
  smb: "SMB timestamps and name matching have not been checked for comparison yet, so Compare Folders is not available for SMB connections.",
  webdav:
    "WebDAV timestamps and folder semantics have not been checked for comparison yet, so Compare Folders is not available for WebDAV connections.",
  webdavs:
    "WebDAV timestamps and folder semantics have not been checked for comparison yet, so Compare Folders is not available for WebDAV connections.",
};

/** Null when the protocol can be compared; otherwise a reason the UI can show. */
export function comparisonUnsupportedReason(protocol: ConnectionProtocol): string | null {
  if (COMPARISON_PROTOCOLS.includes(protocol)) return null;
  return UNSUPPORTED_REASONS[protocol] ?? `Compare Folders does not support ${protocol} connections.`;
}

/**
 * An absolute root with "." and duplicate or trailing slashes removed. Null for
 * a relative path, a "..", or a control character: those are refused, not resolved.
 */
export function normalizeComparisonRoot(path: string): string | null {
  if (!path.startsWith("/") || /[\0\r\n]/.test(path)) return null;
  const segs: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    segs.push(seg);
  }
  return `/${segs.join("/")}`;
}

/** Key under which two names or paths may be indistinguishable on some destination. */
export function foldKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * How two roots on the same filesystem relate, compared case- and
 * Unicode-insensitively so an alias that may be the same folder is refused.
 */
export function rootOverlap(a: string, b: string): "same" | "nested" | null {
  const ka = foldKey(a);
  const kb = foldKey(b);
  if (ka === kb) return "same";
  const under = (parent: string, child: string): boolean =>
    parent === "/" || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
  return under(ka, kb) || under(kb, ka) ? "nested" : null;
}

/** Listing artefacts that are never real children. */
export function isSelfOrParent(name: string): boolean {
  return name === "." || name === "..";
}

/** True when the name can be one segment of a relative path on every in-scope protocol. */
export function isValidEntryName(name: string): boolean {
  return name.length > 0 && !isSelfOrParent(name) && !/[/\0\r\n]/.test(name);
}

/** Crane's own partial-write staging file, never offered for copying. */
export function isStagingName(name: string): boolean {
  return name.endsWith(PART_SUFFIX);
}

/** Classification of two regular files, with the coarsest precision of both sides. */
export function compareFiles(
  source: ComparisonObservation,
  destination: ComparisonObservation,
): { classification: ComparisonClassification; reason?: ComparisonUnknownReason } {
  if (source.size !== destination.size) return { classification: "changed" };
  if (source.mtimeMs === null || destination.mtimeMs === null) {
    return { classification: "unknown", reason: "missing-timestamp" };
  }
  // Truncate both to the coarser side's granularity. This is the precision the
  // servers report, not a tolerance: any difference within it is unknowable.
  const precision = Math.max(source.timePrecisionMs, destination.timePrecisionMs, 1);
  const same = Math.floor(source.mtimeMs / precision) === Math.floor(destination.mtimeMs / precision);
  return { classification: same ? "same-metadata" : "changed" };
}
