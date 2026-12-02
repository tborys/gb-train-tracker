/**
 * Batched local writes (design §2.1, M1-AC15): changed positions are upserted
 * in one transaction at most every 5 s; removed trains are deleted; the
 * heartbeat row is written every 60 s.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PositionRow } from './positions.ts';

export const POSITION_INTERVAL_MS = 5_000;
export const HEARTBEAT_INTERVAL_MS = 60_000;

export class PositionWriter {
  private readonly db: DatabaseSync;
  private last = new Map<string, string>();
  writes = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
    for (const r of db.prepare('SELECT service_id FROM train_position').all() as Array<{ service_id: string }>) this.last.set(r.service_id, '');
  }

  /** Write the current set of positions; returns counts. */
  flush(rows: PositionRow[], now: number): { upserted: number; deleted: number; failed: number } {
    const seen = new Set<string>();
    const changed: PositionRow[] = [];
    for (const r of rows) {
      seen.add(r.serviceId);
      const key = `${r.lat},${r.lon},${r.bearing},${r.method},${r.observedAt},${r.positionText},${r.delayMin},${r.fromTiploc},${r.toTiploc},${r.runMs}`;
      if (this.last.get(r.serviceId) !== key) {
        changed.push(r);
        this.last.set(r.serviceId, key);
      }
    }
    const gone = [...this.last.keys()].filter((id) => !seen.has(id));
    if (!changed.length && !gone.length) return { upserted: 0, deleted: 0, failed: 0 };
    const up = this.db.prepare(
      `INSERT INTO train_position (service_id, lat, lon, bearing, method, observed_at, computed_at, position_text, from_tiploc, to_tiploc, delay_min, run_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(service_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, bearing = excluded.bearing, method = excluded.method,
         observed_at = excluded.observed_at, computed_at = excluded.computed_at, position_text = excluded.position_text,
         from_tiploc = excluded.from_tiploc, to_tiploc = excluded.to_tiploc, delay_min = excluded.delay_min, run_ms = excluded.run_ms`,
    );
    const del = this.db.prepare('DELETE FROM train_position WHERE service_id = ?');
    let failed = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of changed) {
        // One bad row (e.g. its service row was pruned) must not lose the batch or crash the worker.
        try {
          up.run(r.serviceId, r.lat, r.lon, r.bearing, r.method, r.observedAt, now, r.positionText, r.fromTiploc ?? null, r.toTiploc ?? null, r.delayMin, r.runMs == null ? null : Math.round(r.runMs));
        } catch {
          this.last.delete(r.serviceId);
          failed++;
        }
      }
      for (const id of gone) {
        del.run(id);
        this.last.delete(id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.writes++;
    return { upserted: changed.length - failed, deleted: gone.length, failed };
  }

  /**
   * Heartbeat row. `lastFeedAt` (live mode) is stored as `stats.last_feed_at`
   * so the web can pause on feed silence as well as a stale heartbeat.
   */
  heartbeat(now: number, mode: 'live' | 'mock', stats: Record<string, number>, lastFeedAt?: number): void {
    if (lastFeedAt !== undefined) stats = { ...stats, last_feed_at: lastFeedAt };
    this.db
      .prepare(
        "INSERT INTO worker_heartbeat (component, last_seen, mode, stats) VALUES ('feed-worker', ?, ?, ?) ON CONFLICT(component) DO UPDATE SET last_seen = excluded.last_seen, mode = excluded.mode, stats = excluded.stats",
      )
      .run(now, mode, JSON.stringify(stats));
  }

  /** Housekeeping: drop services older than yesterday; returns their ids. */
  prune(today: string): string[] {
    const rows = this.db.prepare("DELETE FROM service WHERE run_date < date(?, '-1 day') RETURNING service_id").all(today) as Array<{ service_id: string }>;
    return rows.map((r) => r.service_id);
  }
}
