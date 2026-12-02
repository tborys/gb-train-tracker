/**
 * Daily SCHEDULE updates (spike report §6.5).
 *
 * Network Rail publishes one update file per day (CIF_ALL_UPDATE_DAILY,
 * toc-update-<mon..sun>), overnight. Each file holds the day's Create and
 * Delete transactions and a header with a sequence number that goes up by one
 * per day. Files are only kept for a week (the next Monday's file replaces
 * this Monday's), so a missed day cannot be caught up from the update files
 * alone: the fix is a full reload (`npm run refdata`).
 *
 * The applied sequence is kept in `meta`, so:
 *  - sequence = last + 1 -> apply, record it;
 *  - sequence = last     -> already applied, no-op (running twice is safe);
 *  - sequence < last     -> an old file (today's not published yet), refuse;
 *  - sequence > last + 1 -> a day was missed, refuse: full reload needed.
 *
 * The worker keeps running meanwhile. It resolves every TRUST activation
 * against the store (`ScheduleStore.resolve` reads SQLite each time), so new
 * schedules apply from the next activation without a restart. To keep the
 * worker's own writes flowing, the update writes in short transactions with
 * the lock left free between them (`writeInShortTransactions` in store.ts).
 */
import type { DatabaseSync } from 'node:sqlite';
import { readScheduleHeader, ScheduleStore, type BatchOptions, type LoadCounts, type ScheduleHeader } from './store.ts';

export const META = {
  sequence: 'schedule_sequence',
  type: 'schedule_type',
  timestamp: 'schedule_timestamp',
  appliedAt: 'schedule_applied_at',
} as const;

export type UpdateOutcome =
  | { status: 'applied'; sequence: number; previous: number | null; counts: LoadCounts }
  | { status: 'already-applied'; sequence: number }
  | { status: 'stale'; sequence: number; last: number }
  | { status: 'gap'; sequence: number; last: number; missed: number }
  | { status: 'bad-file'; reason: string };

export function lastSequence(db: DatabaseSync): number | null {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(META.sequence) as { value: string } | undefined;
  return r && /^\d+$/.test(r.value) ? Number(r.value) : null;
}

/** Record the header of a file just loaded (full extract or update). */
export function recordScheduleHeader(db: DatabaseSync, h: ScheduleHeader, now: number): void {
  const set = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  if (h.sequence !== undefined) set.run(META.sequence, String(h.sequence));
  if (h.type) set.run(META.type, h.type);
  if (h.timestamp !== undefined) set.run(META.timestamp, String(h.timestamp));
  set.run(META.appliedAt, new Date(now).toISOString());
}

export interface ApplyOptions {
  now?: number;
  /** sequence to compare against when `meta` has none yet (e.g. the header of the full extract the store was loaded from) */
  baselineSequence?: number | null;
  batch?: BatchOptions;
}

/** Check the update file's sequence against the store, then apply it. */
export async function applyScheduleUpdate(db: DatabaseSync, path: string, opts: ApplyOptions = {}): Promise<UpdateOutcome> {
  const h = await readScheduleHeader(path);
  if (!h) return { status: 'bad-file', reason: 'no JsonTimetableV1 header on the first line' };
  if (h.type !== 'update') return { status: 'bad-file', reason: `header type is ${JSON.stringify(h.type)}, expected "update"` };
  if (h.sequence === undefined) return { status: 'bad-file', reason: 'header has no sequence number' };
  const last = lastSequence(db) ?? opts.baselineSequence ?? null;
  if (last !== null) {
    if (h.sequence === last) return { status: 'already-applied', sequence: h.sequence };
    if (h.sequence < last) return { status: 'stale', sequence: h.sequence, last };
    if (h.sequence > last + 1) return { status: 'gap', sequence: h.sequence, last, missed: h.sequence - last - 1 };
  }
  const counts = await new ScheduleStore(db).loadFile(path, opts.batch);
  // only after every line is in: a crash part way leaves the old sequence, and a re-run applies the whole (idempotent) file again
  recordScheduleHeader(db, h, opts.now ?? Date.now());
  return { status: 'applied', sequence: h.sequence, previous: last, counts };
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type UpdateDay = (typeof DAYS)[number];

/**
 * The weekday (UK local) of the newest update file at `now`. Files are named
 * after the day before they are published: toc-update-mon is published around
 * 00:30 UK time on Tuesday and carries the same sequence number as Tuesday's
 * full extract (checked against the live feed on 17 Nov 2026).
 */
export function updateDayFor(now: number): UpdateDay {
  const wd = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' }).format(new Date(now - 24 * 60 * 60_000)).toLowerCase().slice(0, 3);
  const d = DAYS.find((x) => x === wd);
  if (!d) throw new Error(`unexpected weekday ${wd}`);
  return d;
}

export const isUpdateDay = (s: string): s is UpdateDay => (DAYS as readonly string[]).includes(s);
