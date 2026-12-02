import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { applySchema, SCHEMA_VERSION } from '@gbtt/shared/db-schema';

/**
 * How long a connection waits for another connection's write lock before
 * SQLITE_BUSY. The worker and `npm run schedule:update` write the same file;
 * both keep their transactions short, so 5 s is plenty. node:sqlite is
 * synchronous, so a longer wait would stall the worker's event loop.
 */
export const BUSY_TIMEOUT_MS = 5000;

/** Open (and create/migrate) the worker's local SQLite store. */
export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // before the schema: creating tables and the meta row already take the write lock
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  applySchema(db);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  return db;
}
