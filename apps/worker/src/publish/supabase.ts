/**
 * Supabase publisher (milestone 2, M2-T0 / M2-AC21): mirrors what the web app
 * reads from the worker's local SQLite into Supabase Postgres over one
 * connection (the session pooler, design §5.4).
 *
 *   location        on start and hourly, only when the local content hash or row count differs
 *   darwin_reason   the same, for the Darwin reason texts (`npm run darwin:reasons`)
 *   service + calls every 10 s, rows whose local `updated_at` changed; calls only when their content changed.
 *                   A service's version is the newest of its own `updated_at` and its Darwin rows', and its
 *                   calls carry Darwin's forecasts, platforms and cancellations (milestone 3, M3-T3).
 *                   Services Supabase's cleanup deletes (see retention.ts) are never sent.
 *   train_position  every 5 s, changed positions upserted and departed trains deleted
 *   worker_heartbeat every 60 s
 *
 * The publisher never blocks the message pipeline (local reads are chunked
 * with yields) and never throws: a failed cycle is logged and retried with
 * backoff. What was sent is only recorded after the database confirmed it,
 * so pending changes are recomputed from SQLite and converge once Supabase is
 * back. Every write is an idempotent upsert, so a retry or a restart ends in
 * the same state.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import postgres from 'postgres';
import { darwinCallFromRow, darwinFields, londonParts, matchDarwinCalls, MIN, tileKey, type DarwinCall } from '@gbtt/shared';
import type { Logger } from '../log/logger.ts';
import type { PositionRow } from '../engine/positions.ts';
import { HEARTBEAT_INTERVAL_MS, POSITION_INTERVAL_MS } from '../engine/writer.ts';
import { removedByRetention } from './retention.ts';

export const PUBLISH_TICK_MS = POSITION_INTERVAL_MS;
export const SERVICE_INTERVAL_MS = 10_000;
export const LOCATION_CHECK_MS = 60 * MIN;
export const MAX_BACKOFF_MS = 5 * MIN;
/** the worker's connection in pg_stat_activity on a direct connection; through the session pooler it shows as `Supavisor` (runbook §9) */
export const APP_NAME = 'gbtt-worker';
const LOCATION_HASH_KEY = 'supabase_location_hash';
const REASON_HASH_KEY = 'supabase_reason_hash';
const SERVICE_CHUNK = 500;
const ROW_CHUNK = 5000;

export interface PublishedPositions {
  rows: PositionRow[];
  /** when the rows were computed */
  at: number;
}

export interface PublisherOptions {
  url: string;
  db: DatabaseSync;
  logger: Logger;
  mode: 'live' | 'mock';
  /** the latest computed positions (the worker computes them every 5 s) */
  positions(): PublishedPositions;
  /** heartbeat stats and, in live mode, the time of the newest feed message */
  heartbeat(): { stats: Record<string, number>; lastFeedAt?: number };
  /** a step that takes longer is abandoned and the connection replaced (default 60 s) */
  stepTimeoutMs?: number;
  connectTimeoutS?: number;
}

type Row = Record<string, string | number | null>;

interface CallRow {
  service_id: string;
  seq: number;
  tiploc: string;
  platform: string | null;
  is_public: boolean;
  arr_sched: number | null;
  dep_sched: number | null;
  arr_actual: number | null;
  dep_actual: number | null;
  cancelled: boolean;
  arr_expected: number | null;
  dep_expected: number | null;
  delayed: boolean;
  platform_live: string | null;
  platform_hidden: boolean;
}

class StepTimeout extends Error {
  override name = 'StepTimeout';
}

const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

/** 53-bit string hash (cyrb53): a compact fingerprint of a published row. */
function hash53(s: string): number {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** updated_at as whole ms, the precision Supabase gives back (mock times can be fractional) */
const msOf = (v: string | number | null | undefined) => Math.round(Number(v ?? 0));
const numOrNull = (v: string | number | null | undefined) => (v == null ? null : Number(v));

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const SERVICE_COLS = [
  'service_id', 'train_uid', 'run_date', 'headcode', 'atoc_code', 'operator_name', 'train_category', 'origin_tiploc', 'destination_tiploc',
  'origin_dep', 'dest_arr', 'status', 'delay_min', 'last_report_at', 'cancelled_at_tiploc', 'ended_at', 'updated_at', 'power_type', 'timing_load',
  'darwin_rid', 'cancel_reason', 'late_reason',
] as const;
/** columns read straight from the local `service` row */
const LOCAL_SERVICE_COLS = SERVICE_COLS.filter((c) => c !== 'updated_at' && c !== 'darwin_rid' && c !== 'cancel_reason' && c !== 'late_reason');

/** Whether the worker has Darwin tables (they exist once DARWIN_ENABLED has run). */
export function hasDarwinTables(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'darwin_call'").get());
}

/** a service's version: its own updated_at, or a newer Darwin update for it */
const VERSION_SQL = (dw: boolean) =>
  dw ? 'max(s.updated_at, coalesce((SELECT max(x.updated_at) FROM darwin_service x WHERE x.service_id = s.service_id), 0))' : 's.updated_at';

export class SupabasePublisher {
  private readonly opts: PublisherOptions;
  private readonly db: DatabaseSync;
  private readonly log: Logger;
  private sql: postgres.Sql;
  /** service_id -> local updated_at that Supabase has */
  private readonly services = new Map<string, number>();
  /** service_id -> seq -> fingerprint of the published call */
  private readonly calls = new Map<string, Map<number, number>>();
  /** service_id -> fingerprint of the published position ('' = present, content unknown) */
  private readonly positionsSent = new Map<string, string>();
  private seeded = false;
  private nextLocationAt = 0;
  private nextServicesAt = 0;
  private nextHeartbeatAt = 0;
  private retryAt = 0;
  private failStreak = 0;
  private busy: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  readonly counters = { rowsSent: 0, failures: 0, lastCycleMs: 0, cycles: 0, retiredSkipped: 0 };

  constructor(opts: PublisherOptions) {
    this.opts = opts;
    this.db = opts.db;
    this.log = opts.logger;
    this.sql = this.connect();
  }

  private connect(): postgres.Sql {
    return postgres(this.opts.url, {
      max: 1,
      connect_timeout: this.opts.connectTimeoutS ?? 10,
      onnotice: () => {},
      connection: { application_name: APP_NAME },
    });
  }

  /** Counters for the heartbeat stats. */
  stats(): Record<string, number> {
    return {
      'supabase.rows_sent': this.counters.rowsSent,
      'supabase.failures': this.counters.failures,
      'supabase.last_cycle_ms': this.counters.lastCycleMs,
      'supabase.ok': this.failStreak === 0 ? 1 : 0,
      'supabase.retired_skipped': this.counters.retiredSkipped,
    };
  }

  start(): void {
    const loop = async () => {
      await this.tick();
      if (!this.stopped) this.timer = setTimeout(loop, PUBLISH_TICK_MS);
    };
    this.timer = setTimeout(loop, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.busy;
    await this.sql.end({ timeout: 2 }).catch(() => {});
  }

  /** One publish cycle: whatever is due. Never throws; returns false when the cycle failed. */
  async tick(now = Date.now(), opts: { force?: boolean } = {}): Promise<boolean> {
    if (this.busy) return false;
    if (!opts.force && now < this.retryAt) return false;
    let ok = true;
    const run = async () => {
      const t0 = Date.now();
      try {
        if (!this.seeded) await this.seed();
        if (opts.force || now >= this.nextLocationAt) {
          await this.publishLocations();
          await this.publishReasons();
          this.nextLocationAt = now + LOCATION_CHECK_MS;
        }
        if (opts.force || now >= this.nextServicesAt) {
          await this.publishServices(now);
          this.nextServicesAt = now + SERVICE_INTERVAL_MS;
        }
        await this.publishPositions();
        if (opts.force || now >= this.nextHeartbeatAt) {
          await this.publishHeartbeat(now);
          this.nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
        }
        if (this.failStreak) this.log.info('supabase publisher recovered', { afterFailures: this.failStreak });
        this.failStreak = 0;
        this.retryAt = 0;
      } catch (err) {
        ok = false;
        this.counters.failures++;
        this.failStreak++;
        const backoff = Math.min(MAX_BACKOFF_MS, PUBLISH_TICK_MS * 2 ** (this.failStreak - 1));
        this.retryAt = Date.now() + backoff;
        this.log.warn('supabase publish failed, will retry', { err, failStreak: this.failStreak, retryInMs: backoff });
      } finally {
        this.counters.cycles++;
        this.counters.lastCycleMs = Date.now() - t0;
      }
    };
    this.busy = run();
    try {
      await this.busy;
    } finally {
      this.busy = null;
    }
    return ok;
  }

  /**
   * Run a database step with a deadline. A step that hangs (Supabase paused
   * mid-query, a dead network path) is abandoned and the connection replaced,
   * so the worker still holds one connection at most.
   */
  private async db_<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
    const sql = this.sql;
    const p = fn(sql);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StepTimeout(`supabase step took over ${this.stepTimeoutMs()} ms`)), this.stepTimeoutMs());
    });
    try {
      return await Promise.race([p, deadline]);
    } catch (e) {
      if (e instanceof StepTimeout) {
        p.catch(() => {});
        this.sql = this.connect();
        await sql.end({ timeout: 0 }).catch(() => {});
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  private stepTimeoutMs(): number {
    return this.opts.stepTimeoutMs ?? 60_000;
  }

  /** What Supabase already holds, so a restart sends only what changed. */
  private async seed(): Promise<void> {
    const [remote, positions] = await this.db_((sql) =>
      Promise.all([
        sql<Array<{ service_id: string; u: number }>>`select service_id, round(extract(epoch from updated_at) * 1000)::float8 as u from public.service`,
        sql<Array<{ service_id: string }>>`select service_id from public.train_position`,
      ]),
    );
    const local = new Map<string, number>();
    const v = VERSION_SQL(hasDarwinTables(this.db));
    for (const r of this.db.prepare(`SELECT s.service_id, ${v} AS updated_at FROM service s`).all() as Row[]) local.set(String(r.service_id), msOf(r.updated_at));
    // a service and its calls are written in one transaction, so an equal updated_at means both are current
    for (const r of remote) if (local.get(r.service_id) === r.u) this.services.set(r.service_id, r.u);
    for (const r of positions) this.positionsSent.set(r.service_id, '');
    this.seeded = true;
    this.log.info('supabase publisher seeded', { remoteServices: remote.length, current: this.services.size, remotePositions: positions.length });
  }

  async publishLocations(): Promise<number> {
    const rows = (this.db.prepare('SELECT tiploc, stanox, crs, name, lat, lon, is_station FROM location ORDER BY tiploc').all() as Row[]).map((r) => ({
      tiploc: String(r.tiploc),
      stanox: r.stanox == null ? null : String(r.stanox),
      crs: r.crs == null ? null : String(r.crs),
      name: String(r.name),
      lat: r.lat == null ? null : Number(r.lat),
      lon: r.lon == null ? null : Number(r.lon),
      is_station: Boolean(r.is_station),
    }));
    const json = JSON.stringify(rows);
    const hash = createHash('sha256').update(json).digest('hex');
    const stored = (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(LOCATION_HASH_KEY) as { value: string } | undefined)?.value;
    const [{ n }] = await this.db_((sql) => sql<[{ n: number }]>`select count(*)::int as n from public.location`);
    if (stored === hash && n === rows.length) return 0;
    await this.db_((sql) =>
      sql.begin(async (tx) => {
        for (const part of chunks(rows, ROW_CHUNK)) {
          await tx`
            insert into public.location as t (tiploc, stanox, crs, name, lat, lon, is_station)
            select x.tiploc, x.stanox, x.crs, x.name, x.lat, x.lon, x.is_station
            from jsonb_to_recordset(${JSON.stringify(part)}::text::jsonb) as x(tiploc text, stanox text, crs text, name text, lat float8, lon float8, is_station boolean)
            on conflict (tiploc) do update set stanox = excluded.stanox, crs = excluded.crs, name = excluded.name, lat = excluded.lat, lon = excluded.lon, is_station = excluded.is_station
            where (t.stanox, t.crs, t.name, t.lat, t.lon, t.is_station) is distinct from (excluded.stanox, excluded.crs, excluded.name, excluded.lat, excluded.lon, excluded.is_station)`;
        }
        await tx`delete from public.location where tiploc not in (select jsonb_array_elements_text(${JSON.stringify(rows.map((r) => r.tiploc))}::text::jsonb))`;
      }),
    );
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(LOCATION_HASH_KEY, hash);
    this.counters.rowsSent += rows.length;
    this.log.info('supabase locations published', { rows: rows.length });
    return rows.length;
  }

  /** Darwin reason texts (worker table `darwin_reason`), when their content changed; Supabase keeps them in step. */
  async publishReasons(): Promise<number> {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'darwin_reason'").get()) return 0;
    const rows = this.db.prepare('SELECT kind, code, text FROM darwin_reason ORDER BY kind, code').all() as Array<{ kind: string; code: number; text: string }>;
    const json = JSON.stringify(rows);
    const hash = createHash('sha256').update(json).digest('hex');
    const stored = (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(REASON_HASH_KEY) as { value: string } | undefined)?.value;
    const [{ n }] = await this.db_((sql) => sql<[{ n: number }]>`select count(*)::int as n from public.darwin_reason`);
    if (stored === hash && n === rows.length) return 0;
    await this.db_((sql) =>
      sql.begin(async (tx) => {
        await tx`delete from public.darwin_reason`;
        if (rows.length) {
          await tx`
            insert into public.darwin_reason (kind, code, text)
            select x.kind, x.code, x.text from jsonb_to_recordset(${json}::text::jsonb) as x(kind text, code smallint, text text)`;
        }
      }),
    );
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(REASON_HASH_KEY, hash);
    this.counters.rowsSent += rows.length;
    this.log.info('supabase darwin reasons published', { rows: rows.length });
    return rows.length;
  }

  /** Services whose local updated_at differs from what Supabase has, with their changed calls. */
  async publishServices(now = Date.now()): Promise<{ services: number; calls: number }> {
    const changed: string[] = [];
    const seen = new Set<string>();
    const today = londonParts(now).date;
    let retired = 0;
    const dw = hasDarwinTables(this.db);
    for (const r of this.db.prepare(`SELECT s.service_id, ${VERSION_SQL(dw)} AS updated_at, s.run_date, s.origin_dep, s.dest_arr, s.ended_at FROM service s`).all() as Row[]) {
      const id = String(r.service_id);
      const svc = { run_date: String(r.run_date), origin_dep: numOrNull(r.origin_dep), dest_arr: numOrNull(r.dest_arr), ended_at: numOrNull(r.ended_at) };
      // Supabase's cleanup deletes these every 10 min; sending them again only churns the tables
      if (removedByRetention(svc, now, today)) {
        retired++;
        continue;
      }
      seen.add(id);
      if (this.services.get(id) !== msOf(r.updated_at)) changed.push(id);
    }
    this.counters.retiredSkipped = retired;
    // services pruned locally or past retention: Supabase drops them, forget them here
    for (const id of this.services.keys()) if (!seen.has(id)) this.services.delete(id);
    for (const id of this.calls.keys()) if (!seen.has(id)) this.calls.delete(id);
    let nServices = 0, nCalls = 0;
    const svcQ = this.db.prepare(
      dw
        ? `SELECT ${LOCAL_SERVICE_COLS.map((c) => `s.${c}`).join(', ')}, ${VERSION_SQL(dw)} AS updated_at, d.rid AS darwin_rid, d.cancel_reason, d.late_reason
           FROM service s LEFT JOIN darwin_service d
             ON d.rid = (SELECT x.rid FROM darwin_service x WHERE x.service_id = s.service_id ORDER BY x.updated_at DESC LIMIT 1)
           WHERE s.service_id IN (SELECT value FROM json_each(?))`
        : `SELECT ${LOCAL_SERVICE_COLS.join(', ')}, updated_at, NULL AS darwin_rid, NULL AS cancel_reason, NULL AS late_reason
           FROM service WHERE service_id IN (SELECT value FROM json_each(?))`,
    );
    const darwinQ = dw ? this.db.prepare('SELECT * FROM darwin_call WHERE rid IN (SELECT value FROM json_each(?))') : null;
    const callQ = this.db.prepare(
      `SELECT service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched, arr_actual, dep_actual, cancelled
       FROM service_call WHERE service_id IN (SELECT value FROM json_each(?)) ORDER BY service_id, seq`,
    );
    for (const ids of chunks(changed, SERVICE_CHUNK)) {
      const svcRows: Row[] = (svcQ.all(JSON.stringify(ids)) as Row[]).map((r) => ({ ...r, updated_at: msOf(r.updated_at) }));
      const byService = new Map<string, CallRow[]>();
      for (const r of callQ.all(JSON.stringify(ids)) as Row[]) {
        const id = String(r.service_id);
        let list = byService.get(id);
        if (!list) byService.set(id, (list = []));
        list.push({
          service_id: id,
          seq: Number(r.seq),
          tiploc: String(r.tiploc),
          platform: r.platform == null ? null : String(r.platform),
          is_public: Boolean(r.is_public),
          arr_sched: r.arr_sched == null ? null : Number(r.arr_sched),
          dep_sched: r.dep_sched == null ? null : Number(r.dep_sched),
          arr_actual: r.arr_actual == null ? null : Number(r.arr_actual),
          dep_actual: r.dep_actual == null ? null : Number(r.dep_actual),
          cancelled: Boolean(r.cancelled),
          arr_expected: null,
          dep_expected: null,
          delayed: false,
          platform_live: null,
          platform_hidden: false,
        });
      }
      if (darwinQ) mergeDarwin(svcRows, byService, darwinQ.all(JSON.stringify(svcRows.map((s) => s.darwin_rid).filter((x) => x != null))) as Row[]);
      const callRows: CallRow[] = [];
      const staleSeqs: Array<{ service_id: string; seqs: number[] }> = [];
      const nextHashes = new Map<string, Map<number, number>>();
      for (const s of svcRows) {
        const id = String(s.service_id);
        const all = byService.get(id) ?? [];
        // the web card shows public stops plus origin and destination
        const pub = all.filter((c, i) => c.is_public || i === 0 || i === all.length - 1);
        const prev = this.calls.get(id);
        const next = new Map<number, number>();
        for (const c of pub) {
          const h = hash53(JSON.stringify(c));
          next.set(c.seq, h);
          if (prev?.get(c.seq) !== h) callRows.push(c);
        }
        // unknown or different set of stops (a new schedule variant): drop stops Supabase has that we no longer publish
        if (!prev || prev.size !== next.size || [...prev.keys()].some((k) => !next.has(k))) staleSeqs.push({ service_id: id, seqs: [...next.keys()] });
        nextHashes.set(id, next);
      }
      await this.db_((sql) =>
        sql.begin(async (tx) => {
          await tx`
            insert into public.service as t (${tx(SERVICE_COLS as unknown as string[])})
            select x.service_id, x.train_uid, x.run_date::date, x.headcode, x.atoc_code, x.operator_name, x.train_category, x.origin_tiploc, x.destination_tiploc,
              to_timestamp(x.origin_dep / 1000), to_timestamp(x.dest_arr / 1000), x.status, x.delay_min, to_timestamp(x.last_report_at / 1000),
              x.cancelled_at_tiploc, to_timestamp(x.ended_at / 1000), to_timestamp(x.updated_at / 1000), x.power_type, x.timing_load,
              x.darwin_rid, x.cancel_reason, x.late_reason
            from jsonb_to_recordset(${JSON.stringify(svcRows)}::text::jsonb) as x(service_id text, train_uid text, run_date text, headcode text, atoc_code text,
              operator_name text, train_category text, origin_tiploc text, destination_tiploc text, origin_dep float8, dest_arr float8, status text,
              delay_min int, last_report_at float8, cancelled_at_tiploc text, ended_at float8, updated_at float8, power_type text, timing_load text,
              darwin_rid text, cancel_reason smallint, late_reason smallint)
            on conflict (service_id) do update set train_uid = excluded.train_uid, run_date = excluded.run_date, headcode = excluded.headcode,
              atoc_code = excluded.atoc_code, operator_name = excluded.operator_name, train_category = excluded.train_category,
              origin_tiploc = excluded.origin_tiploc, destination_tiploc = excluded.destination_tiploc, origin_dep = excluded.origin_dep,
              dest_arr = excluded.dest_arr, status = excluded.status, delay_min = excluded.delay_min, last_report_at = excluded.last_report_at,
              cancelled_at_tiploc = excluded.cancelled_at_tiploc, ended_at = excluded.ended_at, updated_at = excluded.updated_at,
              power_type = excluded.power_type, timing_load = excluded.timing_load,
              darwin_rid = excluded.darwin_rid, cancel_reason = excluded.cancel_reason, late_reason = excluded.late_reason
            where t.updated_at is distinct from excluded.updated_at
              -- a not-yet-activated row never overwrites an activated one
              and (excluded.status <> 'scheduled' or t.status = 'scheduled')`;
          for (const part of chunks(callRows, ROW_CHUNK)) {
            await tx`
              insert into public.service_call as t (service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched, arr_actual, dep_actual, cancelled,
                arr_expected, dep_expected, delayed, platform_live, platform_hidden)
              select x.service_id, x.seq, x.tiploc, x.platform, x.is_public, to_timestamp(x.arr_sched / 1000), to_timestamp(x.dep_sched / 1000),
                to_timestamp(x.arr_actual / 1000), to_timestamp(x.dep_actual / 1000), x.cancelled,
                to_timestamp(x.arr_expected / 1000), to_timestamp(x.dep_expected / 1000), x.delayed, x.platform_live, x.platform_hidden
              from jsonb_to_recordset(${JSON.stringify(part)}::text::jsonb) as x(service_id text, seq int, tiploc text, platform text, is_public boolean,
                arr_sched float8, dep_sched float8, arr_actual float8, dep_actual float8, cancelled boolean,
                arr_expected float8, dep_expected float8, delayed boolean, platform_live text, platform_hidden boolean)
              on conflict (service_id, seq) do update set tiploc = excluded.tiploc, platform = excluded.platform, is_public = excluded.is_public,
                arr_sched = excluded.arr_sched, dep_sched = excluded.dep_sched, arr_actual = excluded.arr_actual, dep_actual = excluded.dep_actual,
                cancelled = excluded.cancelled, arr_expected = excluded.arr_expected, dep_expected = excluded.dep_expected, delayed = excluded.delayed,
                platform_live = excluded.platform_live, platform_hidden = excluded.platform_hidden
              where (t.tiploc, t.platform, t.is_public, t.arr_sched, t.dep_sched, t.arr_actual, t.dep_actual, t.cancelled,
                     t.arr_expected, t.dep_expected, t.delayed, t.platform_live, t.platform_hidden)
                is distinct from (excluded.tiploc, excluded.platform, excluded.is_public, excluded.arr_sched, excluded.dep_sched, excluded.arr_actual,
                     excluded.dep_actual, excluded.cancelled, excluded.arr_expected, excluded.dep_expected, excluded.delayed, excluded.platform_live,
                     excluded.platform_hidden)`;
          }
          if (staleSeqs.length) {
            await tx`
              delete from public.service_call c using jsonb_to_recordset(${JSON.stringify(staleSeqs)}::text::jsonb) as x(service_id text, seqs int[])
              where c.service_id = x.service_id and not (c.seq = any(x.seqs))`;
          }
        }),
      );
      for (const s of svcRows) this.services.set(String(s.service_id), msOf(s.updated_at));
      for (const [id, h] of nextHashes) this.calls.set(id, h);
      nServices += svcRows.length;
      nCalls += callRows.length;
      this.counters.rowsSent += svcRows.length + callRows.length;
      await yieldToLoop();
    }
    if (nServices) this.log.debug('supabase services published', { services: nServices, calls: nCalls });
    return { services: nServices, calls: nCalls };
  }

  /** Changed positions upserted, departed trains deleted. Positions wait until their service is in Supabase. */
  async publishPositions(): Promise<{ upserted: number; deleted: number; held: number }> {
    const { rows, at } = this.opts.positions();
    const seen = new Set<string>();
    const changed: Array<{ key: string; row: Record<string, unknown> }> = [];
    let held = 0;
    for (const r of rows) {
      seen.add(r.serviceId);
      if (!this.services.has(r.serviceId)) {
        held++;
        continue;
      }
      const key = `${r.lat},${r.lon},${r.bearing},${r.method},${r.observedAt},${r.positionText},${r.delayMin},${r.fromTiploc},${r.toTiploc},${r.runMs}`;
      if (this.positionsSent.get(r.serviceId) === key) continue;
      changed.push({
        key,
        row: {
          service_id: r.serviceId,
          lat: r.lat,
          lon: r.lon,
          bearing: Math.round(r.bearing),
          method: r.method,
          observed_at: r.observedAt,
          computed_at: at,
          tile: tileKey(r.lat, r.lon),
          position_text: r.positionText,
          from_tiploc: r.fromTiploc ?? null,
          to_tiploc: r.toTiploc ?? null,
          run_ms: r.runMs == null ? null : Math.round(r.runMs),
          delay_min: r.delayMin,
        },
      });
    }
    const gone = [...this.positionsSent.keys()].filter((id) => !seen.has(id));
    if (!changed.length && !gone.length) return { upserted: 0, deleted: 0, held };
    const written = await this.db_((sql) =>
      sql.begin(async (tx) => {
        const ok: string[] = [];
        for (const part of chunks(changed, ROW_CHUNK)) {
          const res = await tx<Array<{ service_id: string }>>`
            insert into public.train_position as t (service_id, lat, lon, bearing, method, observed_at, computed_at, tile, position_text, from_tiploc, to_tiploc, run_ms, delay_min)
            select x.service_id, x.lat, x.lon, x.bearing, x.method, to_timestamp(x.observed_at / 1000), to_timestamp(x.computed_at / 1000), x.tile,
              x.position_text, x.from_tiploc, x.to_tiploc, x.run_ms, x.delay_min
            from jsonb_to_recordset(${JSON.stringify(part.map((c) => c.row))}::text::jsonb) as x(service_id text, lat float8, lon float8, bearing int, method text,
              observed_at float8, computed_at float8, tile text, position_text text, from_tiploc text, to_tiploc text, run_ms int, delay_min int)
            -- the service may have gone by retention since we sent it; skip rather than fail the batch
            where exists (select 1 from public.service s where s.service_id = x.service_id)
            on conflict (service_id) do update set lat = excluded.lat, lon = excluded.lon, bearing = excluded.bearing, method = excluded.method,
              observed_at = excluded.observed_at, computed_at = excluded.computed_at, tile = excluded.tile, position_text = excluded.position_text,
              from_tiploc = excluded.from_tiploc, to_tiploc = excluded.to_tiploc, run_ms = excluded.run_ms, delay_min = excluded.delay_min
            returning t.service_id`;
          for (const r of res) ok.push(r.service_id);
        }
        if (gone.length) await tx`delete from public.train_position where service_id in (select jsonb_array_elements_text(${JSON.stringify(gone)}::text::jsonb))`;
        return new Set(ok);
      }),
    );
    for (const c of changed) {
      const id = c.row.service_id as string;
      if (written.has(id)) this.positionsSent.set(id, c.key);
      else {
        // its service is missing remotely: send the service (and calls) again next cycle
        this.services.delete(id);
        this.calls.delete(id);
      }
    }
    for (const id of gone) this.positionsSent.delete(id);
    this.counters.rowsSent += written.size + gone.length;
    return { upserted: written.size, deleted: gone.length, held };
  }

  async publishHeartbeat(now: number): Promise<void> {
    const { stats, lastFeedAt } = this.opts.heartbeat();
    const all = { ...stats, ...this.stats() };
    await this.db_(
      (sql) => sql`
        insert into public.worker_heartbeat (component, last_seen, last_feed_at, mode, stats)
        values ('feed-worker', to_timestamp(${now}::float8 / 1000), to_timestamp(${lastFeedAt ?? null}::float8 / 1000), ${this.opts.mode}, ${JSON.stringify(all)}::text::jsonb)
        on conflict (component) do update set last_seen = excluded.last_seen, last_feed_at = excluded.last_feed_at, mode = excluded.mode, stats = excluded.stats`,
    );
    this.counters.rowsSent++;
  }
}

/**
 * Darwin's per-call state onto the calls about to be published, matched by
 * TIPLOC and working time (packages/shared/src/darwin.ts). TRUST actuals win;
 * a cancellation from either source cancels the call.
 */
export function mergeDarwin(svcRows: readonly Row[], byService: ReadonlyMap<string, CallRow[]>, darwinRows: readonly Row[]): void {
  const byRid = new Map<string, DarwinCall[]>();
  for (const r of darwinRows) {
    const rid = String(r.rid);
    let l = byRid.get(rid);
    if (!l) byRid.set(rid, (l = []));
    l.push(darwinCallFromRow(r));
  }
  for (const s of svcRows) {
    const d = s.darwin_rid == null ? undefined : byRid.get(String(s.darwin_rid));
    const calls = byService.get(String(s.service_id));
    if (!d || !calls) continue;
    const matched = matchDarwinCalls(calls.map((c) => ({ tiploc: c.tiploc, arrSched: c.arr_sched, depSched: c.dep_sched })), d);
    calls.forEach((c, i) => {
      const f = darwinFields(matched[i]);
      if (!f) return;
      c.arr_expected = f.arrExpected;
      c.dep_expected = f.depExpected;
      c.arr_actual ??= f.arrActual;
      c.dep_actual ??= f.depActual;
      c.cancelled ||= f.cancelled;
      c.delayed = f.delayed;
      c.platform_live = f.platformLive;
      c.platform_hidden = f.platformHidden;
    });
  }
}
