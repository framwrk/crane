import {
  acknowledgeGlassPreferences,
  beginGlassSave,
  clearGlassSaveDrafts,
  createGlassSaveState,
  setGlassDraftValue,
  settleGlassSave,
} from "../src/shared/appearance/glass-save.utils";
import { describe, expect, test } from "bun:test";

describe("liquid glass save bookkeeping", () => {
  test("a failed save reverts to the acknowledged value", () => {
    const state = createGlassSaveState({ strength: 50, color: 0 });
    setGlassDraftValue(state, "color", 25);
    const revision = beginGlassSave(state, "color", 25);
    expect(settleGlassSave(state, "color", revision, 25, "failure")).toEqual({
      clearDraft: true,
      rollback: 0,
    });
    expect(state.drafts.color).toBeNull();
  });

  test("a failed second save reverts to the first acknowledged save", () => {
    const state = createGlassSaveState({ strength: 50, color: 0 });
    const first = beginGlassSave(state, "color", 5);
    const second = beginGlassSave(state, "color", 10);
    expect(settleGlassSave(state, "color", first, 5, "success")).toEqual({
      clearDraft: false,
      rollback: null,
    });
    expect(state.acknowledged.color).toBe(5);
    expect(settleGlassSave(state, "color", second, 10, "failure")).toEqual({
      clearDraft: true,
      rollback: 5,
    });
  });

  test("a broadcast updates what a later failure restores", () => {
    const state = createGlassSaveState({ strength: 50, color: 0 });
    acknowledgeGlassPreferences(state, { strength: 50, color: 15 });
    const revision = beginGlassSave(state, "color", 20);
    expect(settleGlassSave(state, "color", revision, 20, "failure").rollback).toBe(15);
  });

  test("a newer draft makes an old resolution harmless", () => {
    const state = createGlassSaveState({ strength: 50, color: 0 });
    const revision = beginGlassSave(state, "color", 5);
    setGlassDraftValue(state, "color", 8);
    expect(settleGlassSave(state, "color", revision, 5, "success")).toEqual({
      clearDraft: false,
      rollback: null,
    });
    expect(state.drafts.color).toBe(8);
  });

  test("disabling clears both drafts and ignores pending saves", () => {
    const state = createGlassSaveState({ strength: 50, color: 0 });
    const strength = beginGlassSave(state, "strength", 60);
    const color = beginGlassSave(state, "color", 20);
    clearGlassSaveDrafts(state);
    expect(state.drafts).toEqual({ strength: null, color: null });
    expect(settleGlassSave(state, "strength", strength, 60, "success")).toEqual({
      clearDraft: false,
      rollback: null,
    });
    expect(settleGlassSave(state, "color", color, 20, "failure")).toEqual({
      clearDraft: false,
      rollback: null,
    });
  });
});
