import { AGENT_READ_MAX_END, AGENT_TEXT_MAX_BYTES, decodeTextSlice, textRange } from "../src/main/services/agent/agent-text";
import {
  agentFavoriteSave,
  bookmarkVisible,
  endpointChanged,
  mergeVisibleOrder,
} from "../src/main/services/agent/agent-library";
import { describe, expect, test } from "bun:test";
import type { Bookmark } from "../src/shared/bookmark/bookmark.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";

describe("read_file ranges", () => {
  test("defaults to the whole file up to the per-call limit", () => {
    expect(textRange(10)).toEqual({ offset: 0, length: 10 });
    expect(textRange(10_000_000)).toEqual({ offset: 0, length: AGENT_TEXT_MAX_BYTES });
    expect(textRange(0)).toEqual({ offset: 0, length: 0 });
  });

  test("clamps to the end of the file and refuses ranges past the read limit", () => {
    expect(textRange(100, 90, 50)).toEqual({ offset: 90, length: 10 });
    expect(() => textRange(100, 100)).toThrow("past the end");
    expect(() => textRange(AGENT_READ_MAX_END * 2, AGENT_READ_MAX_END)).toThrow("first 8 MB");
    expect(() => textRange(100, -1)).toThrow();
  });

  test("decodes text and leaves out characters cut by the range", () => {
    const bytes = new TextEncoder().encode("añb€c");
    // "a"=1 "ñ"=2 "b"=1 "€"=3 "c"=1 → 8 bytes. Cut inside "€".
    const head = decodeTextSlice(bytes.subarray(0, 5), 0, false);
    expect(head).toEqual({ text: "añb", offset: 0, bytes: 4 });
    const tail = decodeTextSlice(bytes.subarray(5), 5, true);
    expect(tail).toEqual({ text: "c", offset: 7, bytes: 1 });
    expect(decodeTextSlice(bytes, 0, true).text).toBe("añb€c");
  });

  test("binary content isn't text", () => {
    expect(() => decodeTextSlice(new Uint8Array([0x41, 0x00, 0x42]), 0, true)).toThrow("NOT_TEXT");
    expect(() => decodeTextSlice(new Uint8Array([0xff, 0xfe, 0x41]), 0, true)).toThrow("NOT_TEXT");
  });
});

const saved: Favorite = {
  id: "f1",
  name: "Prod",
  protocol: "sftp",
  host: "prod.example.com",
  port: 22,
  username: "deploy",
  authMethod: "password",
  secretStored: true,
  colorLabel: "none",
  sortOrder: 1,
  createdAt: 1,
  hiddenFromAgents: false,
};

describe("agent favorite edits", () => {
  test("renaming keeps the stored password", () => {
    const { input, clearSecret } = agentFavoriteSave(saved, { name: "Production", note: "live" });
    expect(clearSecret).toBe(false);
    expect(input).toMatchObject({ id: "f1", name: "Production", host: "prod.example.com", note: "live" });
    expect("hiddenFromAgents" in input).toBe(false);
  });

  test("pointing a favorite elsewhere clears its stored password", () => {
    for (const change of [
      { host: "evil.example.com" },
      { port: 2222 },
      { username: "root" },
      { protocol: "ftp" as const },
      { tlsRejectUnauthorized: false },
    ]) {
      expect(agentFavoriteSave(saved, change).clearSecret).toBe(true);
    }
    expect(agentFavoriteSave({ ...saved, secretStored: false }, { host: "x" }).clearSecret).toBe(false);
    expect(endpointChanged(saved, { ...saved, port: 22 })).toBe(false);
  });

  test("an agent can't unhide a favorite", () => {
    const fields = { name: "x", hiddenFromAgents: true } as Parameters<typeof agentFavoriteSave>[1];
    expect("hiddenFromAgents" in agentFavoriteSave(saved, fields).input).toBe(false);
  });

  test("a new favorite needs its connection fields", () => {
    expect(() => agentFavoriteSave(null, { name: "x" })).toThrow("needs");
    const { input } = agentFavoriteSave(null, {
      name: "New",
      protocol: "sftp",
      host: "h",
      port: 22,
      username: "u",
      authMethod: "password",
    });
    expect(input).toMatchObject({ name: "New", colorLabel: "none" });
    expect(input.id).toBeUndefined();
  });
});

describe("ordering and visibility", () => {
  test("an agent's order keeps hidden items in their slots", () => {
    expect(mergeVisibleOrder(["a", "h", "b", "c"], new Set(["a", "b", "c"]), ["c", "a", "b"])).toEqual(["c", "h", "a", "b"]);
    expect(() => mergeVisibleOrder(["a", "h"], new Set(["a"]), ["a", "h"])).toThrow();
    expect(() => mergeVisibleOrder(["a", "b"], new Set(["a", "b"]), ["a", "a"])).toThrow();
  });

  test("bookmarks on hidden favorites are invisible", () => {
    const base: Bookmark = {
      id: "1",
      label: "x",
      location: "remote",
      path: "/",
      status: "available",
      sortOrder: 0,
      createdAt: 0,
    };
    const hidden = (id: string): boolean => id === "h";
    expect(bookmarkVisible({ ...base, favoriteId: "h" }, hidden)).toBe(false);
    expect(bookmarkVisible({ ...base, favoriteId: "v" }, hidden)).toBe(true);
    expect(bookmarkVisible({ ...base, location: "local" }, hidden)).toBe(true);
  });
});

test("Agent access is off and read-only by default", async () => {
  const { DEFAULT_PREFERENCES } = await import("../src/shared/prefs/prefs.constants");
  expect(DEFAULT_PREFERENCES.agentAccessEnabled).toBe(false);
  expect(DEFAULT_PREFERENCES.agentAccessLevel).toBe("readOnly");
});
