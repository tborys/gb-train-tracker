import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIN } from '@gbtt/shared';
import { SCHEMA_SQL } from '@gbtt/shared/db-schema';
import { sqliteSource } from './sqlite-source.ts';
import { runSearch } from './search-query.ts';

const T = Date.UTC(2026, 10, 16, 8, 0);

function seed() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  const loc = db.prepare('INSERT INTO location (tiploc, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, 1)');
  loc.run('WATRLMN', 'WAT', 'London Waterloo', 51.5031, -0.1132);
  loc.run('YORK', 'YRK', 'York', 51.3185, -0.557);
  // after the PR #7 CRS fill: several station TIPLOCs per CRS
  for (const t of ['CLPHMJ1', 'CLPHMJC', 'CLPHMJM', 'CLPHMJW']) loc.run(t, 'CLJ', 'Clapham Junction', 51.4642, -0.1702);
  loc.run('KNGX', 'KGX', 'London Kings Cross', 51.5321, -0.1233);
  loc.run('KXTLSR', 'KGX', 'Kings Cross Thameslink', 51.5309, -0.1206);
  const svc = db.prepare(
    "INSERT INTO service (service_id, train_uid, run_date, headcode, operator_name, origin_tiploc, destination_tiploc, origin_dep, dest_arr, status, delay_min) VALUES (?, ?, '2026-11-16', ?, 'South Western Railway', 'WATRLMN', 'YORK', ?, ?, ?, ?)",
  );
  svc.run('C10001:2026-11-16', 'C10001', '2D10', T - 10 * MIN, T + 20 * MIN, 'running', 3);
  svc.run('C10002:2026-11-16', 'C10002', '2D12', T - 50 * MIN, T - 20 * MIN, 'running', 0);
  const call = db.prepare('INSERT INTO service_call (service_id, seq, tiploc, is_public, arr_sched, dep_sched, dep_actual) VALUES (?, ?, ?, 1, ?, ?, ?)');
  call.run('C10001:2026-11-16', 0, 'WATRLMN', null, T - 10 * MIN, T - 7 * MIN);
  call.run('C10001:2026-11-16', 1, 'YORK', T + 20 * MIN, null, null);
  const pos = db.prepare(
    "INSERT INTO train_position (service_id, lat, lon, bearing, method, observed_at, computed_at, position_text, delay_min) VALUES (?, 51.4, -0.3, 240, ?, ?, ?, 'Between London Waterloo and York', 3)",
  );
  pos.run('C10001:2026-11-16', 'td_berth', T - MIN, T);
  pos.run('C10002:2026-11-16', 'trust_interp', T - 15 * MIN, T); // stale
  db.prepare("INSERT INTO worker_heartbeat (component, last_seen, mode, stats) VALUES ('feed-worker', ?, 'live', '{\"trains\":2}')").run(T - 30_000);
  return db;
}

describe('sqlite data source (local live mode)', () => {
  it('snapshot: positions, live/estimated labels, faded stale trains, heartbeat', async () => {
    const s = await sqliteSource(seed()).snapshot(T);
    assert.equal(s.mode, 'sqlite');
    assert.equal(s.demo, false);
    assert.equal(s.paused, false);
    assert.equal(s.trains.length, 2);
    const a = s.trains.find((t) => t.headcode === '2D10')!;
    assert.equal(a.label, 'live');
    assert.equal(a.origin.name, 'London Waterloo');
    assert.equal(s.trains.find((t) => t.headcode === '2D12')!.state, 'faded');
    assert.deepEqual(s.stats, { trains: 2 });
  });

  it('planned stock: on the card and the map when stored, absent on a store from before the columns', async () => {
    const db = seed();
    db.exec("UPDATE service SET power_type = 'EMU', timing_load = '450' WHERE service_id = 'C10001:2026-11-16'");
    const t = (await sqliteSource(db).snapshot(T)).trains.find((x) => x.headcode === '2D10')!;
    assert.deepEqual([t.powerType, t.plannedClass], ['EMU', '450']);
    const card = (await sqliteSource(db).card('C10001:2026-11-16', T))!;
    assert.deepEqual([card.powerType, card.plannedClass], ['EMU', '450']);
    db.exec('ALTER TABLE service DROP COLUMN power_type; ALTER TABLE service DROP COLUMN timing_load');
    const old = sqliteSource(db);
    assert.equal((await old.snapshot(T)).trains.length, 2);
    assert.equal('powerType' in (await old.card('C10001:2026-11-16', T))!, false);
  });

  it('paused when the heartbeat is older than 2 minutes', async () => {
    assert.equal((await sqliteSource(seed()).snapshot(T + 3 * MIN)).paused, true);
  });

  it('paused when the feed has been silent for over 2 minutes, even with a fresh heartbeat (design §3.4)', async () => {
    const db = seed();
    const hb = (feedAt: number) =>
      db.prepare("UPDATE worker_heartbeat SET last_seen = ?, stats = ? WHERE component = 'feed-worker'").run(T + 60 * MIN, JSON.stringify({ trains: 2, last_feed_at: feedAt }));
    hb(T); // worker alive, no feed message for an hour
    assert.equal((await sqliteSource(db).snapshot(T + 61 * MIN)).paused, true);
    hb(T + 59 * MIN);
    const s = await sqliteSource(db).snapshot(T + 61 * MIN);
    assert.equal(s.paused, false);
    assert.deepEqual(s.stats, { trains: 2, last_feed_at: T + 59 * MIN });
  });

  it('card with expected times from the current delay', async () => {
    const c = (await sqliteSource(seed()).card('C10001:2026-11-16', T))!;
    assert.equal(c.calls.length, 2);
    assert.equal(c.calls[1]!.expArr, T + 23 * MIN);
    assert.equal(c.calls[0]!.passed, true);
    assert.equal(c.position?.label, 'live');
  });

  it('search and departures', async () => {
    const src = sqliteSource(seed());
    assert.equal((await src.search('YRK', T)).stations[0]?.name, 'York');
    assert.equal((await src.search('2D1', T)).trains.length, 2);
    assert.deepEqual((await src.search('clapham', T)).stations.map((s) => [s.name, s.crs]), [['Clapham Junction', 'CLJ']]);
    assert.deepEqual((await src.search('Kings Cross', T)).stations.map((s) => s.name), ['London Kings Cross']);
    assert.deepEqual((await src.search('thameslink', T)).stations.map((s) => s.name), ['Kings Cross Thameslink']);
    assert.deepEqual((await src.search('lon', T)).stations.map((s) => s.name), ['London Kings Cross', 'London Waterloo']);
    assert.deepEqual(await src.departures('WAT', T), []); // already departed
    assert.deepEqual((await src.journeys('WAT', 'YRK', T - 15 * MIN, T)).map((j) => [j.headcode, j.origin, j.destination]), [['2D10', 'London Waterloo', 'York']]);
  });

  it('journeys from any of several stations: "London to York"', async () => {
    const src = sqliteSource(seed());
    const any = (from: string[], to: string[]) => src.journeysAny(from, to, T - 15 * MIN, T).then((r) => r.map((j) => [j.headcode, j.origin]));
    assert.deepEqual(await any(['KGX', 'WAT'], ['YRK']), [['2D10', 'London Waterloo']]);
    assert.deepEqual(await any(['KGX'], ['YRK']), []);
    assert.deepEqual(await any(Array(21).fill('WAT'), ['YRK']), [], 'at most 20 stations a side');
    const r = await runSearch(src, 'London to York', T);
    assert.deepEqual(r.trains.map((j) => j.headcode), ['2D10']);
  });

  it('snapshot limited to tiles', async () => {
    const src = sqliteSource(seed());
    assert.equal((await src.snapshot(T, ['z8/127/85'])).trains.length, 2);
    assert.equal((await src.snapshot(T, ['z8/1/1'])).trains.length, 0);
  });

  it('snapshot: the track segment, with the scheduled run time for an estimated train between timing points', async () => {
    const db = seed();
    db.prepare("UPDATE train_position SET method = 'trust_interp', from_tiploc = 'WATRLMN', to_tiploc = 'YORK', observed_at = ? WHERE service_id = 'C10001:2026-11-16'").run(T - 7 * MIN);
    db.prepare("UPDATE train_position SET method = 'td_berth', from_tiploc = 'YORK', to_tiploc = 'YORK' WHERE service_id = 'C10002:2026-11-16'").run();
    const s = await sqliteSource(db).snapshot(T);
    assert.deepEqual(s.trains.find((t) => t.headcode === '2D10')!.segment, { from: 'WATRLMN', to: 'YORK', runMs: 30 * MIN });
    assert.deepEqual(s.trains.find((t) => t.headcode === '2D12')!.segment, { from: 'YORK', to: 'YORK' });
  });

  it('snapshot: a darwin_interp train carries the run time the worker stored (scaled to Darwin\'s forecast)', async () => {
    const db = seed();
    db.prepare("UPDATE train_position SET method = 'darwin_interp', from_tiploc = 'WATRLMN', to_tiploc = 'YORK', run_ms = ? WHERE service_id = 'C10001:2026-11-16'").run(24 * MIN);
    const t = (await sqliteSource(db).snapshot(T)).trains.find((x) => x.headcode === '2D10')!;
    assert.equal(t.method, 'darwin_interp');
    assert.equal(t.label, 'estimated');
    assert.deepEqual(t.segment, { from: 'WATRLMN', to: 'YORK', runMs: 24 * MIN });
  });

  it('Darwin (milestone 3): forecasts, a moved platform, "Delayed", cancellations and reasons on the card and departures', async () => {
    const db = seed();
    // the worker's Darwin tables (its darwin store.ts and reasons.ts), as it leaves them
    db.exec(`CREATE TABLE darwin_service (rid TEXT PRIMARY KEY, service_id TEXT NOT NULL, ssd TEXT NOT NULL, train_id TEXT, toc TEXT, passenger INTEGER NOT NULL DEFAULT 1,
               cancel_reason INTEGER, late_reason INTEGER, deactivated INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
             CREATE TABLE darwin_call (rid TEXT NOT NULL, tpl TEXT NOT NULL, wt TEXT NOT NULL, pta INTEGER, ptd INTEGER, arr_et INTEGER, arr_at INTEGER, dep_et INTEGER, dep_at INTEGER,
               delayed INTEGER NOT NULL DEFAULT 0, plat TEXT, plat_hidden INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (rid, tpl, wt));`);
    // a third train, not yet departed from Waterloo, booked platform 5
    db.prepare(
      "INSERT INTO service (service_id, train_uid, run_date, headcode, operator_name, origin_tiploc, destination_tiploc, origin_dep, dest_arr, status, delay_min) VALUES ('C10003:2026-11-16', 'C10003', '2026-11-16', '2D14', 'South Western Railway', 'WATRLMN', 'YORK', ?, ?, 'activated', NULL)",
    ).run(T + 10 * MIN, T + 40 * MIN);
    const call = db.prepare('INSERT INTO service_call (service_id, seq, tiploc, is_public, platform, arr_sched, dep_sched) VALUES (?, ?, ?, 1, ?, ?, ?)');
    call.run('C10003:2026-11-16', 0, 'WATRLMN', '5', null, T + 10 * MIN);
    call.run('C10003:2026-11-16', 1, 'YORK', '2', T + 40 * MIN, null);
    // T is 08:00 London (GMT): working times 08:10 and 08:40, and 07:50 / 08:20 for C10001
    db.exec(`INSERT INTO darwin_service (rid, service_id, ssd, late_reason, updated_at) VALUES ('R3', 'C10003:2026-11-16', '2026-11-16', 101, ${T});
             INSERT INTO darwin_service (rid, service_id, ssd, cancel_reason, updated_at) VALUES ('R1', 'C10001:2026-11-16', '2026-11-16', 200, ${T});
             INSERT INTO darwin_call (rid, tpl, wt, dep_et, plat, updated_at) VALUES ('R3', 'WATRLMN', '08:10', ${T + 14 * MIN}, '7', ${T});
             INSERT INTO darwin_call (rid, tpl, wt, delayed, updated_at) VALUES ('R3', 'YORK', '08:40', 1, ${T});
             INSERT INTO darwin_call (rid, tpl, wt, cancelled, updated_at) VALUES ('R1', 'YORK', '08:20', 1, ${T});`);
    const src = sqliteSource(db);
    const c = (await src.card('C10003:2026-11-16', T))!;
    assert.equal(c.darwin, true);
    assert.equal(c.calls[0]!.expDep, T + 14 * MIN, "Darwin's forecast");
    assert.deepEqual([c.calls[0]!.platform, c.calls[0]!.bookedPlatform], ['7', '5']);
    assert.deepEqual([c.calls[1]!.platform, c.calls[1]!.bookedPlatform, c.calls[1]!.delayed], ['2', undefined, true]);
    assert.equal(c.lateReason, undefined, 'no text before the reference data is loaded');
    const part = (await src.card('C10001:2026-11-16', T))!;
    assert.deepEqual(part.calls.map((x) => x.cancelled), [false, true]);

    db.exec(`CREATE TABLE darwin_reason (kind TEXT NOT NULL, code INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (kind, code));
             INSERT INTO darwin_reason VALUES ('late', 101, 'This train has been delayed by a late running train');`);
    assert.equal((await sqliteSource(db).card('C10003:2026-11-16', T))!.lateReason, 'This train has been delayed by a late running train');

    const deps = await sqliteSource(db).departures('WAT', T);
    assert.deepEqual(deps.map((d) => [d.headcode, d.expDep! - d.schedDep, d.platform, d.bookedPlatform, d.darwin]), [['2D14', 4 * MIN, '7', '5', true]]);
    // Darwin hides the platform: neither the live nor the booked one is shown
    db.exec("UPDATE darwin_call SET plat_hidden = 1 WHERE rid = 'R3' AND tpl = 'WATRLMN'");
    assert.deepEqual((await sqliteSource(db).departures('WAT', T)).map((d) => [d.platform, d.bookedPlatform]), [[undefined, undefined]]);
  });
});
