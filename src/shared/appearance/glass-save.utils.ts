/**
 * Save bookkeeping for the two Liquid Glass sliders. A rejected save must show
 * the last acknowledged value, not the value from before an earlier successful
 * save. Revisions make an older save resolution harmless.
 */
export type GlassSaveField = "strength" | "color";

export interface GlassSavePrefs {
  strength: number;
  color: number;
}

export interface GlassSaveState {
  acknowledged: GlassSavePrefs;
  revisions: Record<GlassSaveField, number>;
  drafts: Record<GlassSaveField, number | null>;
}

export interface GlassSaveSettlement {
  clearDraft: boolean;
  rollback: number | null;
}

export function createGlassSaveState(prefs: GlassSavePrefs): GlassSaveState {
  return {
    acknowledged: { ...prefs },
    revisions: { strength: 0, color: 0 },
    drafts: { strength: null, color: null },
  };
}

export function setGlassDraftValue(state: GlassSaveState, field: GlassSaveField, value: number): void {
  state.revisions[field] += 1;
  state.drafts[field] = value;
}

/** Marks a commit and returns the revision its save resolution must match. */
export function beginGlassSave(state: GlassSaveState, field: GlassSaveField, value: number): number {
  state.revisions[field] += 1;
  state.drafts[field] = value;
  return state.revisions[field];
}

/** A broadcast or a successful save is the newest value a failure may restore. */
export function acknowledgeGlassPreferences(state: GlassSaveState, prefs: GlassSavePrefs): void {
  state.acknowledged = { ...prefs };
}

export function clearGlassSaveDrafts(state: GlassSaveState): void {
  state.revisions.strength += 1;
  state.revisions.color += 1;
  state.drafts.strength = null;
  state.drafts.color = null;
}

export function settleGlassSave(
  state: GlassSaveState,
  field: GlassSaveField,
  revision: number,
  value: number,
  outcome: "success" | "failure",
): GlassSaveSettlement {
  if (outcome === "success") state.acknowledged[field] = value;
  if (state.revisions[field] !== revision || state.drafts[field] !== value) {
    return { clearDraft: false, rollback: null };
  }
  state.drafts[field] = null;
  return { clearDraft: true, rollback: outcome === "failure" ? state.acknowledged[field] : null };
}
