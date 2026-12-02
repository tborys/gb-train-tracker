/**
 * Local SQLite schema (M1, `node:sqlite`). The tables the web app reads use the
 * names and columns of design §5 so the M2 Supabase publisher is a copy, not a
 * remodel. Timestamps are integer milliseconds since the epoch (UTC).
 */
export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- reference data (worker only)
CREATE TABLE IF NOT EXISTS corpus (
  tiploc TEXT, stanox TEXT, crs TEXT, nlc TEXT, name TEXT
);
CREATE INDEX IF NOT EXISTS corpus_tiploc ON corpus(tiploc);
CREATE INDEX IF NOT EXISTS corpus_stanox ON corpus(stanox);

CREATE TABLE IF NOT EXISTS smart (
  td TEXT NOT NULL, from_berth TEXT, to_berth TEXT, stanox TEXT, stanme TEXT,
  platform TEXT, event TEXT, step_type TEXT, offset_s INTEGER
);
CREATE INDEX IF NOT EXISTS smart_step ON smart(td, from_berth, to_berth);
CREATE INDEX IF NOT EXISTS smart_to ON smart(td, to_berth);

CREATE TABLE IF NOT EXISTS naptan (
  tiploc TEXT PRIMARY KEY, crs TEXT, name TEXT, lat REAL, lon REAL
);

CREATE TABLE IF NOT EXISTS bplan_loc (
  tiploc TEXT PRIMARY KEY, name TEXT, stanox TEXT, lat REAL, lon REAL
);
CREATE TABLE IF NOT EXISTS bplan_link (
  from_tiploc TEXT, to_tiploc TEXT, distance_m INTEGER,
  PRIMARY KEY (from_tiploc, to_tiploc)
);

-- TIPLOC -> coordinate table (design §3.5) = the 'location' table of §5
CREATE TABLE IF NOT EXISTS location (
  tiploc TEXT PRIMARY KEY,
  stanox TEXT,
  crs TEXT,
  name TEXT NOT NULL,
  lat REAL,
  lon REAL,
  is_station INTEGER NOT NULL DEFAULT 0,
  coord_source TEXT
);
CREATE INDEX IF NOT EXISTS location_stanox ON location(stanox);
CREATE INDEX IF NOT EXISTS location_crs ON location(crs);

CREATE TABLE IF NOT EXISTS tiploc_path (
  from_tiploc TEXT, to_tiploc TEXT, coords TEXT NOT NULL,
  PRIMARY KEY (from_tiploc, to_tiploc)
);

-- schedule store (SCHEDULE + VSTP)
CREATE TABLE IF NOT EXISTS schedule (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL,
  stp TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  days_runs TEXT NOT NULL,
  bank_holiday TEXT,
  train_status TEXT,
  category TEXT,
  headcode TEXT,
  atoc TEXT,
  source TEXT NOT NULL DEFAULT 'cif',
  power_type TEXT,
  timing_load TEXT,
  UNIQUE (uid, start_date, stp)
);
CREATE INDEX IF NOT EXISTS schedule_uid ON schedule(uid);
CREATE TABLE IF NOT EXISTS schedule_location (
  schedule_id INTEGER NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  tiploc TEXT NOT NULL,
  arr TEXT, dep TEXT, pass TEXT,
  public_arr TEXT, public_dep TEXT,
  platform TEXT,
  PRIMARY KEY (schedule_id, seq)
);

-- what the web app reads (design §5)
CREATE TABLE IF NOT EXISTS service (
  service_id TEXT PRIMARY KEY,
  train_uid TEXT NOT NULL,
  run_date TEXT NOT NULL,
  headcode TEXT,
  trust_train_id TEXT,
  atoc_code TEXT,
  operator_name TEXT,
  train_category TEXT,
  origin_tiploc TEXT,
  destination_tiploc TEXT,
  origin_dep INTEGER,
  dest_arr INTEGER,
  status TEXT NOT NULL,
  delay_min INTEGER,
  last_report_at INTEGER,
  cancelled_at_tiploc TEXT,
  ended_at INTEGER,
  updated_at INTEGER,
  power_type TEXT,
  timing_load TEXT
);
CREATE INDEX IF NOT EXISTS service_headcode ON service(headcode, run_date);
CREATE UNIQUE INDEX IF NOT EXISTS service_trust ON service(trust_train_id) WHERE trust_train_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS service_call (
  service_id TEXT NOT NULL REFERENCES service(service_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  tiploc TEXT NOT NULL,
  platform TEXT,
  is_public INTEGER NOT NULL DEFAULT 1,
  arr_sched INTEGER, dep_sched INTEGER,
  arr_actual INTEGER, dep_actual INTEGER,
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (service_id, seq)
);
CREATE INDEX IF NOT EXISTS service_call_tiploc ON service_call(tiploc, dep_sched);

CREATE TABLE IF NOT EXISTS train_position (
  service_id TEXT PRIMARY KEY REFERENCES service(service_id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  bearing INTEGER NOT NULL,
  method TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  computed_at INTEGER NOT NULL,
  position_text TEXT NOT NULL,
  from_tiploc TEXT,
  to_tiploc TEXT,
  delay_min INTEGER,
  run_ms INTEGER
);

CREATE TABLE IF NOT EXISTS worker_heartbeat (
  component TEXT PRIMARY KEY,
  last_seen INTEGER NOT NULL,
  mode TEXT NOT NULL,
  stats TEXT NOT NULL
);
`;

/**
 * Columns added after a table first shipped. `CREATE TABLE IF NOT EXISTS`
 * leaves an existing table as it is, so these are added on open when missing.
 */
export const ADDED_COLUMNS: ReadonlyArray<{ table: string; column: string; type: string }> = [
  { table: 'schedule', column: 'power_type', type: 'TEXT' },
  { table: 'schedule', column: 'timing_load', type: 'TEXT' },
  { table: 'service', column: 'power_type', type: 'TEXT' },
  { table: 'service', column: 'timing_load', type: 'TEXT' },
  { table: 'train_position', column: 'run_ms', type: 'INTEGER' },
];

/** Minimal shape of node:sqlite's DatabaseSync, so this module needs no runtime import. */
interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** Apply SCHEMA_SQL and add any ADDED_COLUMNS an older database lacks. Idempotent. */
export function applySchema(db: SqlDb): void {
  db.exec(SCHEMA_SQL);
  for (const c of ADDED_COLUMNS) {
    const cols = db.prepare(`SELECT name FROM pragma_table_info('${c.table}')`).all() as Array<{ name: string }>;
    if (!cols.some((x) => x.name === c.column)) db.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.type}`);
  }
}
