import { expect, test } from "bun:test";
import { hasPrimaryModifier, platformIdOf } from "../src/shared/platform/platform.utils";

test("names the system from Node and from the browser", () => {
  expect(["darwin", "win32", "linux"].map(platformIdOf)).toEqual(["mac", "windows", "linux"]);
  const agent = (system: string): string => `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Electron/39.8.10`;
  expect(platformIdOf(agent("Macintosh; Intel Mac OS X 10_15_7"))).toBe("mac");
  expect(platformIdOf(agent("Windows NT 10.0; Win64; x64"))).toBe("windows");
  expect(platformIdOf(agent("X11; Linux x86_64"))).toBe("linux");
});

test("the main modifier is ⌘ on macOS and Ctrl elsewhere", () => {
  expect(hasPrimaryModifier({ metaKey: true, ctrlKey: false }, false)).toBe(true);
  expect(hasPrimaryModifier({ metaKey: true, ctrlKey: false }, true)).toBe(false);
  expect(hasPrimaryModifier({ metaKey: false, ctrlKey: true }, true)).toBe(true);
});
