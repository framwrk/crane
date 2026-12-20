/**
 * CHANGELOG.md, bundled at build time and parsed once. It ships inside the
 * app, so the installed version's notes work offline and always match the
 * build.
 */
import type { ChangeKind } from "@shared/changelog/changelog.types";
import { parseChangelog } from "@shared/changelog/changelog.utils";
import source from "../../../../CHANGELOG.md?raw";

export const CHANGELOG = parseChangelog(source);

const KIND_LABELS: Record<ChangeKind, string> = {
  added: "Added",
  changed: "Changed",
  deprecated: "Deprecated",
  removed: "Removed",
  fixed: "Fixed",
  security: "Security",
};

export function kindLabel(kind: ChangeKind): string {
  return KIND_LABELS[kind];
}

/** Long local date for a changelog heading's `YYYY-MM-DD`, or null. */
export function releaseDateLabel(date: string | null): string | null {
  if (date === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const value = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return value.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}
