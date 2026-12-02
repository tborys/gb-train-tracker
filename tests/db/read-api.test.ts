/**
 * Milestone 2 read API (tasks T1 and T5; M2-AC4, M2-AC5, M2-AC15 data side):
 * the RPCs run as anon against the real migrations (anon has no table grants,
 * so every answer here comes through a SECURITY DEFINER function), then the web app's
 * Supabase source runs on top of them. PostgREST is not in the test
 * container, so the source gets an RPC caller that runs the same SQL
 * function as anon inside a rolled-back transaction, as PostgREST does.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { londonParts, MIN, tileKey } from '@gbtt/shared';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';
import { supabaseSource, type RpcCaller } from '../../apps/web/lib/supabase-source.ts';
import { runSearch } from '../../apps/web/lib/search-query.ts';

const skip = dbTestsUnavailable() ?? undefined;
const N = Date.now();
const at = (min: number) => new Date(N + min * MIN);
const TILE_SOUTH = tileKey(51.35, -0.4);
const MANCHESTER = tileKey(53.48, -2.24);

type J = Record<string, unknown>;

async function seed(db: TestDb) {
  const { sql } = db;
  const today = londonParts(N).date;
  await sql`insert into location ${sql([
    { tiploc: 'YORK', stanox: '86031', crs: 'YRK', name: 'York', lat: 51.3185, lon: -0.557, is_station: true },
    // CRS on the CORPUS row only, as in live reference data
    { tiploc: 'WATRLOO', stanox: '87212', crs: 'WAT', name: 'WATERLOO LONDON', lat: 58.47, lon: -3.0, is_station: false },
    { tiploc: 'WATRLMN', stanox: '87212', crs: null, name: 'London Waterloo', lat: 51.5033, lon: -0.1131, is_station: true },
    { tiploc: 'CLPHMJN', stanox: '87219', crs: 'CLJ', name: 'CLAPHAM JUNCTION LONDON', lat: null, lon: null, is_station: false },
    { tiploc: 'CLPHMJX', stanox: '87219', crs: 'XCP', name: 'CLAPHAM JUNCTION BUS', lat: null, lon: null, is_station: false },
    { tiploc: 'CLPHMJC', stanox: '87219', crs: null, name: 'Clapham Junction', lat: 51.4642, lon: -0.1702, is_station: true },
    { tiploc: 'CLPHMJW', stanox: '87219', crs: null, name: 'Clapham Junction', lat: 51.4641, lon: -0.1703, is_station: true },
    { tiploc: 'SURBITN', stanox: '87232', crs: 'SUR', name: 'Surbiton', lat: 51.3925, lon: -0.3041, is_station: true },
    { tiploc: 'GUILDFD', stanox: '86061', crs: 'GLD', name: 'Guildford', lat: 51.2369, lon: -0.5803, is_station: true },
    { tiploc: 'MNCRPIC', stanox: '32000', crs: 'MAN', name: 'Manchester Piccadilly', lat: 53.4773, lon: -2.2309, is_station: true },
    // after the worker's CRS fill (PR #7): several station TIPLOCs carry the same CRS themselves
    { tiploc: 'KNGX', stanox: '78000', crs: 'KGX', name: 'London Kings Cross', lat: 51.5321, lon: -0.1233, is_station: true },
    { tiploc: 'KXTLSR', stanox: '78001', crs: 'KGX', name: 'Kings Cross Thameslink', lat: 51.5309, lon: -0.1206, is_station: true },
    { tiploc: 'CATEZKX', stanox: null, crs: 'KGX', name: 'Kings Cross Underground Station', lat: 51.5308, lon: -0.1238, is_station: true },
  ])}`;
  const svc = (id: string, headcode: string, status: string, origin: string, dest: string, dep: number, arr: number, extra: J = {}) => ({
    service_id: `${id}:${today}`, train_uid: id, run_date: today, headcode, atoc_code: 'SW', operator_name: 'South Western Railway',
    origin_tiploc: origin, destination_tiploc: dest, origin_dep: at(dep), dest_arr: at(arr), status, delay_min: null as number | null,
    cancelled_at_tiploc: null as string | null, ended_at: null as Date | null, power_type: null as string | null, timing_load: null as string | null, ...extra,
  });
  await sql`insert into service ${sql([
    svc('S1', '1D10', 'running', 'WATRLMN', 'GUILDFD', -10, 30, { delay_min: 0, power_type: 'EMU', timing_load: '450' }),
    svc('S2', '1D12', 'running', 'CLPHMJW', 'GUILDFD', -15, 25, { delay_min: 7, power_type: 'D', timing_load: '600' }),
    svc('S3', '2D20', 'cancelled', 'WATRLMN', 'YORK', 20, 50, { cancelled_at_tiploc: 'WATRLMN', ended_at: at(-30) }),
    svc('S4', '2D22', 'cancelled', 'WATRLMN', 'GUILDFD', -20, 25, { delay_min: 0, cancelled_at_tiploc: 'SURBITN', ended_at: at(-4) }),
    svc('S5', '1D10', 'scheduled', 'WATRLMN', 'GUILDFD', 60, 95),
    svc('S6', '2X99', 'running', 'YORK', 'GUILDFD', -60, -40, { delay_min: 2 }),
    svc('S7', '1Z50', 'running', 'MNCRPIC', 'MNCRPIC', -30, 30, { delay_min: 0 }),
    svc('S8', '2D30', 'terminated', 'WATRLMN', 'YORK', -40, -5, { delay_min: 0, ended_at: at(-4) }),
  ])}`;
  const call = (id: string, seq: number, tiploc: string, x: J) => ({
    service_id: `${id}:${today}`, seq, tiploc, platform: null as string | null, is_public: true,
    arr_sched: null as Date | null, dep_sched: null as Date | null, arr_actual: null as Date | null, dep_actual: null as Date | null, cancelled: false, ...x,
  });
  await sql`insert into service_call ${sql([
    call('S1', 1, 'WATRLMN', { dep_sched: at(-10), dep_actual: at(-10), platform: '5' }),
    call('S1', 2, 'YORK', { arr_sched: at(19), dep_sched: at(20), platform: '2' }),
    call('S1', 3, 'GUILDFD', { arr_sched: at(30) }),
    call('S2', 1, 'CLPHMJW', { dep_sched: at(-15), dep_actual: at(-8) }),
    call('S2', 2, 'YORK', { arr_sched: at(9), dep_sched: at(10), platform: '1' }),
    call('S2', 3, 'GUILDFD', { arr_sched: at(25) }),
    call('S3', 1, 'WATRLMN', { dep_sched: at(20), cancelled: true }),
    call('S3', 2, 'YORK', { arr_sched: at(50), cancelled: true }),
    call('S4', 1, 'WATRLMN', { dep_sched: at(-20), dep_actual: at(-20) }),
    call('S4', 2, 'SURBITN', { arr_sched: at(-6), dep_sched: at(-5), arr_actual: at(-6), dep_actual: at(-5) }),
    call('S4', 3, 'YORK', { arr_sched: at(14), dep_sched: at(15), cancelled: true }),
    call('S4', 4, 'GUILDFD', { arr_sched: at(25), cancelled: true }),
    call('S5', 1, 'WATRLMN', { dep_sched: at(60) }),
    call('S5', 2, 'YORK', { arr_sched: at(84), dep_sched: at(85) }),
    call('S5', 3, 'GUILDFD', { arr_sched: at(95) }),
  ])}`;
  const pos = (id: string, lat: number, lon: number, method: string, observed: number, delay: number | null = 0) => ({
    service_id: `${id}:${today}`, lat, lon, bearing: 240, method, observed_at: at(observed), computed_at: at(0),
    tile: tileKey(lat, lon), position_text: `Near ${id}`, delay_min: delay,
  });
  await sql`insert into train_position ${sql([
    pos('S1', 51.35, -0.4, 'td_berth', -1),
    pos('S2', 51.36, -0.41, 'trust_interp', -12, 7),
    pos('S4', 51.39, -0.31, 'trust_at', -2),
    pos('S6', 51.30, -0.55, 'trust_interp', -40),
    pos('S7', 53.48, -2.24, 'td_berth', 0),
    pos('S8', 51.31, -0.55, 'td_berth', -1),
  ])}`;
  // the segment the worker publishes (S1 live in a berth, S2 interpolating with its run time)
  await sql`update train_position set from_tiploc = 'WATRLMN', to_tiploc = 'YORK' where service_id = ${`S1:${today}`}`;
  await sql`update train_position set from_tiploc = 'CLPHMJW', to_tiploc = 'YORK', run_ms = 1440000 where service_id = ${`S2:${today}`}`;
  await sql`insert into worker_heartbeat (component, last_seen, last_feed_at, mode, stats) values ('feed-worker', ${at(-0.5)}, ${at(-0.2)}, 'live', '{"trains": 6}')`;
  return today;
}

describe('read API', { skip }, () => {
  let db: TestDb;
  let today = '';
  const sid = (id: string) => `${id}:${today}`;
  const short = (v: unknown) => String(v).split(':')[0];
  // one RPC as anon, the way PostgREST runs it
  const rpc: RpcCaller = (fn, args) =>
    asRole(db.sql, 'anon', async (tx) => {
      const keys = Object.keys(args);
      const params = keys.map((k, i) => `${k} => $${i + 1}${Array.isArray(args[k]) ? '::text[]' : ''}`).join(', ');
      const [row] = await tx.unsafe(`select public.${fn}(${params}) as r`, keys.map((k) => args[k]) as never[]);
      return row!.r as unknown;
    });
  const call = async (fn: string, args: J = {}) => (await rpc(fn, args)) as J[] & J;

  before(async () => {
    db = await startTestDb();
    today = await seed(db);
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  describe('RPCs as anon', () => {
    it('are SECURITY DEFINER owned by postgres with a fixed search_path; crs_tiplocs stays an inlinable invoker helper', async () => {
      const rows = await db.sql`select proname, prosecdef, proconfig, pg_get_userbyid(proowner) as owner from pg_proc
        where pronamespace = 'public'::regnamespace and proname in ('snapshot', 'service_card', 'departures', 'search_stations', 'search_trains', 'search_journeys', 'search_journeys_any', 'stations', 'crs_tiplocs')`;
      assert.equal(rows.length, 9);
      for (const r of rows) {
        assert.equal(r.prosecdef, r.proname !== 'crs_tiplocs', `${r.proname} security`);
        assert.equal(r.owner, 'postgres', `${r.proname} owner`);
        assert.deepEqual(r.proconfig, ['search_path=""'], `${r.proname} search_path`);
      }
    });

    it('snapshot drops terminated, cancelled and 30-min-old trains and reports liveness', async () => {
      const s = await call('snapshot');
      assert.deepEqual((s.trains as J[]).map((t) => short(t.id)).sort(), ['S1', 'S2', 'S7']);
      const s1 = (s.trains as J[]).find((t) => short(t.id) === 'S1')!;
      assert.equal(s1.on, 'London Waterloo');
      assert.equal(s1.dn, 'Guildford');
      assert.equal(s1.m, 'td_berth');
      assert.equal((s.heartbeat as J).mode, 'live');
      assert.ok(Math.abs(Date.parse(String((s.heartbeat as J).last_feed_at)) - at(-0.2).getTime()) < 1000);
    });

    it('snapshot carries the track segment, with the run time only when the worker set one', async () => {
      const seg = Object.fromEntries(((await call('snapshot')).trains as J[]).map((t) => [short(t.id), t.seg]));
      assert.deepEqual(seg, { S1: { f: 'WATRLMN', t: 'YORK' }, S2: { f: 'CLPHMJW', t: 'YORK', r: 1440000 }, S7: null });
    });

    it('snapshot filters by tile', async () => {
      const ids = async (tiles: string[]) => ((await call('snapshot', { tiles })).trains as J[]).map((t) => short(t.id)).sort();
      assert.deepEqual(await ids([TILE_SOUTH]), ['S1', 'S2']);
      assert.deepEqual(await ids([MANCHESTER]), ['S7']);
      assert.deepEqual(await ids([TILE_SOUTH, MANCHESTER]), ['S1', 'S2', 'S7']);
      assert.deepEqual(await ids(['z8/0/0']), []);
    });

    it('departures by CRS, through the STANOX when the station TIPLOC has no CRS of its own', async () => {
      const wat = await call('departures', { crs: 'wat' });
      assert.deepEqual(wat.map((d) => [short(d.service_id), d.cancelled]), [['S3', true], ['S5', false]], 'S1 and S4 have left');
      const york = await call('departures', { crs: 'YRK' });
      assert.deepEqual(york.map((d) => short(d.service_id)), ['S2', 'S4', 'S1', 'S5']);
      const s2 = york[0]!;
      assert.equal(s2.delay_min, 7);
      assert.equal(s2.platform, '1');
      assert.equal(s2.destination, 'Guildford');
      assert.equal(york[1]!.cancelled, true, 'part-cancelled train shows cancelled at York');
    });

    it('a late train stays on the board until its expected time', async () => {
      // S2 is due at +10 but expected at +17; S4 was due at +15 and is on time
      const later = await call('departures', { crs: 'YRK', from_time: at(16).toISOString(), to_time: at(30).toISOString() });
      assert.deepEqual(later.map((d) => short(d.service_id)), ['S2', 'S1']);
    });

    it('departures by station name: search first, then the CRS', async () => {
      const [wat] = await call('search_stations', { q: 'London Waterloo' });
      assert.equal(wat!.crs, 'WAT');
      assert.equal((await call('departures', { crs: wat!.crs })).length, 2);
    });

    it('station search: exact CRS first, one row per CRS, real codes over X codes, typos', async () => {
      assert.equal((await call('search_stations', { q: 'YRK' }))[0]!.name, 'York');
      const clapham = await call('search_stations', { q: 'clapham' });
      assert.deepEqual(clapham.map((s) => [s.name, s.crs]), [['Clapham Junction', 'CLJ']]);
      assert.equal((await call('search_stations', { q: 'Gildford' }))[0]?.name, 'Guildford');
      assert.deepEqual(await call('search_stations', { q: 'W' }), []);
      assert.deepEqual(await call('search_stations', { q: '%%' }), []);
    });

    it('station search groups station TIPLOCs that carry the same CRS', async () => {
      assert.deepEqual((await call('search_stations', { q: 'kings cross' })).map((s) => [s.name, s.crs]), [['London Kings Cross', 'KGX']]);
      assert.deepEqual((await call('search_stations', { q: 'KGX' })).map((s) => s.name), ['London Kings Cross']);
      assert.deepEqual((await call('search_stations', { q: 'thameslink' })).map((s) => s.name), ['Kings Cross Thameslink']);
    });

    it('train search returns every service sharing a headcode, nearest first', async () => {
      const dup = await call('search_trains', { q: '1d10' });
      assert.deepEqual(dup.map((t) => [short(t.service_id), t.origin, t.destination]), [
        ['S1', 'London Waterloo', 'Guildford'],
        ['S5', 'London Waterloo', 'Guildford'],
      ]);
      assert.deepEqual((await call('search_trains', { q: '1D' })).map((t) => short(t.service_id)), ['S1', 'S2', 'S5']);
      assert.deepEqual(await call('search_trains', { q: 'York' }), []);
    });

    it('train and journey search name the stop a part cancelled train was cut short at', async () => {
      assert.equal((await call('search_trains', { q: '2D22' }))[0]!.cut_short_at, 'Surbiton');
      assert.equal((await call('search_trains', { q: '2D20' }))[0]!.cut_short_at, null, 'cancelled at its origin');
      assert.equal((await call('search_trains', { q: '1D12' }))[0]!.cut_short_at, null);
      const j = await call('search_journeys', { from_crs: 'YRK', to_crs: 'GLD' });
      assert.equal(j.find((x) => short(x.service_id) === 'S4')!.cut_short_at, 'Surbiton');
      const src = supabaseSource(rpc);
      const hit = (await src.search('2D22', N)).trains[0]!;
      assert.equal(hit.cutShortAt, 'Surbiton');
      assert.equal((await src.search('1D12', N)).trains[0]!.cutShortAt, undefined);
    });

    it('journey search by origin, destination and time (SEARCH-2)', async () => {
      const j = await call('search_journeys', { from_crs: 'YRK', to_crs: 'GLD' });
      assert.deepEqual(j.map((x) => [short(x.service_id), x.cancelled]), [['S2', false], ['S4', true], ['S1', false], ['S5', false]]);
      assert.equal(j[0]!.origin, 'York');
      assert.equal(j[0]!.destination, 'Guildford');
      assert.deepEqual(await call('search_journeys', { from_crs: 'GLD', to_crs: 'YRK' }), [], 'direction matters');
      const later = await call('search_journeys', { from_crs: 'WAT', to_crs: 'YRK', depart_after: at(30).toISOString() });
      assert.deepEqual(later.map((x) => short(x.service_id)), ['S5']);
    });

    it('journey search from any of several stations: "London to Guildford"', async () => {
      const one = await call('search_journeys', { from_crs: 'WAT', to_crs: 'GLD' });
      const any = await call('search_journeys_any', { from_crs: ['KGX', 'WAT'], to_crs: ['GLD'] });
      assert.deepEqual(any, one, 'Kings Cross adds nothing; Waterloo answers as search_journeys does');
      assert.ok(any.length > 0);
      // a service calling at two of the stations comes back once, from the first
      const both = await call('search_journeys_any', { from_crs: ['WAT', 'YRK'], to_crs: ['GLD'], depart_after: at(-30).toISOString() });
      assert.equal(new Set(both.map((x) => x.service_id)).size, both.length);
      assert.equal(both.find((x) => short(x.service_id) === 'S1')?.origin, 'London Waterloo');
      assert.deepEqual(await call('search_journeys_any', { from_crs: Array(21).fill('WAT'), to_crs: ['GLD'] }), [], 'at most 20 stations a side');
      const r = await runSearch(supabaseSource(rpc), 'London to Guildford', Date.now());
      assert.deepEqual(r.trains.map((t) => t.serviceId), one.map((x) => String(x.service_id)));
    });

    it('service card: calls in order with names, places and position', async () => {
      const c = await call('service_card', { service_id: sid('S1') });
      assert.equal((c.service as J).headcode, '1D10');
      assert.deepEqual((c.calls as J[]).map((x) => x.name), ['London Waterloo', 'York', 'Guildford']);
      assert.equal(((c.places as J).WATRLMN as J).name, 'London Waterloo');
      assert.equal((c.position as J).method, 'td_berth');
      assert.equal(await rpc('service_card', { service_id: 'nope' }), null);
    });

    it('snapshot and service card carry the planned power type and class', async () => {
      const trains = (await call('snapshot')).trains as J[];
      const t = (hc: string) => trains.find((x) => x.hc === hc)!;
      assert.deepEqual([t('1D10').pw, t('1D10').pc], ['EMU', '450']);
      assert.deepEqual([t('1D12').pw, t('1D12').pc], ['D', null], 'a locomotive\'s timing load is a weight, not a class');
      assert.deepEqual([t('1Z50').pw, t('1Z50').pc], [null, null]);
      const c = await call('service_card', { service_id: sid('S1') });
      assert.deepEqual([c.powerType, c.plannedClass], ['EMU', '450']);
      const none = await call('service_card', { service_id: sid('S7') });
      assert.deepEqual([none.powerType, none.plannedClass], [null, null]);
    });
  });

  describe('Supabase data source on the RPCs', () => {
    const src = () => supabaseSource(rpc);

    it('snapshot in the existing TrainView shape, with faded trains and liveness', async () => {
      const s = await src().snapshot(Date.now());
      assert.equal(s.mode, 'supabase');
      assert.equal(s.demo, false);
      assert.equal(s.paused, false);
      const s1 = s.trains.find((t) => t.headcode === '1D10')!;
      assert.equal(s1.label, 'live');
      assert.equal(s1.state, 'normal');
      assert.equal(s1.origin.name, 'London Waterloo');
      assert.equal(s1.operator, 'South Western Railway');
      assert.equal(s.trains.find((t) => t.headcode === '1D12')!.state, 'faded');
      assert.deepEqual((await src().snapshot(Date.now(), [MANCHESTER])).trains.map((t) => t.headcode), ['1Z50']);
      assert.equal((await src().snapshot(Date.now() + 3 * MIN)).paused, true, 'heartbeat over 2 min old');
    });

    it('snapshot and card map the segment into TrainView.segment', async () => {
      const s = await src().snapshot(Date.now());
      const seg = (hc: string) => s.trains.find((t) => t.headcode === hc)!.segment;
      assert.deepEqual(seg('1D10'), { from: 'WATRLMN', to: 'YORK' });
      assert.deepEqual(seg('1D12'), { from: 'CLPHMJW', to: 'YORK', runMs: 1440000 });
      assert.equal(seg('1Z50'), undefined);
      assert.deepEqual((await src().card(sid('S2'), Date.now()))!.position?.segment, { from: 'CLPHMJW', to: 'YORK', runMs: 1440000 });
      assert.equal((await src().card(sid('S7'), Date.now()))!.position?.segment, undefined);
    });

    it('snapshot and card map the planned stock into TrainView and ServiceCard', async () => {
      const s = await src().snapshot(Date.now());
      const t = (hc: string) => s.trains.find((x) => x.headcode === hc)!;
      assert.deepEqual([t('1D10').powerType, t('1D10').plannedClass], ['EMU', '450']);
      assert.deepEqual([t('1D12').powerType, t('1D12').plannedClass], ['D', undefined]);
      assert.equal('powerType' in t('1Z50'), false);
      const card = (await src().card(sid('S1'), Date.now()))!;
      assert.deepEqual([card.powerType, card.plannedClass, card.position?.plannedClass], ['EMU', '450', '450']);
      const none = (await src().card(sid('S7'), Date.now()))!;
      assert.equal('powerType' in none || 'plannedClass' in none, false);
    });

    it('card states: on time, late, cancelled, part cancelled, not yet activated', async () => {
      const onTime = (await src().card(sid('S1'), Date.now()))!;
      assert.equal(onTime.status, 'running');
      assert.equal(onTime.delayMin, 0);
      assert.equal(onTime.calls[0]!.passed, true);
      assert.equal(onTime.position?.label, 'live');

      const late = (await src().card(sid('S2'), Date.now()))!;
      assert.equal(late.delayMin, 7);
      assert.equal(late.calls[1]!.expDep, at(17).getTime());
      assert.equal(late.position?.state, 'faded');

      const cancelled = (await src().card(sid('S3'), Date.now()))!;
      assert.equal(cancelled.endedReason, 'cancelled');
      assert.equal(cancelled.cancelledAt?.name, 'London Waterloo');
      assert.ok(cancelled.calls.every((c) => c.cancelled && c.expDep === undefined));

      const part = (await src().card(sid('S4'), Date.now()))!;
      assert.equal(part.cancelledAt?.name, 'Surbiton');
      assert.deepEqual(part.calls.map((c) => c.cancelled), [false, false, true, true]);
      assert.equal(part.position, null, 'off the map once cancelled');

      const scheduled = (await src().card(sid('S5'), Date.now()))!;
      assert.equal(scheduled.status, 'scheduled');
      assert.equal(scheduled.position, null);
      assert.ok(scheduled.calls.every((c) => !c.passed));
      assert.equal(scheduled.destSchedArr, at(95).getTime());

      assert.equal(await src().card('nope', Date.now()), null);
    });

    it('search, duplicate headcodes and departures', async () => {
      const r = await src().search('YRK', Date.now());
      assert.equal(r.stations[0]?.crs, 'YRK');
      const dup = await src().search('1D10', Date.now());
      assert.deepEqual(dup.trains.map((t) => t.serviceId), [sid('S1'), sid('S5')]);
      assert.equal(dup.trains[0]!.departs, at(-10).getTime());
      const deps = await src().departures('YRK', Date.now());
      assert.equal(deps[0]!.expDep! - deps[0]!.schedDep, 7 * MIN);
      assert.equal(deps[1]!.cancelled, true);
      assert.ok(deps.every((d) => d.destination === 'Guildford'));
    });

    it('"A to B at HH:MM" in the search box finds journeys', async () => {
      const now = Date.now();
      const r = await runSearch(src(), 'York to Guildford', now);
      assert.deepEqual(r.trains.map((t) => [t.headcode, t.status]), [['1D12', 'running'], ['2D22', 'cancelled'], ['1D10', 'running'], ['1D10', 'scheduled']]);
      const p = londonParts(N + 30 * MIN);
      const hhmm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
      if (p.date === londonParts(N).date) {
        const later = await runSearch(src(), `waterloo to YRK at ${hhmm}`, now);
        assert.deepEqual(later.trains.map((t) => t.serviceId), [sid('S5')]);
      }
    });
  });
});
