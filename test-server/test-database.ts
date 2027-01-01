import Database from "better-sqlite3";

/**
 * Open a database file for a test without waiting for each commit to reach
 * the disk. Creating the schema alone is several commits, and on a slow disk
 * (GitHub's Windows runners) that pushed tests past their time limit. Only a
 * power cut can lose data this way: what a killed process committed is still
 * there for the next one, so crash and recovery tests prove the same thing.
 */
export function openTestDatabase(file: string): Database.Database {
  const db = new Database(file);
  db.pragma("synchronous = OFF");
  return db;
}
