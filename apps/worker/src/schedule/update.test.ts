/** Daily SCHEDULE updates (spike report §6.5) on fixtures: no network. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { MIN } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import type { TrustEvent } from '../parse/trust.ts';
import { ScheduleStore } from './store.ts';
import { applyScheduleUpdate, lastSequence, recordScheduleHeader, updateDayFor } from './update.ts';

const fixture = (f: string) => fileURLToPath(new URL(`../../fixtures/${f}`, import.meta.url));
const FULL = fixture('schedule.jsonl'); // header: full, sequence 1
const UPDATE = fixture('schedule-update.jsonl'); // header: update, sequence 2

const tmp = () => mkdtempSync(join(tmpdir(), 'gbtt-sched-'));
/** A copy of the update fixture with another header sequence/type. */
function withHeader(dir: string, sequence: number, type = 'update'): string {
  const lines = readFileSync(UPDATE, 'utf8').split('\n');
  const h = JSON.parse(lines[0]!) as { JsonTimetableV1: { Metadata: { type: string; sequence: number } } };
  h.JsonTimetableV1.Metadata = { type, sequence };
  const p = join(dir, `update-${type}-${sequence}.jsonl`);
  writeFileSync(p, [JSON.stringify(h), ...lines.slice(1)].join('\n'));
  return p;
}

async function loadedFull(path = ':memory:') {
  const db = openDb(path);
  const counts = await new ScheduleStore(db).loadFile(FULL);
  recordScheduleHeader(db, counts.header!, 0);
  return db;
}

const rowCounts = (db: DatabaseSync) =>
  db.prepare('SELECT (SELECT count(*) FROM schedule) AS s, (SELECT count(*) FROM schedule_location) AS l, (SELECT count(*) FROM corpus) AS c').get();

describe('SCHEDULE daily update (spike §6.5)', () => {
  it('the full load records its header sequence in meta', async () => {
    const db = await loadedFull();
    assert.equal(lastSequence(db), 1);
  });

  it('applies inserts, deletes and STP overlays, then records the new sequence', async () => {
    const db = await loadedFull();
    const store = new ScheduleStore(db);
    assert.equal(store.resolve('C10001', '2026-11-16')!.rec.stp, 'O'); // Monday overlay before
    assert.equal(store.resolve('N70001', '2026-11-19'), null);
    const r = await applyScheduleUpdate(db, UPDATE);
    assert.equal(r.status, 'applied');
    assert.equal(lastSequence(db), 2);
    // Delete transaction: the Monday overlay is gone, the permanent schedule applies again
    assert.equal(store.resolve('C10001', '2026-11-16')!.rec.stp, 'P');
    // new short-term cancellation on Wednesday
    assert.equal(store.resolve('C10001', '2026-11-18')!.cancelled, true);
    // new overlay on Friday wins over the permanent schedule
    assert.equal(store.resolve('C10001', '2026-11-20')!.rec.locations[0]!.dep, '0820');
    assert.equal(store.resolve('C10001', '2026-11-19')!.rec.stp, 'P');
    // new STP service
    const n = store.resolve('N70001', '2026-11-19')!;
    assert.equal(n.rec.stp, 'N');
    assert.equal(n.rec.headcode, '2D70');
    // the TIPLOC repeated in the update does not add a second CORPUS row
    assert.equal((db.prepare("SELECT count(*) AS n FROM corpus WHERE tiploc = 'WATRLMN'").get() as { n: number }).n, 1);
  });

  it('running the same file twice is a no-op', async () => {
    const db = await loadedFull();
    assert.equal((await applyScheduleUpdate(db, UPDATE)).status, 'applied');
    const before = rowCounts(db);
    const again = await applyScheduleUpdate(db, UPDATE);
    assert.deepEqual(again, { status: 'already-applied', sequence: 2 });
    assert.deepEqual(rowCounts(db), before);
  });

  it('re-applying the lines themselves is idempotent (a crash part way, then a re-run)', async () => {
    const db = await loadedFull();
    await new ScheduleStore(db).loadFile(UPDATE);
    const once = rowCounts(db);
    assert.equal(lastSequence(db), 1, 'a bare load does not move the sequence');
    assert.equal((await applyScheduleUpdate(db, UPDATE)).status, 'applied');
    assert.deepEqual(rowCounts(db), once);
  });

  it('detects a missed day and leaves the store untouched', async () => {
    const dir = tmp();
    try {
      const db = await loadedFull();
      const before = rowCounts(db);
      const r = await applyScheduleUpdate(db, withHeader(dir, 4));
      assert.deepEqual(r, { status: 'gap', sequence: 4, last: 1, missed: 2 });
      assert.equal(lastSequence(db), 1);
      assert.deepEqual(rowCounts(db), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an older file (today\'s not published yet) and a full extract', async () => {
    const dir = tmp();
    try {
      const db = await loadedFull();
      await applyScheduleUpdate(db, UPDATE);
      assert.deepEqual(await applyScheduleUpdate(db, withHeader(dir, 1)), { status: 'stale', sequence: 1, last: 2 });
      assert.equal((await applyScheduleUpdate(db, withHeader(dir, 3, 'full'))).status, 'bad-file');
      assert.equal(lastSequence(db), 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to a baseline sequence when meta has none (stores loaded before sequences were kept)', async () => {
    const db = openDb(':memory:');
    await new ScheduleStore(db).loadFile(FULL); // no recordScheduleHeader
    assert.equal(lastSequence(db), null);
    assert.equal((await applyScheduleUpdate(db, UPDATE, { baselineSequence: 0 })).status, 'gap');
    assert.equal((await applyScheduleUpdate(db, UPDATE, { baselineSequence: 1 })).status, 'applied');
    assert.equal(lastSequence(db), 2);
  });

  it('picks the file named after yesterday in UK time (observed 17 Nov 2026: toc-update-mon was published Tue 00:30 with the same sequence as the full extract that day)', () => {
    assert.equal(updateDayFor(Date.UTC(2026, 10, 17, 5, 30)), 'mon'); // Tue 05:30 GMT -> Monday's file
    assert.equal(updateDayFor(Date.UTC(2026, 10, 16, 0, 1)), 'sun'); // Mon 00:01 GMT -> Sunday's file
    assert.equal(updateDayFor(Date.UTC(2026, 6, 2, 4, 30)), 'wed'); // Thu 05:30 BST -> Wednesday's file
  });
});

describe('SCHEDULE update while the worker runs', () => {
  const activation = (trainId: string, uid: string, originDep: number): TrustEvent => ({
    type: 'activation', trainId, trainUid: uid, scheduleStartDate: '2026-11-19', scheduleType: 'N', scheduleSource: 'C', originStanox: '87701', originDep, tocId: '84', msgTime: originDep - 30 * MIN,
  });

  it('a running worker resolves the next activation against the new schedules, without a restart', async () => {
    const dir = tmp();
    const path = join(dir, 'gbtt.sqlite');
    try {
      const setup = await loadedFull(path);
      const loc = setup.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
      loc.run('WATRLMN', '87701', 'WAT', 'London Waterloo', 51.5031, -0.1132);
      loc.run('CLPHMJM', '87219', 'CLJ', 'Clapham Junction', 51.4642, -0.1703);
      loc.run('WDON', '87212', null, 'Wimbledon', 51.4214, -0.2064);
      loc.run('YORK', '86101', 'YRK', 'York', 51.3185, -0.557);
      setup.close();

      const worker = openDb(path);
      const p = new Pipeline(worker);
      const dep = Date.UTC(2026, 10, 19, 9, 15); // Thursday 19 Nov 09:15
      p.trust.handle(activation('872D70MT19', 'N70001', dep), dep - 30 * MIN);
      assert.equal(p.metrics.get('trust.activation_unresolved'), 1);

      // the CLI's own connection, as under launchd
      const cli = openDb(path);
      assert.equal((await applyScheduleUpdate(cli, UPDATE)).status, 'applied');
      cli.close();

      p.trust.handle(activation('872D70MT19', 'N70001', dep), dep - 29 * MIN);
      assert.equal(p.metrics.get('trust.activation_resolved'), 1);
      assert.equal(p.state.byTrain('872D70MT19')?.serviceId, 'N70001:2026-11-19');
      worker.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the write lock free between short transactions, so the worker is not starved', async () => {
    const db = await loadedFull();
    const events: Array<[string, number]> = [];
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      exec(sql);
      events.push([sql, performance.now()]);
    };
    assert.equal((await applyScheduleUpdate(db, UPDATE, { batch: { maxTxMs: 0, pauseMs: 25 } })).status, 'applied');
    const gaps = events.flatMap(([sql, at], i) => (sql.startsWith('BEGIN') && events[i - 1]?.[0] === 'COMMIT' ? [at - events[i - 1]![1]] : []));
    assert.ok(gaps.length > 3, `${gaps.length} transactions after the first`);
    for (const g of gaps) assert.ok(g >= 20, `lock re-taken after ${g.toFixed(1)} ms`);
  });

  it('waits for another writer\'s lock (busy_timeout) instead of failing with SQLITE_BUSY', async () => {
    const dir = tmp();
    const path = join(dir, 'gbtt.sqlite');
    try {
      (await loadedFull(path)).close();
      // Another process stands in for the worker: it holds the write lock for 400 ms.
      const holder = new Worker(
        `const { DatabaseSync } = require('node:sqlite');
         const { parentPort, workerData } = require('node:worker_threads');
         const db = new DatabaseSync(workerData);
         db.exec('BEGIN IMMEDIATE');
         db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('busy_test', 'x')").run();
         parentPort.postMessage('locked');
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
         db.exec('COMMIT');
         db.close();`,
        { eval: true, workerData: path },
      );
      const exited = new Promise((resolve) => holder.once('exit', resolve));
      await new Promise<void>((resolve, reject) => {
        holder.once('message', () => resolve());
        holder.once('error', reject);
      });
      // a connection without a busy timeout fails straight away ...
      const bare = new DatabaseSync(path);
      assert.throws(() => bare.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('bare', 'x')"), /locked|busy/i);
      bare.close();
      // ... while openDb's connection waits for the lock and then applies the whole update
      const t0 = Date.now();
      const db = openDb(path);
      const r = await applyScheduleUpdate(db, UPDATE);
      assert.equal(r.status, 'applied');
      assert.ok(Date.now() - t0 >= 100, 'it waited for the other writer');
      assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'busy_test'").get() as { value: string }).value, 'x');
      db.close();
      await exited;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
