/** Keep a Changelog section headings, lowercased. */
export type ChangeKind = "added" | "changed" | "deprecated" | "removed" | "fixed" | "security";

export interface ChangelogSection {
  kind: ChangeKind;
  items: string[];
}

export interface ChangelogRelease {
  version: string;
  /** ISO date from the heading, or null when the heading has none. */
  date: string | null;
  sections: ChangelogSection[];
}

/** Text runs of one changelog item: backtick spans become code. */
export interface InlineSegment {
  text: string;
  code: boolean;
}

/** Release notes the app has not shown since an upgrade, decided by main at launch. */
export interface WhatsNewPending {
  version: string;
  /** Last version whose notes were shown; null when it predates this record. */
  previousVersion: string | null;
}
