import { expect, test } from "bun:test";
import { APPEARANCE_SETTINGS_KEYWORDS } from "../src/renderer/src/lib/settings-search.constants";
import { matchesSettingsSearch } from "../src/renderer/src/lib/settings-search.utils";

test("Appearance matches the notification-corner setting terms", () => {
  for (const term of ["transfer panel", "position", "corner", "notification", "toast", "notification corner"]) {
    expect(matchesSettingsSearch("Appearance", APPEARANCE_SETTINGS_KEYWORDS, term)).toBe(true);
  }
});

test("the full label is indexed and unrelated tabs still miss", () => {
  expect(matchesSettingsSearch("Appearance", APPEARANCE_SETTINGS_KEYWORDS, "  Notification Corner  ")).toBe(true);
  expect(matchesSettingsSearch("General", undefined, "notification corner")).toBe(false);
  expect(matchesSettingsSearch("Appearance", APPEARANCE_SETTINGS_KEYWORDS, "keybindings")).toBe(false);
});
