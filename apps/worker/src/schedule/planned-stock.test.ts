/** Planned stock (power type, timing load): parsed, stored, migrated into an older store and backfilled. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { SCHEMA_SQL } from '@gbtt/shared/db-schema';
import { openDb } from '../db.ts';
import { parseCifLine } from './cif.ts';
import { parseVstp } from './vstp.ts';
import { ScheduleStore } from './store.ts';
import { backfillServiceStock, loadPlannedStock } from './planned-stock.ts';

const fxPath = (f: string) => fileURLToPath(new URL(`../../fixtures/${f}`, import.meta.url));
const fx = (f: string) => readFileSync(fxPath(f), 'utf8');

describe('planned stock in SCHEDULE and VSTP', () => {
  it('CIF: power type and timing load from schedule_segment; null stays absent', () => {
    const lines = fx('schedule.jsonl').split('\n');
    const recs = lines.map(parseCifLine).flatMap((p) => (p?.kind === 'schedule' ? [p.rec] : []));
    const p = recs.find((r) => r.uid === 'C10001' && r.stp === 'P')!;
    assert.deepEqual([p.powerType, p.timingLoad], ['EMU', '450']);
    const noLoad = recs.find((r) => r.uid === 'C10009')!;
    assert.equal(noLoad.timingLoad, undefined);
  });

  it('VSTP: power type and timing load from the first schedule segment', () => {
    const r = parseVstp(fx('vstp-create.json'));
    assert.equal(r?.kind, 'create');
    if (r?.kind === 'create') assert.deepEqual([r.rec.powerType, r.rec.timingLoad], ['EMU', '701']);
  });

  it('the store keeps it per variant, so STP precedence picks the overlay\'s stock', () => {
    const store = new ScheduleStore(openDb(':memory:'));
    store.loadLines(fx('schedule.jsonl').split('\n'));
    assert.equal(store.resolve('C10001', '2026-11-18')!.rec.timingLoad, '450'); // Wednesday: permanent
    assert.equal(store.resolve('C10001', '2026-11-16')!.rec.timingLoad, '444'); // Monday: overlay
    const v = parseVstp(fx('vstp-create.json'));
    if (v?.kind === 'create') store.upsert(v.rec, 'vstp');
    assert.equal(store.resolve('Y12345', '2026-11-16')!.rec.timingLoad, '701');
  });
});

/** A store as the live worker created it before the columns existed. */
function v1Store(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA_SQL.replace(/,\s*power_type TEXT,\s*timing_load TEXT/g, ''));
  db.exec("INSERT INTO service (service_id, train_uid, run_date, status) VALUES ('C10001:2026-11-16', 'C10001', '2026-11-16', 'running')");
  db.close();
}

describe('local schema migration', () => {
  it('opening an older store adds the columns and keeps its rows; opening again is a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbtt-stock-'));
    try {
      const path = join(dir, 'old.sqlite');
      v1Store(path);
      const cols = (db: DatabaseSync, t: string) => (db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
      const before = new DatabaseSync(path);
      assert.ok(!cols(before, 'service').includes('power_type'), 'the fixture is an old store');
      before.close();
      for (let i = 0; i < 2; i++) {
        const db = openDb(path);
        for (const t of ['schedule', 'service']) assert.ok(cols(db, t).includes('power_type') && cols(db, t).includes('timing_load'), t);
        assert.equal((db.prepare('SELECT count(*) AS n FROM service').get() as { n: number }).n, 1);
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backfill of a store loaded before the stock was kept', () => {
  function oldLoad() {
    const db = openDb(':memory:');
    const store = new ScheduleStore(db);
    store.loadLines(fx('schedule.jsonl').split('\n'));
    const v = parseVstp(fx('vstp-create.json'));
    if (v?.kind === 'create') store.upsert(v.rec, 'vstp');
    db.exec('UPDATE schedule SET power_type = NULL, timing_load = NULL');
    const svc = db.prepare("INSERT INTO service (service_id, train_uid, run_date, status, updated_at) VALUES (?, ?, ?, 'running', 1)");
    svc.run('C10001:2026-11-16', 'C10001', '2026-11-16');
    svc.run('C10001:2026-11-18', 'C10001', '2026-11-18');
    svc.run('Y12345:2026-11-16', 'Y12345', '2026-11-16');
    return { db, store };
  }
  const stock = (db: DatabaseSync, id: string) => ({ ...(db.prepare('SELECT power_type, timing_load, updated_at FROM service WHERE service_id = ?').get(id) as Record<string, unknown>) });

  it('fills the SCHEDULE rows from the file, then the services from their schedule, and bumps updated_at', async () => {
    const { db, store } = oldLoad();
    const f = await loadPlannedStock(db, fxPath('schedule.jsonl'));
    assert.equal(f.schedules, 10);
    assert.ok(f.updated >= 2, `updated ${f.updated}`);
    assert.equal((db.prepare("SELECT count(*) AS n FROM schedule WHERE source = 'vstp' AND power_type IS NOT NULL").get() as { n: number }).n, 0, 'VSTP rows untouched');
    const s = await backfillServiceStock(db, store, 5000);
    assert.deepEqual(s, { missing: 3, updated: 2 });
    assert.deepEqual(stock(db, 'C10001:2026-11-16'), { power_type: 'EMU', timing_load: '444', updated_at: 5000 });
    assert.deepEqual(stock(db, 'C10001:2026-11-18'), { power_type: 'EMU', timing_load: '450', updated_at: 5000 });
    assert.deepEqual(stock(db, 'Y12345:2026-11-16'), { power_type: null, timing_load: null, updated_at: 1 });
  });

  it('a second run changes nothing', async () => {
    const { db, store } = oldLoad();
    await loadPlannedStock(db, fxPath('schedule.jsonl'));
    await backfillServiceStock(db, store, 5000);
    assert.equal((await loadPlannedStock(db, fxPath('schedule.jsonl'))).updated, 0);
    assert.deepEqual(await backfillServiceStock(db, store, 9000), { missing: 1, updated: 0 });
    assert.equal(stock(db, 'C10001:2026-11-16').updated_at, 5000);
  });

  it('leaves the write lock free between batches, so the worker is not starved', async () => {
    const { db, store } = oldLoad();
    const events: Array<[string, number]> = [];
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      exec(sql);
      events.push([sql, performance.now()]);
    };
    const opts = { maxTxMs: 0, pauseMs: 25 };
    assert.equal((await loadPlannedStock(db, fxPath('schedule.jsonl'), opts)).schedules, 10);
    assert.deepEqual(await backfillServiceStock(db, store, 5000, opts), { missing: 3, updated: 2 });
    const begins = events.filter(([sql]) => sql.startsWith('BEGIN')).length;
    assert.ok(begins > 10, `${begins} transactions`);
    for (let i = 1; i < events.length; i++) {
      const [sql, at] = events[i]!;
      const [prev, prevAt] = events[i - 1]!;
      if (sql.startsWith('BEGIN') && prev === 'COMMIT') assert.ok(at - prevAt >= 20, `lock re-taken after ${(at - prevAt).toFixed(1)} ms`);
    }
  });
});
