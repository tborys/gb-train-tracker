/**
 * Compact Darwin state in the worker's SQLite file (milestone 3, worker-only tables).
 *
 *  darwin_service  one row per Darwin train (rid): the RID -> service_id map
 *                  (`<uid>:<ssd>`, our key, design 4.1) plus train-level reason codes
 *  darwin_call     one row per public call: forecast and actual times, platform,
 *                  cancelled flag. Keyed by rid + tiploc + working time as sent
 *
 * Raw messages are never stored (about 5 GB a day). Events are queued and
 * written in one short transaction per flush (every 2 s from the worker, or
 * sooner when the queue is long), because this file is shared with the
 * TRUST/TD pipeline and `schedule:update` (#20: keep write locks short).
 * Rows older than yesterday's run date are pruned by `prune`.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Metrics } from '../engine/metrics.ts';
import type { DarwinEvent } from './parse.ts';
import { REASON_SCHEMA_SQL } from './reasons.ts';

export const DARWIN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS darwin_service (
  rid TEXT PRIMARY KEY,
  service_id TEXT NOT NULL,
  ssd TEXT NOT NULL,
  train_id TEXT,
  toc TEXT,
  passenger INTEGER NOT NULL DEFAULT 1,
  cancel_reason INTEGER,
  late_reason INTEGER,
  deactivated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS darwin_service_sid ON darwin_service(service_id);
CREATE INDEX IF NOT EXISTS darwin_service_ssd ON darwin_service(ssd);

CREATE TABLE IF NOT EXISTS darwin_call (
  rid TEXT NOT NULL,
  tpl TEXT NOT NULL,
  wt TEXT NOT NULL,
  pta INTEGER, ptd INTEGER,
  arr_et INTEGER, arr_at INTEGER,
  dep_et INTEGER, dep_at INTEGER,
  delayed INTEGER NOT NULL DEFAULT 0,
  plat TEXT,
  plat_hidden INTEGER NOT NULL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (rid, tpl, wt)
) WITHOUT ROWID;
`;

/** queue length that triggers an early flush (a backlog after a restart arrives much faster than live) */
export const DARWIN_FLUSH_AT = 2000;

export function applyDarwinSchema(db: DatabaseSync): void {
  db.exec(DARWIN_SCHEMA_SQL);
  db.exec(REASON_SCHEMA_SQL);
}

export const serviceIdOf = (uid: string, ssd: string): string => `${uid}:${ssd}`;

function statements(db: DatabaseSync) {
  return {
    knownService: db.prepare('SELECT 1 AS x FROM service WHERE service_id = ?'),
    sched: db.prepare(
      `INSERT INTO darwin_service (rid, service_id, ssd, train_id, toc, passenger, cancel_reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rid) DO UPDATE SET service_id = excluded.service_id, ssd = excluded.ssd, train_id = excluded.train_id, toc = excluded.toc,
         passenger = excluded.passenger, cancel_reason = excluded.cancel_reason, deactivated = 0, updated_at = excluded.updated_at`,
    ),
    schedCall: db.prepare(
      `INSERT INTO darwin_call (rid, tpl, wt, pta, ptd, cancelled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rid, tpl, wt) DO UPDATE SET pta = excluded.pta, ptd = excluded.ptd, cancelled = excluded.cancelled, updated_at = excluded.updated_at`,
    ),
    callKeys: db.prepare('SELECT tpl, wt FROM darwin_call WHERE rid = ?'),
    dropCall: db.prepare('DELETE FROM darwin_call WHERE rid = ? AND tpl = ? AND wt = ?'),
    status: db.prepare(
      `INSERT INTO darwin_service (rid, service_id, ssd, late_reason, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rid) DO UPDATE SET late_reason = excluded.late_reason, updated_at = excluded.updated_at`,
    ),
    // a status update carries only what changed: keep earlier values where it is silent
    statusCall: db.prepare(
      `INSERT INTO darwin_call (rid, tpl, wt, arr_et, arr_at, dep_et, dep_at, delayed, plat, plat_hidden, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rid, tpl, wt) DO UPDATE SET arr_et = coalesce(excluded.arr_et, arr_et), arr_at = coalesce(excluded.arr_at, arr_at),
         dep_et = coalesce(excluded.dep_et, dep_et), dep_at = coalesce(excluded.dep_at, dep_at), delayed = excluded.delayed,
         plat = coalesce(excluded.plat, plat), plat_hidden = CASE WHEN excluded.plat IS NULL THEN plat_hidden ELSE excluded.plat_hidden END,
         updated_at = excluded.updated_at`,
    ),
    deactivate: db.prepare('UPDATE darwin_service SET deactivated = 1, updated_at = ? WHERE rid = ?'),
  };
}

export class DarwinStore {
  private readonly db: DatabaseSync;
  private readonly metrics: Metrics;
  private queue: Array<{ e: DarwinEvent; at: number }> = [];
  private known = new Set<string>();
  private readonly st: ReturnType<typeof statements>;
  flushes = 0;
  lastFlushMs = 0;

  constructor(db: DatabaseSync, metrics: Metrics) {
    this.db = db;
    this.metrics = metrics;
    applyDarwinSchema(db);
    this.st = statements(db);
  }

  /** Queue parsed events and count the join; writes happen in `flush`. */
  add(events: readonly DarwinEvent[], at: number): void {
    for (const e of events) {
      this.queue.push({ e, at });
      if (e.kind === 'ts') {
        this.metrics.inc('darwin.ts');
        if (this.isKnown(serviceIdOf(e.uid, e.ssd))) this.metrics.inc('darwin.ts_joined');
      } else if (e.kind === 'schedule') {
        this.metrics.inc('darwin.schedules');
        if (e.passenger && this.isKnown(serviceIdOf(e.uid, e.ssd))) this.metrics.inc('darwin.schedules_joined');
      } else this.metrics.inc('darwin.deactivated');
    }
    if (this.queue.length >= DARWIN_FLUSH_AT) this.flush();
  }

  get pending(): number {
    return this.queue.length;
  }

  /** a service we hold (`service` table); positive answers are cached until `prune` */
  isKnown(serviceId: string): boolean {
    if (this.known.has(serviceId)) return true;
    if (!this.st.knownService.get(serviceId)) return false;
    this.known.add(serviceId);
    return true;
  }

  /** Write the queue in one transaction. Returns the number of events written. */
  flush(): number {
    if (!this.queue.length) return 0;
    const q = this.queue;
    this.queue = [];
    const t0 = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { e, at } of q) this.write(e, at);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.metrics.inc('darwin.flush_errors');
      // keep the events for the next flush (a busy lock passes); `commit()` must not run after a failed flush
      this.queue = q.concat(this.queue);
      throw err;
    }
    this.flushes++;
    this.lastFlushMs = Date.now() - t0;
    return q.length;
  }

  private write(e: DarwinEvent, at: number): void {
    const st = this.st;
    if (e.kind === 'schedule') {
      st.sched.run(e.rid, serviceIdOf(e.uid, e.ssd), e.ssd, e.trainId, e.toc, e.passenger ? 1 : 0, e.cancelReason, at);
      // a schedule message replaces the train's schedule: drop calls it no longer has
      const keep = new Set(e.calls.map((c) => `${c.tpl}|${c.wt}`));
      for (const r of st.callKeys.all(e.rid) as Array<{ tpl: string; wt: string }>) {
        if (!keep.has(`${r.tpl}|${r.wt}`)) st.dropCall.run(e.rid, r.tpl, r.wt);
      }
      for (const c of e.calls) st.schedCall.run(e.rid, c.tpl, c.wt, c.pta, c.ptd, c.cancelled ? 1 : 0, at);
    } else if (e.kind === 'ts') {
      st.status.run(e.rid, serviceIdOf(e.uid, e.ssd), e.ssd, e.lateReason, at);
      for (const c of e.calls) {
        st.statusCall.run(e.rid, c.tpl, c.wt, c.arrEt, c.arrAt, c.depEt, c.depAt, c.delayed ? 1 : 0, c.plat, c.platHidden ? 1 : 0, at);
      }
    } else {
      // only the map learned from schedule and TS messages says which service this was
      const r = st.deactivate.run(at, e.rid);
      if (r.changes) this.metrics.inc('darwin.deactivated_known');
    }
  }

  /** Drop Darwin rows for run dates before `oldestSsd` (YYYY-MM-DD); clears the join cache. */
  prune(oldestSsd: string): number {
    this.known.clear();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM darwin_call WHERE rid IN (SELECT rid FROM darwin_service WHERE ssd < ?)').run(oldestSsd);
      const r = this.db.prepare('DELETE FROM darwin_service WHERE ssd < ?').run(oldestSsd);
      this.db.exec('COMMIT');
      return Number(r.changes);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Running services (our `service` table) with a report since `since`, and how many have a Darwin RID:
   * design M3-AC1. Services that stopped reporting stay 'running' for a while, so they are left out.
   */
  runningWithRid(since: number): { running: number; withRid: number } {
    const r = this.db
      .prepare(
        `SELECT count(*) AS running, sum(EXISTS (SELECT 1 FROM darwin_service d WHERE d.service_id = s.service_id)) AS with_rid
         FROM service s WHERE s.status = 'running' AND s.last_report_at >= ?`,
      )
      .get(since) as { running: number; with_rid: number | null };
    return { running: r.running, withRid: r.with_rid ?? 0 };
  }

  counts(): { services: number; calls: number } {
    const s = this.db.prepare('SELECT count(*) AS n FROM darwin_service').get() as { n: number };
    const c = this.db.prepare('SELECT count(*) AS n FROM darwin_call').get() as { n: number };
    return { services: s.n, calls: c.n };
  }
}
