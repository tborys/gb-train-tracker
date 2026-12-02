/** Load reference data into SQLite and build the TIPLOC -> coordinate table (design §3.5). */
import type { DatabaseSync } from 'node:sqlite';
import { distanceM } from '@gbtt/shared';
import type { BplanLink, BplanLoc, CorpusRow, NaptanRow, SmartRow } from './parsers.ts';

function tx(db: DatabaseSync, f: () => void) {
  db.exec('BEGIN');
  try {
    f();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function loadCorpus(db: DatabaseSync, rows: CorpusRow[]): number {
  tx(db, () => {
    db.exec('DELETE FROM corpus');
    const ins = db.prepare('INSERT INTO corpus (tiploc, stanox, crs, nlc, name) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) if (r.tiploc || r.stanox) ins.run(r.tiploc ?? null, r.stanox ?? null, r.crs ?? null, r.nlc ?? null, r.name ?? null);
  });
  return rows.length;
}

export function loadSmart(db: DatabaseSync, rows: SmartRow[]): number {
  tx(db, () => {
    db.exec('DELETE FROM smart');
    const ins = db.prepare('INSERT INTO smart (td, from_berth, to_berth, stanox, stanme, platform, event, step_type, offset_s) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.td, r.fromBerth ?? null, r.toBerth ?? null, r.stanox ?? null, r.stanme ?? null, r.platform ?? null, r.event ?? null, r.stepType ?? null, r.offset);
  });
  return rows.length;
}

export function loadNaptan(db: DatabaseSync, rows: NaptanRow[]): number {
  tx(db, () => {
    db.exec('DELETE FROM naptan');
    const ins = db.prepare('INSERT OR REPLACE INTO naptan (tiploc, crs, name, lat, lon) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.tiploc, r.crs ?? null, r.name, r.lat, r.lon);
  });
  return rows.length;
}

export function loadBplan(db: DatabaseSync, locs: BplanLoc[], links: BplanLink[]): number {
  tx(db, () => {
    db.exec('DELETE FROM bplan_loc; DELETE FROM bplan_link;');
    const il = db.prepare('INSERT OR REPLACE INTO bplan_loc (tiploc, name, stanox, lat, lon) VALUES (?, ?, ?, ?, ?)');
    for (const l of locs) il.run(l.tiploc, l.name ?? null, l.stanox ?? null, l.lat ?? null, l.lon ?? null);
    const ik = db.prepare('INSERT OR REPLACE INTO bplan_link (from_tiploc, to_tiploc, distance_m) VALUES (?, ?, ?)');
    for (const k of links) ik.run(k.from, k.to, k.distanceM ?? null);
  });
  return locs.length;
}

/**
 * location = every TIPLOC known from CORPUS, NaPTAN or BPLAN, with STANOX/CRS
 * from CORPUS and coordinates from NaPTAN first, then BPLAN. Station TIPLOCs
 * without their own CRS get their station's (fillStationCrs).
 */
export function buildLocations(db: DatabaseSync): number {
  tx(db, () => {
    db.exec('DELETE FROM location');
    db.exec(`
      INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station, coord_source)
      SELECT t.tiploc,
             (SELECT stanox FROM corpus c WHERE c.tiploc = t.tiploc AND c.stanox IS NOT NULL LIMIT 1),
             COALESCE((SELECT crs FROM corpus c WHERE c.tiploc = t.tiploc AND c.crs IS NOT NULL LIMIT 1), n.crs),
             COALESCE(n.name, (SELECT name FROM corpus c WHERE c.tiploc = t.tiploc AND c.name IS NOT NULL LIMIT 1), b.name, t.tiploc),
             COALESCE(n.lat, b.lat), COALESCE(n.lon, b.lon),
             CASE WHEN n.tiploc IS NOT NULL THEN 1 ELSE 0 END,
             CASE WHEN n.lat IS NOT NULL THEN 'naptan' WHEN b.lat IS NOT NULL THEN 'bplan' ELSE NULL END
      FROM (SELECT tiploc FROM corpus WHERE tiploc IS NOT NULL
            UNION SELECT tiploc FROM naptan
            UNION SELECT tiploc FROM bplan_loc) t
      LEFT JOIN naptan n ON n.tiploc = t.tiploc
      LEFT JOIN bplan_loc b ON b.tiploc = t.tiploc;
    `);
    // BPLAN STANOX where CORPUS had none
    db.exec(`UPDATE location SET stanox = (SELECT stanox FROM bplan_loc b WHERE b.tiploc = location.tiploc)
             WHERE stanox IS NULL AND EXISTS (SELECT 1 FROM bplan_loc b WHERE b.tiploc = location.tiploc AND b.stanox IS NOT NULL)`);
    fillStationCrs(db);
  });
  return Number((db.prepare('SELECT count(*) AS n FROM location').get() as { n: number }).n);
}

/** A station TIPLOC this close to another station with a CRS is a platform group of that station. */
const SAME_STATION_M = 250;

/**
 * CORPUS gives each station's CRS to one TIPLOC (WATRLOO), while timetables often call at
 * another one (WATRLMN, CLPHMJM, HROWDC). Give every NaPTAN station TIPLOC without a CRS
 * the code of its station: first from a CORPUS row with the same STANOX, preferring the
 * station's own NLC (ending 00) over sidings codes (XCP), then from the nearest station
 * with a CRS within SAME_STATION_M.
 */
function fillStationCrs(db: DatabaseSync): void {
  db.exec(`
    UPDATE location SET crs = (
      SELECT c.crs FROM corpus c
      WHERE c.stanox = location.stanox AND c.crs IS NOT NULL
      ORDER BY (c.nlc LIKE '%00') DESC, (c.crs LIKE 'X%') ASC, c.nlc
      LIMIT 1)
    WHERE is_station = 1 AND crs IS NULL AND stanox IS NOT NULL`);
  type Pt = { tiploc: string; crs: string | null; lat: number; lon: number };
  const pts = db.prepare('SELECT tiploc, crs, lat, lon FROM location WHERE is_station = 1 AND lat IS NOT NULL').all() as Pt[];
  const known = pts.filter((p) => p.crs);
  const set = db.prepare('UPDATE location SET crs = ? WHERE tiploc = ?');
  for (const p of pts) {
    if (p.crs) continue;
    let best: Pt | undefined;
    let bestM = SAME_STATION_M;
    for (const k of known) {
      if (Math.abs(k.lat - p.lat) > 0.01 || Math.abs(k.lon - p.lon) > 0.02) continue;
      const m = distanceM(p, k);
      if (m <= bestM) [best, bestM] = [k, m];
    }
    if (best) set.run(best.crs, p.tiploc);
  }
}

export interface Coverage {
  locations: number;
  locationsWithCoords: number;
  /** NaPTAN rail stations with a CRS (from NaPTAN or CORPUS) */
  passengerStations: number;
  /** ... of which have coordinates and a TIPLOC known to CORPUS (so TRUST/schedules can use them) */
  passengerStationsResolved: number;
  passengerStationPct: number;
  smartStanox: number;
  smartStanoxWithCoords: number;
  scheduleTiplocs: number;
  scheduleTiplocsWithCoords: number;
  unresolvedSample: string[];
}

export function coverageReport(db: DatabaseSync): Coverage {
  const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const passengerStations = n('SELECT count(*) AS n FROM location WHERE is_station = 1 AND crs IS NOT NULL');
  const resolved = n(
    'SELECT count(*) AS n FROM location l WHERE is_station = 1 AND crs IS NOT NULL AND lat IS NOT NULL AND EXISTS (SELECT 1 FROM corpus c WHERE c.tiploc = l.tiploc)',
  );
  return {
    locations: n('SELECT count(*) AS n FROM location'),
    locationsWithCoords: n('SELECT count(*) AS n FROM location WHERE lat IS NOT NULL'),
    passengerStations,
    passengerStationsResolved: resolved,
    passengerStationPct: passengerStations ? Math.round((1000 * resolved) / passengerStations) / 10 : 0,
    smartStanox: n('SELECT count(DISTINCT stanox) AS n FROM smart WHERE stanox IS NOT NULL'),
    smartStanoxWithCoords: n(
      'SELECT count(DISTINCT s.stanox) AS n FROM smart s JOIN location l ON l.stanox = s.stanox WHERE l.lat IS NOT NULL',
    ),
    scheduleTiplocs: n('SELECT count(DISTINCT tiploc) AS n FROM schedule_location'),
    scheduleTiplocsWithCoords: n(
      'SELECT count(DISTINCT sl.tiploc) AS n FROM schedule_location sl JOIN location l ON l.tiploc = sl.tiploc WHERE l.lat IS NOT NULL',
    ),
    unresolvedSample: (db
      .prepare('SELECT tiploc FROM location WHERE is_station = 1 AND crs IS NOT NULL AND (lat IS NULL OR tiploc NOT IN (SELECT tiploc FROM corpus WHERE tiploc IS NOT NULL)) LIMIT 20')
      .all() as Array<{ tiploc: string }>).map((r) => r.tiploc),
  };
}
