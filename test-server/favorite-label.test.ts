import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import Database from "better-sqlite3";
import type { FavoriteInput } from "../src/shared/favorite/favorite.types";
import { normalizeHexColor } from "../src/shared/favorite/favorite.utils";

test("normalizeHexColor accepts 3 or 6 digits, optional #, any case", () => {
  for (const value of ["f80", "#F80", "#FF8800", "ff8800", " FF8800 "]) {
    expect(normalizeHexColor(value)).toBe("#ff8800");
  }
});

test("normalizeHexColor rejects anything else", () => {
  for (const value of ["#GG12", "12", "#12345", "#ff880000", "", "rgb(1,2,3)", null, undefined]) {
    expect(normalizeHexColor(value)).toBeNull();
  }
});

let db: Database.Database;
let store: typeof import("../src/main/services/favorite-store.service");

beforeAll(async () => {
  db = new Database(":memory:");
  // The favorites table as it was before custom_color, holding labelled rows.
  db.exec(`
    CREATE TABLE favorites (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'sftp', host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL, auth_method TEXT NOT NULL,
      secret_stored INTEGER NOT NULL DEFAULT 0, private_key_path TEXT,
      tls_reject_unauthorized INTEGER NOT NULL DEFAULT 1, remote_path TEXT, local_path TEXT, note TEXT,
      color_label TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used_at INTEGER,
      s3_endpoint TEXT, s3_region TEXT, s3_bucket TEXT, s3_force_path_style INTEGER NOT NULL DEFAULT 0,
      smb_share TEXT, smb_domain TEXT, webdav_root TEXT
    );
    INSERT INTO favorites (id, name, host, username, auth_method, color_label, created_at)
    VALUES ('old-red', 'Red one', 'red.example.com', 'crane', 'password', 'red', 1),
           ('old-none', 'Plain one', 'plain.example.com', 'crane', 'password', 'none', 2);
  `);
  const { initializeDatabase } = await import("../src/main/services/database-schema");
  initializeDatabase(db);
  mock.module("../src/main/services/database", () => ({ getDb: () => db }));
  mock.module("../src/main/services/secrets", () => ({
    storeSecret: () => {},
    readSecret: () => null,
    deleteSecret: () => {},
  }));
  store = await import("../src/main/services/favorite-store.service");
});

afterAll(() => {
  db.close();
  mock.restore();
});

function input(overrides: Partial<FavoriteInput> = {}): FavoriteInput {
  return {
    name: "Example",
    protocol: "sftp",
    host: "example.com",
    port: 22,
    username: "crane",
    authMethod: "password",
    colorLabel: "none",
    ...overrides,
  };
}

test("the migration adds custom_color and leaves existing labels alone", () => {
  const columns = (db.prepare("PRAGMA table_info(favorites)").all() as { name: string }[]).map((c) => c.name);
  expect(columns).toContain("custom_color");

  const favorites = store.listFavorites();
  expect(favorites.find((f) => f.id === "old-red")).toMatchObject({ colorLabel: "red" });
  expect(favorites.find((f) => f.id === "old-none")).toMatchObject({ colorLabel: "none" });
  expect(favorites.find((f) => f.id === "old-red")?.customColor).toBeUndefined();
});

test("two favorites keep two different custom colors, and a preset keeps the remembered one", () => {
  const teal = store.saveFavorite(input({ name: "Teal", colorLabel: "custom", customColor: "#3fa7c2" }));
  const orange = store.saveFavorite(input({ name: "Orange", colorLabel: "custom", customColor: "#FF8800" }));

  expect(teal.customColor).toBe("#3fa7c2");
  expect(orange.customColor).toBe("#ff8800");
  expect(store.listFavorites().filter((f) => f.colorLabel === "custom")).toHaveLength(2);

  // Switching to a preset without sending a custom color keeps the remembered one.
  const preset = store.saveFavorite(input({ id: teal.id, name: "Teal", colorLabel: "red" }));
  expect(preset.colorLabel).toBe("red");
  expect(preset.customColor).toBe("#3fa7c2");

  // One click back on the custom label restores that same colour.
  const back = store.saveFavorite(input({ id: teal.id, name: "Teal", colorLabel: "custom" }));
  expect(back.customColor).toBe("#3fa7c2");
});

test("a custom label needs a colour, and values are validated and normalized", () => {
  expect(() => store.saveFavorite(input({ colorLabel: "custom" }))).toThrow("custom color");
  expect(() => store.saveFavorite(input({ colorLabel: "custom", customColor: "#GG12" }))).toThrow("Invalid custom color");
  expect(() => store.saveFavorite(input({ colorLabel: "chartreuse" as never }))).toThrow("Unknown label color");

  const saved = store.saveFavorite(input({ name: "Upper", colorLabel: "custom", customColor: "#00FF88" }));
  expect(saved.customColor).toBe("#00ff88");
  const stored = db.prepare("SELECT custom_color FROM favorites WHERE id = ?").get(saved.id) as { custom_color: string };
  expect(stored.custom_color).toBe("#00ff88");

  for (const bad of ["#GG12", "#12345", "ff880000"]) {
    expect(() => store.saveFavorite(input({ id: saved.id, colorLabel: "custom", customColor: bad }))).toThrow(
      "Invalid custom color",
    );
  }
});

test("unknown labels and custom rows without a usable colour read as none", () => {
  db.exec(`
    INSERT INTO favorites (id, name, host, username, auth_method, color_label, custom_color, created_at)
    VALUES ('future-label', 'Future', 'f.example.com', 'crane', 'password', 'teal', NULL, 3),
           ('custom-null', 'Null colour', 'n.example.com', 'crane', 'password', 'custom', NULL, 4),
           ('custom-bad', 'Bad colour', 'b.example.com', 'crane', 'password', 'custom', '#12', 5);
  `);
  const favorites = store.listFavorites();
  for (const id of ["future-label", "custom-null", "custom-bad"]) {
    expect(favorites.find((f) => f.id === id)).toMatchObject({ colorLabel: "none" });
  }
});

test("an older build's save keeps the custom colour it does not know about", () => {
  const saved = store.saveFavorite(input({ name: "Downgrade", colorLabel: "custom", customColor: "#112233" }));
  // The 7398d56 store's UPDATE names columns explicitly and never mentions custom_color.
  db.prepare(
    `UPDATE favorites SET name=?, protocol=?, host=?, port=?, username=?, auth_method=?,
       secret_stored=?, private_key_path=?, tls_reject_unauthorized=?, remote_path=?, local_path=?,
       note=?, color_label=?, s3_endpoint=?, s3_region=?, s3_bucket=?, s3_force_path_style=?,
       s3_preset=?, smb_share=?, smb_domain=?, webdav_root=?
     WHERE id=?`,
  ).run(
    "Downgrade",
    "sftp",
    "example.com",
    22,
    "crane",
    "password",
    0,
    null,
    1,
    null,
    null,
    null,
    "custom",
    null,
    null,
    null,
    0,
    null,
    null,
    null,
    null,
    saved.id,
  );
  const reread = store.getFavorite(saved.id);
  expect(reread).toMatchObject({ colorLabel: "custom", customColor: "#112233" });
});
