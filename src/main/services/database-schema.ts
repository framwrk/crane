import type Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS favorites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'sftp',
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  secret_stored INTEGER NOT NULL DEFAULT 0,
  private_key_path TEXT,
  tls_reject_unauthorized INTEGER NOT NULL DEFAULT 1,
  remote_path TEXT,
  local_path TEXT,
  note TEXT,
  color_label TEXT,
  custom_color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  s3_endpoint TEXT,
  s3_region TEXT,
  s3_bucket TEXT,
  s3_force_path_style INTEGER NOT NULL DEFAULT 0,
  s3_preset TEXT,
  smb_share TEXT,
  smb_domain TEXT,
  webdav_root TEXT
);
CREATE TABLE IF NOT EXISTS host_keys (
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  key_type TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (host, port, key_type)
);
CREATE TABLE IF NOT EXISTS transfer_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  favorite_id TEXT,
  direction TEXT NOT NULL,
  source TEXT NOT NULL,
  dest TEXT NOT NULL,
  bytes INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS preferences (
  key TEXT PRIMARY KEY,
  value TEXT
);
-- favorite_id is deliberately not a foreign key: deleting a favorite leaves
-- its bookmarks in place, shown as unavailable until removed or reassigned.
-- endpoint is a JSON ConnectionIdentity snapshot and never holds a secret.
CREATE TABLE IF NOT EXISTS location_bookmarks (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  location TEXT NOT NULL,
  path TEXT NOT NULL,
  favorite_id TEXT,
  endpoint TEXT,
  s3_key_prefix TEXT,
  sort_order INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (
    (location = 'local' AND favorite_id IS NULL AND endpoint IS NULL AND s3_key_prefix IS NULL)
    OR (location = 'remote' AND favorite_id IS NOT NULL AND endpoint IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS location_bookmarks_target
  ON location_bookmarks (location, IFNULL(favorite_id, ''), path);
-- Transfer recovery journal. Each job row carries record_version so a build
-- can refuse records written by a newer one. Endpoints are JSON
-- JournalEndpoint values (local, or a favorite id plus a non-secret identity
-- snapshot) and never hold a secret, auth data, or a live session id.
-- Files are deleted with their job by the journal service, not by a foreign
-- key, since foreign key enforcement is off for this connection.
CREATE TABLE IF NOT EXISTS transfer_jobs (
  id TEXT PRIMARY KEY,
  record_version INTEGER NOT NULL,
  state TEXT NOT NULL,
  operation TEXT NOT NULL,
  source_endpoint TEXT NOT NULL,
  dest_endpoint TEXT NOT NULL,
  source_base TEXT NOT NULL,
  dest_dir TEXT NOT NULL,
  names TEXT NOT NULL,
  options TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transfer_job_files (
  job_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  size INTEGER,
  mtime_ms INTEGER,
  final_path TEXT,
  staging_path TEXT,
  expected_digest TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, rel_path)
);
`;

/** Apply the schema and migrations to an open database. */
export function initializeDatabase(db: Database.Database): void {
  db.exec(SCHEMA);
  migrateHostKeys(db);
  const favoriteColumns = new Set(
    (db.prepare("PRAGMA table_info(favorites)").all() as { name: string }[]).map((column) => column.name),
  );
  const favoriteMigrations: { column: string; definition: string }[] = [
    { column: "tls_reject_unauthorized", definition: "INTEGER NOT NULL DEFAULT 1" },
    { column: "s3_endpoint", definition: "TEXT" },
    { column: "s3_region", definition: "TEXT" },
    { column: "s3_bucket", definition: "TEXT" },
    { column: "s3_force_path_style", definition: "INTEGER NOT NULL DEFAULT 0" },
    { column: "s3_preset", definition: "TEXT" },
    { column: "smb_share", definition: "TEXT" },
    { column: "smb_domain", definition: "TEXT" },
    { column: "webdav_root", definition: "TEXT" },
    { column: "custom_color", definition: "TEXT" },
    { column: "hidden_from_agents", definition: "INTEGER NOT NULL DEFAULT 0" },
  ];
  for (const { column, definition } of favoriteMigrations) {
    if (!favoriteColumns.has(column)) {
      db.exec(`ALTER TABLE favorites ADD COLUMN ${column} ${definition}`);
    }
  }
}

/**
 * Host keys used to be keyed by (host, port), which made a second key type look
 * like a changed fingerprint. SQLite cannot change a primary key in place, so
 * rebuild the table and copy the rows across.
 */
function migrateHostKeys(db: Database.Database): void {
  const primaryKey = (db.prepare("PRAGMA table_info(host_keys)").all() as { name: string; pk: number }[])
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
  if (primaryKey.join(",") === "host,port,key_type") return;
  db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS host_keys_new;
      CREATE TABLE host_keys_new (
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        key_type TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (host, port, key_type)
      );
      INSERT INTO host_keys_new (host, port, key_type, fingerprint, first_seen_at, last_seen_at)
        SELECT host, port, key_type, fingerprint, first_seen_at, last_seen_at FROM host_keys;
      DROP TABLE host_keys;
      ALTER TABLE host_keys_new RENAME TO host_keys;
    `);
  })();
}
