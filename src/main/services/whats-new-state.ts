import { getPreferenceRow, setPreferenceRow } from "./prefs-store";
import type { WhatsNewPending } from "@shared/changelog/changelog.types";
import { decideWhatsNew } from "@shared/changelog/changelog.utils";
import { log } from "./logger";

const LAST_SEEN_KEY = "releaseNotes.lastSeenVersion";
/** Written by every earlier version on its first window close, so it marks an upgrade. */
const EARLIER_STATE_KEY = "window.state";

let pending: WhatsNewPending | null = null;

/** Decide once per launch whether the post-update notes are due. */
export function initWhatsNew(currentVersion: string): void {
  try {
    const decision = decideWhatsNew(
      getPreferenceRow(LAST_SEEN_KEY),
      currentVersion,
      getPreferenceRow(EARLIER_STATE_KEY) !== null,
    );
    pending = decision.pending;
    if (decision.record !== null) setPreferenceRow(LAST_SEEN_KEY, decision.record);
  } catch (err) {
    pending = null;
    log("whats-new state failed", (err as Error).message);
  }
}

export function whatsNewPending(): WhatsNewPending | null {
  return pending;
}

/** The notes were shown; later launches of this version stay quiet. */
export function markWhatsNewSeen(): void {
  if (pending === null) return;
  setPreferenceRow(LAST_SEEN_KEY, pending.version);
  pending = null;
}
