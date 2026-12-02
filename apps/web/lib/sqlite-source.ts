/**
 * Local-only data source: reads the worker's SQLite file (read-only).
 * Never used on Vercel.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { darwinCallFromRow, isPaused, MIN, plannedClass, type DarwinCall, trackSegment, type PositionMethod, type ServiceStatus, type Snapshot, type StationInfo, type TrackSegment, type TrainView } from '@gbtt/shared';
import type { DepartureRow } from '@gbtt/shared/mock';
import { inTiles, MAX_PLACE_CRS, type DataSource } from './source.ts';
import { toCallViews, toCard, toTrainView, withDarwin, type RawCall } from './shape.ts';

/** The repo root (the directory whose package.json declares workspaces). */
export function repoRoot(start = process.cwd()): string {
  let dir = resolve(/*turbopackIgnore: true*/ start);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'package-lock.json')) && existsSync(join(dir, 'apps'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return resolve(/*turbopackIgnore: true*/ start);
}

type Row = Record<string, string | number | null>;
const str = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));

export function openSqliteSource(path: string): DataSource {
  const file = isAbsolute(path) ? path : join(/*turbopackIgnore: true*/ repoRoot(), path.replace(/^(\.\.\/)+/, ''));
  if (!existsSync(file)) throw new Error(`local database not found: ${file} (run the worker or npm run demo:fixtures first)`);
  const db = new DatabaseSync(file, { readOnly: true });
  return sqliteSource(db);
}

export function sqliteSource(db: DatabaseSync): DataSource {
  const placeName = (tiploc: unknown) => {
    const r = db.prepare('SELECT name, crs FROM location WHERE tiploc = ?').get(String(tiploc ?? '')) as Row | undefined;
    return { tiploc: String(tiploc ?? ''), name: str(r?.name) ?? String(tiploc ?? '?'), crs: str(r?.crs) };
  };
  const operator = (r: Row) => str(r.operator_name) ?? str(r.atoc_code);
  const segmentFromRow = (r: Row): TrackSegment | undefined => trackSegment(str(r.from_tiploc), str(r.to_tiploc), num(r.run_ms) ?? num(r.run_ms_sched));

  function trainFromRow(r: Row, now: number): TrainView | null {
    return toTrainView(
      {
        serviceId: String(r.service_id),
        headcode: str(r.headcode),
        operator: operator(r),
        origin: placeName(r.origin_tiploc),
        destination: placeName(r.destination_tiploc),
        lat: Number(r.lat),
        lon: Number(r.lon),
        bearing: Number(r.bearing),
        method: String(r.method) as PositionMethod,
        observedAt: Number(r.observed_at),
        positionText: String(r.position_text),
        delayMin: num(r.delay_min),
        status: String(r.status) as ServiceStatus,
        segment: segmentFromRow(r),
        powerType: str(r.power_type),
        plannedClass: plannedClass(str(r.power_type), str(r.timing_load)) ?? undefined,
      },
      now,
    );
  }

  // a store the worker has not opened since the planned stock columns were added
  const stockCols = db.prepare("SELECT 1 FROM pragma_table_info('service') WHERE name = 'power_type'").get()
    ? 's.power_type, s.timing_load'
    : 'NULL AS power_type, NULL AS timing_load';

  // milestone 3: the worker's Darwin tables, when it has run with DARWIN_ENABLED
  const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const darwinOn = hasTable('darwin_call');
  const reasonsOn = hasTable('darwin_reason');
  /** the newest Darwin train for a service, with its calls */
  const darwinOf = (serviceId: string): { rid: string; cancelReason: number | null; lateReason: number | null; calls: DarwinCall[] } | null => {
    if (!darwinOn) return null;
    const d = db.prepare('SELECT rid, cancel_reason, late_reason FROM darwin_service WHERE service_id = ? ORDER BY updated_at DESC LIMIT 1').get(serviceId) as Row | undefined;
    if (!d) return null;
    const calls = (db.prepare('SELECT * FROM darwin_call WHERE rid = ?').all(String(d.rid)) as Row[]).map(darwinCallFromRow);
    return { rid: String(d.rid), cancelReason: num(d.cancel_reason) ?? null, lateReason: num(d.late_reason) ?? null, calls };
  };
  const reason = (kind: 'late' | 'cancel', code: number | null): string | undefined => {
    if (!reasonsOn || code === null) return undefined;
    return str((db.prepare('SELECT text FROM darwin_reason WHERE kind = ? AND code = ?').get(kind, code) as Row | undefined)?.text);
  };
  const rawCall = (r: Row): RawCall => ({
    tiploc: String(r.tiploc),
    name: str(r.name),
    crs: str(r.crs),
    platform: str(r.platform),
    isPublic: Number(r.is_public) === 1,
    arrSched: num(r.arr_sched),
    depSched: num(r.dep_sched),
    arrActual: num(r.arr_actual),
    depActual: num(r.dep_actual),
    cancelled: Number(r.cancelled) === 1,
  });

  // run_ms is the worker's own run time (scaled to Darwin's forecast for darwin_interp); a database written
  // before the worker stored it lacks the column, so run_ms_sched recomputes the scheduled one as trust_interp does
  const POSITION_SQL = `SELECT p.*, s.headcode, s.operator_name, s.atoc_code, s.origin_tiploc, s.destination_tiploc, s.status, ${stockCols},
       CASE WHEN p.method = 'trust_interp' THEN (
         SELECT COALESCE(b.arr_sched, b.dep_sched) - COALESCE(a.dep_sched, a.arr_sched)
           FROM service_call a JOIN service_call b ON b.service_id = a.service_id AND b.seq = a.seq + 1
          WHERE a.service_id = p.service_id AND a.tiploc = p.from_tiploc AND b.tiploc = p.to_tiploc
          ORDER BY a.dep_actual = p.observed_at DESC LIMIT 1) END AS run_ms_sched
     FROM train_position p JOIN service s ON s.service_id = p.service_id`;

  const hit = (r: Row) => ({
    serviceId: String(r.service_id),
    headcode: str(r.headcode) ?? '',
    operator: operator(r) ?? '',
    origin: placeName(r.origin_tiploc).name,
    destination: placeName(r.destination_tiploc).name,
    departs: Number(r.origin_dep),
    status: String(r.status),
    ...(r.cancelled_at_tiploc && r.cancelled_at_tiploc !== r.origin_tiploc ? { cutShortAt: placeName(r.cancelled_at_tiploc).name } : {}),
  });

  const source: DataSource = {
    mode: 'sqlite',
    async snapshot(now, tiles) {
      const hb = db.prepare("SELECT last_seen, mode, stats FROM worker_heartbeat WHERE component = 'feed-worker'").get() as Row | undefined;
      const heartbeatAt = num(hb?.last_seen) ?? null;
      const trains = (db.prepare(POSITION_SQL).all() as Row[]).map((r) => trainFromRow(r, now)).filter((t): t is TrainView => t !== null);
      let stats: Record<string, number> | undefined;
      try {
        stats = hb?.stats ? (JSON.parse(String(hb.stats)) as Record<string, number>) : undefined;
      } catch {
        stats = undefined;
      }
      // Paused when the newest heartbeat or feed message is over 2 min old (design §3.4).
      const feedAt = typeof stats?.last_feed_at === 'number' ? stats.last_feed_at : undefined;
      const paused = isPaused(heartbeatAt, now) || (feedAt !== undefined && isPaused(feedAt, now));
      const snap: Snapshot = { mode: 'sqlite', demo: hb?.mode === 'mock', generatedAt: now, heartbeatAt, paused, trains, stats };
      return inTiles(snap, tiles);
    },
    async stations(): Promise<StationInfo[]> {
      return (db.prepare('SELECT tiploc, name, crs, lat, lon FROM location WHERE is_station = 1 AND lat IS NOT NULL').all() as Row[]).map((r) => ({
        tiploc: String(r.tiploc),
        name: String(r.name),
        crs: str(r.crs),
        lat: Number(r.lat),
        lon: Number(r.lon),
      }));
    },
    async card(serviceId, now) {
      const s = db.prepare('SELECT * FROM service WHERE service_id = ?').get(serviceId) as Row | undefined;
      if (!s) return null;
      const delay = num(s.delay_min) ?? null;
      const rows = db
        .prepare('SELECT c.*, l.name, l.crs FROM service_call c LEFT JOIN location l ON l.tiploc = c.tiploc WHERE service_id = ? ORDER BY seq')
        .all(serviceId) as Row[];
      const dw = darwinOf(serviceId);
      const calls = toCallViews(withDarwin(rows.map(rawCall), dw?.calls ?? []), delay);
      const pos = db.prepare(`${POSITION_SQL} WHERE p.service_id = ?`).get(serviceId) as Row | undefined;
      return toCard(
        {
          serviceId,
          headcode: str(s.headcode),
          operator: operator(s),
          category: str(s.train_category),
          powerType: str(s.power_type),
          plannedClass: plannedClass(str(s.power_type), str(s.timing_load)) ?? undefined,
          origin: placeName(s.origin_tiploc),
          destination: placeName(s.destination_tiploc),
          status: String(s.status) as ServiceStatus,
          delayMin: delay,
          destArr: num(s.dest_arr),
          endedAt: num(s.ended_at),
          cancelledAt: s.cancelled_at_tiploc ? placeName(s.cancelled_at_tiploc) : undefined,
          darwin: dw !== null,
          cancelReason: reason('cancel', dw?.cancelReason ?? null),
          lateReason: reason('late', dw?.lateReason ?? null),
        },
        calls,
        pos ? trainFromRow(pos, now) : null,
        now,
      );
    },
    async search(q, now) {
      const query = q.trim();
      if (query.length < 2) return { stations: [], trains: [] };
      // One row per CRS, as search_stations in Supabase: Clapham Junction has five station TIPLOCs.
      const stations = (db
        .prepare(
          `SELECT tiploc, name, crs, lat, lon FROM (
             SELECT tiploc, name, crs, lat, lon, upper(crs) = upper(?1) AS exact, name LIKE ?2 || '%' AS prefix,
                    row_number() OVER (PARTITION BY crs ORDER BY length(name), tiploc) AS n
             FROM location
             WHERE is_station = 1 AND lat IS NOT NULL AND crs IS NOT NULL AND (upper(crs) = upper(?1) OR name LIKE '%' || ?2 || '%'))
           WHERE n = 1 ORDER BY exact DESC, prefix DESC, name LIMIT 8`,
        )
        .all(query, query) as Row[]).map((r) => ({ tiploc: String(r.tiploc), name: String(r.name), crs: str(r.crs), lat: Number(r.lat), lon: Number(r.lon) }));
      const trains = /^\d[a-z]\d{0,2}$/i.test(query)
        ? (db.prepare('SELECT * FROM service WHERE upper(headcode) LIKE upper(?) ORDER BY abs(origin_dep - ?) LIMIT 50').all(`${query}%`, now) as Row[]).map(hit)
        : [];
      return { stations, trains };
    },
    async departures(crs, now) {
      const rows = db
        .prepare(
          `SELECT c.*, s.headcode, s.operator_name, s.atoc_code, s.destination_tiploc, s.status, s.delay_min
           FROM service_call c JOIN location l ON l.tiploc = c.tiploc JOIN service s ON s.service_id = c.service_id
           WHERE upper(l.crs) = upper(?) AND c.is_public = 1 AND c.dep_sched BETWEEN ? AND ? AND c.dep_actual IS NULL
           ORDER BY c.dep_sched LIMIT 15`,
        )
        .all(crs, now - 5 * MIN, now + 90 * MIN) as Row[];
      const out: DepartureRow[] = [];
      for (const r of rows) {
        const dw = darwinOf(String(r.service_id));
        const c = withDarwin([rawCall(r)], dw?.calls ?? [])[0]!;
        const v = toCallViews([c], num(r.delay_min) ?? null)[0]!;
        // gone already by Darwin's report, or expected before the window
        if (c.depActual !== undefined || (v.expDep ?? v.schedDep ?? 0) < now - 5 * MIN) continue;
        const cancelled = c.cancelled || r.status === 'cancelled';
        const reasonText = cancelled ? reason('cancel', dw?.cancelReason ?? null) : undefined;
        out.push({
          serviceId: String(r.service_id),
          headcode: str(r.headcode) ?? '',
          operator: operator(r) ?? '',
          destination: placeName(r.destination_tiploc).name,
          schedDep: Number(r.dep_sched),
          expDep: c.depExpected ?? Number(r.dep_sched) + (num(r.delay_min) ?? 0) * MIN,
          platform: v.platform,
          cancelled,
          ...(v.delayed ? { delayed: true } : {}),
          ...(v.bookedPlatform ? { bookedPlatform: v.bookedPlatform } : {}),
          ...(dw ? { darwin: true } : {}),
          ...(reasonText ? { reason: reasonText } : {}),
        });
      }
      return out;
    },
    async journeys(fromCrs, toCrs, departAfter, now) {
      return source.journeysAny([fromCrs], [toCrs], departAfter, now);
    },
    async journeysAny(fromCrs, toCrs, departAfter, now) {
      if (fromCrs.length === 0 || toCrs.length === 0 || fromCrs.length > MAX_PLACE_CRS || toCrs.length > MAX_PLACE_CRS) return [];
      const t0 = departAfter ?? now - 10 * MIN;
      const marks = (n: number) => Array(n).fill('upper(?)').join(', ');
      // each service once, from its first matching departure (as search_journeys_any)
      const rows = db
        .prepare(
          `SELECT * FROM (
             SELECT a.service_id, a.tiploc AS a_tiploc, b.tiploc AS b_tiploc, a.dep_sched, s.headcode, s.operator_name, s.atoc_code, s.status, s.origin_tiploc, s.cancelled_at_tiploc,
                    row_number() OVER (PARTITION BY a.service_id ORDER BY a.seq, b.seq) AS n
             FROM location la JOIN service_call a ON a.tiploc = la.tiploc
             JOIN service_call b ON b.service_id = a.service_id AND b.seq > a.seq
             JOIN location lb ON lb.tiploc = b.tiploc
             JOIN service s ON s.service_id = a.service_id
             WHERE upper(la.crs) IN (${marks(fromCrs.length)}) AND upper(lb.crs) IN (${marks(toCrs.length)})
               AND a.is_public = 1 AND b.is_public = 1 AND a.dep_sched >= ? AND a.dep_sched < ?)
           WHERE n = 1 ORDER BY dep_sched, service_id LIMIT 10`,
        )
        .all(...fromCrs, ...toCrs, t0, t0 + 3 * 60 * MIN) as Row[];
      return rows.map((r) => ({
        ...hit(r),
        origin: placeName(r.a_tiploc).name,
        destination: placeName(r.b_tiploc).name,
        departs: Number(r.dep_sched),
      }));
    },
    async highlights() {
      return [];
    },
  };
  return source;
}
