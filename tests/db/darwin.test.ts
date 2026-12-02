/**
 * Milestone 3, task T3 (M3-AC2, M3-AC3, M3-AC4 data side): the worker's
 * Darwin state goes through the real publisher into a throwaway Supabase
 * Postgres with every migration, and the read RPCs (as anon) and the web
 * app's Supabase source show Darwin first, TRUST derived values second.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { londonParts, MIN } from '@gbtt/shared';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';
import { openDb } from '../../apps/worker/src/db.ts';
import { applyDarwinSchema } from '../../apps/worker/src/darwin/store.ts';
import { storeReasons } from '../../apps/worker/src/darwin/reasons.ts';
import { memoryLogger } from '../../apps/worker/src/log/logger.ts';
import { createRedactor } from '../../apps/worker/src/log/redact.ts';
import { SupabasePublisher } from '../../apps/worker/src/publish/supabase.ts';
import { supabaseSource, type RpcCaller } from '../../apps/web/lib/supabase-source.ts';

const skip = dbTestsUnavailable() ?? undefined;
const N = Math.floor(Date.now() / MIN) * MIN;
const at = (min: number) => N + min * MIN;
/** the London working time Darwin keys a call on */
const wt = (ms: number) => {
  const p = londonParts(ms);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};
type J = Record<string, unknown>;

describe('Darwin through the publisher and the read API', { skip }, () => {
  let tdb: TestDb;
  const today = londonParts(N).date;
  const sid = (u: string) => `${u}:${today}`;
  const local = openDb(':memory:');
  applyDarwinSchema(local);
  const log = memoryLogger(createRedactor([]));
  let pub: SupabasePublisher;
  const rpc: RpcCaller = (fn, args) =>
    asRole(tdb.sql, 'anon', async (tx) => {
      const keys = Object.keys(args);
      const [row] = await tx.unsafe(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map((k) => args[k]) as never[]);
      return row!.r as unknown;
    });

  before(async () => {
    tdb = await startTestDb();
    const loc = local.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
    loc.run('WATRLMN', '87212', 'WAT', 'London Waterloo', 51.5033, -0.1131);
    loc.run('SURBITN', '87232', 'SUR', 'Surbiton', 51.3925, -0.3041);
    loc.run('YORK', '86031', 'YRK', 'York', 51.3185, -0.557);
    const svc = local.prepare(
      `INSERT INTO service (service_id, train_uid, run_date, headcode, atoc_code, operator_name, origin_tiploc, destination_tiploc, origin_dep, dest_arr, status, delay_min, updated_at)
       VALUES (?, ?, ?, ?, 'SW', 'South Western Railway', 'WATRLMN', 'YORK', ?, ?, ?, ?, ?)`,
    );
    const call = local.prepare('INSERT INTO service_call (service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched, dep_actual) VALUES (?, ?, ?, ?, 1, ?, ?, ?)');
    // D1: Darwin knows it, late, with a moved platform, "Delayed" at York and a TRUST-missed actual at Waterloo
    svc.run(sid('D1'), 'D1', today, '2D01', at(-10), at(30), 'running', 3, at(-1));
    call.run(sid('D1'), 0, 'WATRLMN', '5', null, at(-10), null);
    call.run(sid('D1'), 1, 'SURBITN', '2', at(9), at(10), null);
    call.run(sid('D1'), 2, 'YORK', '1', at(30), null, null);
    // D2: no Darwin data: departures and card stay TRUST derived
    svc.run(sid('D2'), 'D2', today, '2D02', at(5), at(35), 'activated', 4, at(-1));
    call.run(sid('D2'), 0, 'WATRLMN', '6', null, at(5), null);
    call.run(sid('D2'), 1, 'YORK', '3', at(35), null, null);
    // D3: cancelled by Darwin only
    svc.run(sid('D3'), 'D3', today, '2D03', at(15), at(45), 'activated', null, at(-1));
    call.run(sid('D3'), 0, 'WATRLMN', '7', null, at(15), null);
    call.run(sid('D3'), 1, 'YORK', '4', at(45), null, null);

    local.exec(`INSERT INTO darwin_service (rid, service_id, ssd, late_reason, updated_at) VALUES ('R1', '${sid('D1')}', '${today}', 101, ${at(0)});
                INSERT INTO darwin_service (rid, service_id, ssd, cancel_reason, updated_at) VALUES ('R3', '${sid('D3')}', '${today}', 200, ${at(0)})`);
    const dc = local.prepare('INSERT INTO darwin_call (rid, tpl, wt, dep_at, dep_et, arr_et, delayed, plat, plat_hidden, cancelled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    dc.run('R1', 'WATRLMN', wt(at(-10)), at(-8), null, null, 0, '5', 0, 0, at(0));
    dc.run('R1', 'SURBITN', wt(at(10)), null, at(14), at(13), 0, '4', 0, 0, at(0));
    dc.run('R1', 'YORK', wt(at(30)), null, null, null, 1, '1', 1, 0, at(0));
    dc.run('R3', 'WATRLMN', wt(at(15)), null, null, null, 0, null, 0, 1, at(0));
    dc.run('R3', 'YORK', wt(at(45)), null, null, null, 0, null, 0, 1, at(0));

    pub = new SupabasePublisher({
      url: tdb.url,
      db: local,
      logger: log.logger,
      mode: 'live',
      positions: () => ({ rows: [], at: N }),
      heartbeat: () => ({ stats: {} }),
      stepTimeoutMs: 5000,
    });
    assert.equal(await pub.tick(Date.now(), { force: true }), true, log.lines.slice(-3).join('\n'));
  }, { timeout: 120_000 });
  after(async () => {
    await pub?.stop();
    await tdb?.stop();
  });

  it('the publisher writes Darwin call fields, TRUST first for actuals, and the service reason codes', async () => {
    const calls = await tdb.sql`select tiploc, platform, platform_live, platform_hidden, delayed, cancelled,
      round(extract(epoch from dep_actual) * 1000)::float8 as dep_actual, round(extract(epoch from dep_expected) * 1000)::float8 as dep_expected
      from service_call where service_id = ${sid('D1')} order by seq`;
    assert.deepEqual(
      calls.map((c) => [c.tiploc, c.platform, c.platform_live, c.platform_hidden, c.delayed, c.dep_actual, c.dep_expected]),
      [
        ['WATRLMN', '5', '5', false, false, at(-8), null],
        ['SURBITN', '2', '4', false, false, null, at(14)],
        ['YORK', '1', null, true, true, null, null],
      ],
    );
    const [s] = await tdb.sql`select darwin_rid, late_reason, cancel_reason from service where service_id = ${sid('D1')}`;
    assert.deepEqual({ ...s }, { darwin_rid: 'R1', late_reason: 101, cancel_reason: null });
    const d3 = await tdb.sql`select cancelled from service_call where service_id = ${sid('D3')}`;
    assert.ok(d3.every((c) => c.cancelled));
  });

  it('departures: Darwin forecast, booked platform when moved, Darwin cancellation; TRUST derived otherwise', async () => {
    const deps = (await rpc('departures', { crs: 'WAT' })) as J[];
    assert.deepEqual(
      deps.map((d) => [String(d.service_id).split(':')[0], d.darwin, d.platform, d.cancelled, d.reason]),
      [['D2', false, '6', false, null], ['D3', true, '7', true, null]],
      'D1 has left by Darwin',
    );
    assert.equal(Date.parse(String(deps[0]!.dep_exp)), at(9), 'scheduled + 4 min delay');
    const sur = (await rpc('departures', { crs: 'SUR' })) as J[];
    assert.equal(Date.parse(String(sur[0]!.dep_exp)), at(14));
    assert.deepEqual([sur[0]!.platform, sur[0]!.plat_booked], ['4', '2']);
  });

  it('service_card and the web source: Darwin times, platforms, "Delayed", and reason text once loaded', async () => {
    const src = supabaseSource(rpc);
    const c = (await src.card(sid('D1'), Date.now()))!;
    assert.equal(c.darwin, true);
    assert.equal(c.calls[0]!.passed, true, 'actual only Darwin saw');
    assert.deepEqual([c.calls[1]!.expDep, c.calls[1]!.expArr, c.calls[1]!.platform, c.calls[1]!.bookedPlatform], [at(14), at(13), '4', '2']);
    assert.deepEqual([c.calls[2]!.platform, c.calls[2]!.delayed], [undefined, true], 'hidden platform, Delayed');
    assert.equal(c.lateReason, undefined, 'a code without its text is not shown');

    const plain = (await src.card(sid('D2'), Date.now()))!;
    assert.equal(plain.darwin, undefined);
    assert.equal(plain.calls[0]!.expDep, at(9));
    assert.equal(plain.calls[0]!.platform, '6');

    storeReasons(local, [
      { kind: 'late', code: 101, text: 'This train has been delayed by a late running train' },
      { kind: 'cancel', code: 200, text: 'This train has been cancelled because of a shortage of train crew' },
    ]);
    assert.equal(await pub.publishReasons(), 2);
    assert.equal(await pub.publishReasons(), 0, 'unchanged: not sent again');
    assert.equal((await src.card(sid('D1'), Date.now()))!.lateReason, 'This train has been delayed by a late running train');
    const d3 = (await src.card(sid('D3'), Date.now()))!;
    assert.equal(d3.cancelReason, 'This train has been cancelled because of a shortage of train crew');
    const deps = await src.departures('WAT', Date.now());
    assert.equal(deps.find((d) => d.headcode === '2D03')!.reason, 'This train has been cancelled because of a shortage of train crew');
  });

  it('a Darwin update alone republishes the service, and only the call that changed', async () => {
    const before = (await tdb.sql`select round(extract(epoch from updated_at) * 1000)::float8 as u from service where service_id = ${sid('D1')}`)[0]!.u;
    local.prepare("UPDATE darwin_call SET dep_et = ?, updated_at = ? WHERE rid = 'R1' AND tpl = 'SURBITN'").run(at(16), at(1));
    local.prepare("UPDATE darwin_service SET updated_at = ? WHERE rid = 'R1'").run(at(1));
    const r = await pub.publishServices(Date.now());
    assert.deepEqual(r, { services: 1, calls: 1 });
    const [s] = await tdb.sql`select round(extract(epoch from updated_at) * 1000)::float8 as u from service where service_id = ${sid('D1')}`;
    assert.ok(s!.u > before);
    const [c] = await tdb.sql`select round(extract(epoch from dep_expected) * 1000)::float8 as e from service_call where service_id = ${sid('D1')} and tiploc = 'SURBITN'`;
    assert.equal(c!.e, at(16));
    assert.deepEqual(await pub.publishServices(Date.now()), { services: 0, calls: 0 }, 'nothing new: nothing sent');
  });

  it('a restarted publisher sends nothing that Supabase already has', async () => {
    const fresh = new SupabasePublisher({ url: tdb.url, db: local, logger: log.logger, mode: 'live', positions: () => ({ rows: [], at: N }), heartbeat: () => ({ stats: {} }) });
    try {
      assert.equal(await fresh.tick(Date.now(), { force: true }), true);
      assert.deepEqual(await fresh.publishServices(Date.now()), { services: 0, calls: 0 });
    } finally {
      await fresh.stop();
    }
  });
});
