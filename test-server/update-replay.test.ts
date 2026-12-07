import { expect, test } from "bun:test";
import { rememberAvailableUpdate, replayAvailableUpdate } from "../src/main/services/update-replay";
import type { UpdateInfo } from "../src/shared/update/update.types";

const info = (version: string): UpdateInfo => ({
  version,
  url: `https://github.com/framwrk/crane/releases/tag/v${version}`,
  prerelease: false,
  dmgUrl: `https://github.com/framwrk/crane/releases/download/v${version}/crane-${version}.dmg`,
});

test("a reopened window replays the last update only while automatic checks are on", () => {
  const sent: UpdateInfo[] = [];
  replayAvailableUpdate(true, (update) => sent.push(update));
  expect(sent).toEqual([]);

  rememberAvailableUpdate(info("0.12.0"));
  replayAvailableUpdate(false, (update) => sent.push(update));
  expect(sent).toEqual([]);

  replayAvailableUpdate(true, (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0")]);

  rememberAvailableUpdate(info("0.13.0"));
  replayAvailableUpdate(true, (update) => sent.push(update));
  expect(sent).toEqual([info("0.12.0"), info("0.13.0")]);
});
