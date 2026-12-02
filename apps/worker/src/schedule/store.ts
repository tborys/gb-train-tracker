/** Local schedule store (SQLite): SCHEDULE full/update files plus VSTP. */
import { closeSync, createReadStream, openSync, readSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseCifLine } from './cif.ts';
import { pickVariant } from './rules.ts';
import type { ScheduleRecord, Stp } from './types.ts';

export interface LoadCounts {
  schedules: number;
  deletes: number;
  tiplocs: number;
  malformed: number;
  other: number;
  /** the file's JsonTimetableV1 header (type full/update, sequence, extract timestamp) */
  header?: ScheduleHeader;
}

export interface ScheduleHeader {
  type?: string;
  sequence?: number;
  timestamp?: number;
}

const isGzip = (path: string): boolean => {
  const fd = openSync(path, 'r');
  try {
    const b = Buffer.alloc(2);
    return readSync(fd, b, 0, 2, 0) === 2 && b[0] === 0x1f && b[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
};

/** Lines of a (optionally gzipped) SCHEDULE JSON file. */
export function scheduleFileLines(path: string): AsyncIterable<string> {
  const stream = isGzip(path) ? createReadStream(path).pipe(createGunzip()) : createReadStream(path);
  return createInterface({ input: stream, crlfDelay: Infinity });
}

/** The header of a SCHEDULE file (its first line), without reading the rest. */
export async function readScheduleHeader(path: string): Promise<ScheduleHeader | undefined> {
  for await (const line of scheduleFileLines(path)) {
    const p = parseCifLine(line);
    if (p?.kind === 'header') return { type: p.type, sequence: p.sequence, timestamp: p.timestamp };
    if (p?.kind !== 'other') return undefined;
  }
  return undefined;
}

/**
 * Writes beside the live worker (another process on the same file) close each
 * transaction after `MAX_TX_MS`, then leave the lock free for `PAUSE_MS`. The
 * pause matters more than the batch size: SQLite's busy handler polls a
 * waiting writer at most every 100 ms, so committing and re-taking the lock at
 * once starved the worker past its busy timeout (17 Nov: one TRUST message lost).
 */
export const MAX_TX_MS = 50;
export const PAUSE_MS = 120;

export interface BatchOptions {
  maxTxMs?: number;
  pauseMs?: number;
}

/** For a full reload with nothing else writing: long transactions, no pause. */
export const BULK: BatchOptions = { maxTxMs: 1000, pauseMs: 0 };

/** Run `apply` for each item in short write transactions with a pause between them. */
export async function writeInShortTransactions<T>(
  db: DatabaseSync,
  items: Iterable<T> | AsyncIterable<T>,
  apply: (item: T) => void,
  opts: BatchOptions = {},
): Promise<void> {
  const maxTxMs = opts.maxTxMs ?? MAX_TX_MS;
  const pauseMs = opts.pauseMs ?? PAUSE_MS;
  let opened = 0;
  try {
    for await (const item of items) {
      if (!db.isTransaction) {
        // IMMEDIATE takes the write lock up front, so a busy database is waited for (busy_timeout)
        db.exec('BEGIN IMMEDIATE');
        opened = Date.now();
      }
      apply(item);
      if (Date.now() - opened >= maxTxMs) {
        db.exec('COMMIT');
        await sleep(pauseMs);
      }
    }
    if (db.isTransaction) db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export class ScheduleStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(rec: ScheduleRecord, source: 'cif' | 'vstp' = 'cif'): void {
    const db = this.db;
    db.prepare('DELETE FROM schedule WHERE uid = ? AND start_date = ? AND stp = ?').run(rec.uid, rec.startDate, rec.stp);
    const r = db
      .prepare(
        'INSERT INTO schedule (uid, stp, start_date, end_date, days_runs, bank_holiday, train_status, category, headcode, atoc, source, power_type, timing_load) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        rec.uid, rec.stp, rec.startDate, rec.endDate, rec.daysRuns, rec.bankHoliday ?? null, rec.trainStatus ?? null, rec.category ?? null, rec.headcode ?? null, rec.atoc ?? null, source,
        rec.powerType ?? null, rec.timingLoad ?? null,
      );
    const id = Number(r.lastInsertRowid);
    const ins = db.prepare(
      'INSERT INTO schedule_location (schedule_id, seq, tiploc, arr, dep, pass, public_arr, public_dep, platform) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    rec.locations.forEach((l, seq) =>
      ins.run(id, seq, l.tiploc, l.arr ?? null, l.dep ?? null, l.pass ?? null, l.publicArr ?? null, l.publicDep ?? null, l.platform ?? null),
    );
  }

  remove(uid: string, startDate: string, stp: Stp): void {
    this.db.prepare('DELETE FROM schedule WHERE uid = ? AND start_date = ? AND stp = ?').run(uid, startDate, stp);
  }

  variants(uid: string): ScheduleRecord[] {
    type Row = Record<string, string | number | null>;
    const rows = this.db.prepare('SELECT * FROM schedule WHERE uid = ?').all(uid) as Row[];
    return rows.map((r) => {
      const locs = this.db.prepare('SELECT * FROM schedule_location WHERE schedule_id = ? ORDER BY seq').all(r.id!) as Row[];
      const opt = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
      return {
        uid: String(r.uid),
        stp: String(r.stp) as Stp,
        startDate: String(r.start_date),
        endDate: String(r.end_date),
        daysRuns: String(r.days_runs),
        bankHoliday: opt(r.bank_holiday),
        trainStatus: opt(r.train_status),
        category: opt(r.category),
        headcode: opt(r.headcode),
        atoc: opt(r.atoc),
        powerType: opt(r.power_type),
        timingLoad: opt(r.timing_load),
        locations: locs.map((l) => ({
          tiploc: String(l.tiploc),
          arr: opt(l.arr),
          dep: opt(l.dep),
          pass: opt(l.pass),
          publicArr: opt(l.public_arr),
          publicDep: opt(l.public_dep),
          platform: opt(l.platform),
        })),
      };
    });
  }

  /** The schedule that applies to `uid` on `runDate`, after STP precedence. */
  resolve(uid: string, runDate: string): { rec: ScheduleRecord; cancelled: boolean } | null {
    return pickVariant(this.variants(uid), runDate);
  }

  loadLines(lines: Iterable<string>): LoadCounts {
    const counts: LoadCounts = { schedules: 0, deletes: 0, tiplocs: 0, malformed: 0, other: 0 };
    this.db.exec('BEGIN');
    try {
      for (const line of lines) this.applyLine(line, counts);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return counts;
  }

  /**
   * Stream a (optionally gzipped) SCHEDULE JSON file in short transactions
   * (see `writeInShortTransactions`). Each line is idempotent (insert =
   * replace by uid/start date/STP, delete by the same key), so re-applying a
   * file after a crash part way through gives the same result.
   */
  async loadFile(path: string, opts: BatchOptions = {}): Promise<LoadCounts> {
    const counts: LoadCounts = { schedules: 0, deletes: 0, tiplocs: 0, malformed: 0, other: 0 };
    await writeInShortTransactions(this.db, scheduleFileLines(path), (line) => this.applyLine(line, counts), opts);
    return counts;
  }

  private applyLine(line: string, counts: LoadCounts): void {
    const p = parseCifLine(line);
    if (!p) counts.malformed++;
    else if (p.kind === 'header') counts.header = { type: p.type, sequence: p.sequence, timestamp: p.timestamp };
    else if (p.kind === 'schedule') {
      this.upsert(p.rec, 'cif');
      counts.schedules++;
    } else if (p.kind === 'delete') {
      this.remove(p.uid, p.startDate, p.stp);
      counts.deletes++;
    } else if (p.kind === 'tiploc') {
      // TIPLOC records also carry STANOX/CRS: keep them as CORPUS-like rows,
      // once per TIPLOC (CORPUS itself, or an earlier file, may have it already)
      this.db
        .prepare('INSERT INTO corpus (tiploc, stanox, crs, name) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM corpus WHERE tiploc = ?)')
        .run(p.tiploc, p.stanox ?? null, p.crs ?? null, p.name ?? null, p.tiploc);
      counts.tiplocs++;
    } else counts.other++;
  }
}
