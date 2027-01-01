import { expect, test } from "bun:test";
import { rememberAvailableUpdate, replayAvailableUpdate } from "../src/main/services/update-replay";
import type { UpdateInfo } from "../src/shared/update/update.types";

const info = (version: string, prerelease = false): UpdateInfo => ({
  version,
  url: `https://github.com/framwrk/crane/releases/tag/v${version}`,
  prerelease,
  downloadUrl: `https://github.com/framwrk/crane/releases/download/v${version}/crane-${version}.dmg`,
  notes: null,
});

const prefs = (
  automaticallyCheckForUpdates = true,
  receivePrereleaseUpdates = false,
): {
  automaticallyCheckForUpdates: boolean;
  receivePrereleaseUpdates: boolean;
} => ({ automaticallyCheckForUpdates, receivePrereleaseUpdates });

test("a reopened window replays the last update only while automatic checks are on", () => {
  const sent: UpdateInfo[] = [];
  replayAvailableUpdate(prefs(), (update) => sent.push(update));
  expect(sent).toEqual([]);

  rememberAvailableUpdate(info("0.12.0"));
  replayAvailableUpdate(prefs(false), (update) => sent.push(update));
  expect(sent).toEqual([]);

  replayAvailableUpdate(prefs(true), (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0")]);

  rememberAvailableUpdate(info("0.13.0"));
  replayAvailableUpdate(prefs(true), (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0"), info("0.13.0")]);
});

test("a stable cached update replays with prerelease updates off", () => {
  const sent: UpdateInfo[] = [];
  rememberAvailableUpdate(info("0.12.0"));
  replayAvailableUpdate(prefs(true, false), (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0")]);
});

test("a beta cached update stops qualifying when prerelease updates are off and is dropped", () => {
  const sent: UpdateInfo[] = [];
  rememberAvailableUpdate(info("0.13.0", true));

  replayAvailableUpdate(prefs(true, false), (update) => sent.push(update));
  expect(sent).toEqual([]);

  // The rejected beta must not replay when the preference is turned back on.
  replayAvailableUpdate(prefs(true, true), (update) => sent.push(update));
  expect(sent).toEqual([]);

  rememberAvailableUpdate(info("0.12.0"));
  replayAvailableUpdate(prefs(true, false), (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0")]);
});
