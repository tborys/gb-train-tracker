/**
 * One-off backfill of the planned stock (power type, timing load) into a store
 * loaded before those columns existed, without reloading it: the full reload
 * (`npm run refdata`) deletes every schedule, VSTP ones included, and resets
 * the daily update sequence.
 *
 * Safe while the worker runs: short write transactions with the lock left
 * free between them (`writeInShortTransactions` in store.ts). Running it
 * twice changes nothing.
 */
import type { DatabaseSync } from 'node:sqlite';
import { parseCifLine } from './cif.ts';
import { scheduleFileLines, writeInShortTransactions, type BatchOptions, type ScheduleStore } from './store.ts';

export interface StockFileCounts {
  schedules: number;
  updated: number;
}

/**
 * Set power_type / timing_load on the SCHEDULE rows a file describes, matched
 * by uid, start date and STP. Pass the full extract, then any daily update
 * applied after it, in order, so the newest version of each schedule wins.
 */
export async function loadPlannedStock(db: DatabaseSync, path: string, opts: BatchOptions = {}): Promise<StockFileCounts> {
  const upd = db.prepare(
    `UPDATE schedule SET power_type = ?1, timing_load = ?2
     WHERE uid = ?3 AND start_date = ?4 AND stp = ?5 AND source = 'cif' AND (power_type IS NOT ?1 OR timing_load IS NOT ?2)`,
  );
  const counts: StockFileCounts = { schedules: 0, updated: 0 };
  await writeInShortTransactions(
    db,
    scheduleFileLines(path),
    (line) => {
      const p = parseCifLine(line);
      if (p?.kind !== 'schedule') return;
      counts.schedules++;
      const r = p.rec;
      counts.updated += Number(upd.run(r.powerType ?? null, r.timingLoad ?? null, r.uid, r.startDate, r.stp).changes);
    },
    opts,
  );
  return counts;
}

export interface ServiceStockCounts {
  missing: number;
  updated: number;
}

/**
 * Copy the planned stock onto services materialised before it was stored.
 * Bumps updated_at so the Supabase publisher sends them on its next cycle.
 */
export async function backfillServiceStock(db: DatabaseSync, store: ScheduleStore, now: number, opts: BatchOptions = {}): Promise<ServiceStockCounts> {
  const rows = db.prepare('SELECT service_id, train_uid, run_date FROM service WHERE power_type IS NULL AND timing_load IS NULL').all() as Array<{
    service_id: string;
    train_uid: string;
    run_date: string;
  }>;
  const upd = db.prepare('UPDATE service SET power_type = ?, timing_load = ?, updated_at = ? WHERE service_id = ? AND power_type IS NULL AND timing_load IS NULL');
  const found: Array<[string, string | null, string | null]> = [];
  for (const r of rows) {
    const rec = store.resolve(r.train_uid, r.run_date)?.rec;
    if (rec?.powerType || rec?.timingLoad) found.push([r.service_id, rec.powerType ?? null, rec.timingLoad ?? null]);
  }
  let updated = 0;
  await writeInShortTransactions(db, found, ([id, pt, tl]) => (updated += Number(upd.run(pt, tl, now, id).changes)), opts);
  return { missing: rows.length, updated };
}
