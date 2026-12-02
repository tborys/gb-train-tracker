/**
 * Anon reads rail data only through the read RPCs
 * (supabase/migrations/20261121100000_close_anon_table_reads.sql,
 * docs/security.md): no table or view is readable with the publishable key,
 * every function anon can execute is a known one with a bounded answer, and
 * each of them still answers.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type postgres from 'postgres';
import { londonParts, MIN, tileKey } from '@gbtt/shared';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;
const N = Date.now();
const at = (min: number) => new Date(N + min * MIN);
const ROLES = ['anon', 'authenticated'] as const;

const RELATIONS = ['location', 'service', 'service_call', 'train_position', 'darwin_reason', 'worker_heartbeat', 'station', 'freshness', 'share', 'share_created', 'live_watch', 'live_reader'];

// every function anon and authenticated may call, and why its answer is bounded
const CALLABLE: Record<string, string> = {
  create_share: 'one share; global and per-client caps',
  departures: 'limit 15',
  gbtt_planned_class: 'pure, reads no table',
  gbtt_platform: 'pure, reads no table',
  resolve_share: 'one share',
  revoke_share: 'a boolean',
  search_journeys: 'limit 10',
  search_journeys_any: 'limit 10, at most 20 stations a side',
  search_stations: 'limit 8, query at most 80 characters',
  search_trains: 'limit 50, headcode pattern only',
  service_card: 'one service',
  snapshot: 'live positions seen in the last 30 min',
  stations: 'the station list, a few thousand reference rows',
  watch_live: 'an integer; at most 6 tiles and 1 service per tab',
};

describe('anon reads only through the read RPCs', { skip }, () => {
  let db: TestDb;
  let sql: postgres.Sql;
  let today = '';
  const anon = <T>(fn: (tx: postgres.TransactionSql) => Promise<T>) => asRole(sql, 'anon', fn);
  const one = async (q: (tx: postgres.TransactionSql) => Promise<postgres.Row[]>) => (await anon(q))[0]!.r as unknown;

  before(async () => {
    db = await startTestDb();
    sql = db.sql;
    today = londonParts(N).date;
    await sql`insert into location ${sql([
      { tiploc: 'YORK', stanox: '86031', crs: 'YRK', name: 'York', lat: 51.3185, lon: -0.557, is_station: true },
      { tiploc: 'GUILDFD', stanox: '86061', crs: 'GLD', name: 'Guildford', lat: 51.2369, lon: -0.5803, is_station: true },
    ])}`;
    // 80 services with one headcode prefix, all calling at York then Guildford in the next hour
    const ids = Array.from({ length: 80 }, (_, i) => `R${String(i).padStart(3, '0')}:${today}`);
    await sql`insert into service ${sql(
      ids.map((id, i) => ({
        service_id: id, train_uid: id.slice(0, 4), run_date: today, headcode: `1A${String(i % 100).padStart(2, '0')}`, status: 'running',
        origin_tiploc: 'YORK', destination_tiploc: 'GUILDFD', origin_dep: at(i % 50), dest_arr: at((i % 50) + 15), power_type: 'EMU', timing_load: '450',
      })),
    )}`;
    await sql`insert into service_call ${sql(
      ids.flatMap((id, i) => [
        { service_id: id, seq: 1, tiploc: 'YORK', is_public: true, dep_sched: at(i % 50), arr_sched: null },
        { service_id: id, seq: 2, tiploc: 'GUILDFD', is_public: true, dep_sched: null, arr_sched: at((i % 50) + 15) },
      ]),
    )}`;
    await sql`insert into train_position ${sql(
      ids.map((id) => ({
        service_id: id, lat: 51.3, lon: -0.56, bearing: 180, method: 'td_berth', observed_at: at(-1), computed_at: at(0), tile: tileKey(51.3, -0.56), position_text: 'At York',
      })),
    )}`;
    await sql`insert into worker_heartbeat (component, last_seen, last_feed_at, mode, stats) values ('feed-worker', now(), now(), 'live', '{"trains": 80}')`;
    await sql`insert into darwin_reason (kind, code, text) values ('late', 101, 'This train has been delayed by a signalling fault')`;
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  for (const role of ROLES)
    for (const rel of RELATIONS)
      it(`${role} cannot select from ${rel}`, async () => {
        await assert.rejects(asRole(sql, role, (tx) => tx.unsafe(`select * from public.${rel} limit 1`)), /permission denied/);
      });

  for (const role of ROLES)
    it(`${role} may execute only the known RPCs, each SECURITY DEFINER or reading no table`, async () => {
      const rows = await sql`select p.proname, p.prosecdef, p.provolatile, p.proconfig, pg_get_userbyid(p.proowner) as owner
        from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege(${role}, p.oid, 'execute') order by 1`;
      assert.deepEqual(rows.map((r) => r.proname), Object.keys(CALLABLE).sort());
      for (const r of rows) {
        assert.deepEqual(r.proconfig, ['search_path=""'], `${r.proname} search_path`);
        assert.equal(r.owner, 'postgres', `${r.proname} owner`);
        // an invoker function would need table grants anon no longer has; only pure helpers stay invoker
        if (!r.prosecdef) assert.equal(r.provolatile, 'i', `${r.proname} is invoker but not immutable`);
      }
    });

  it('crs_tiplocs is an internal helper now', async () => {
    await assert.rejects(anon((tx) => tx`select public.crs_tiplocs('YRK')`), /permission denied/);
  });

  it('every read RPC still answers as anon, within its row limit', async () => {
    const snap = (await one((tx) => tx`select public.snapshot() as r`)) as { trains: unknown[]; heartbeat: { mode: string } };
    assert.equal(snap.trains.length, 80);
    assert.equal(snap.heartbeat.mode, 'live');
    const tiled = (await one((tx) => tx`select public.snapshot(${[tileKey(51.3, -0.56)]}::text[]) as r`)) as { trains: unknown[] };
    assert.equal(tiled.trains.length, 80);
    assert.deepEqual(((await one((tx) => tx`select public.stations() as r`)) as Array<{ crs: string }>).map((s) => s.crs).sort(), ['GLD', 'YRK']);
    const card = (await one((tx) => tx`select public.service_card(${`R001:${today}`}) as r`)) as { service: { headcode: string }; calls: unknown[]; position: unknown };
    assert.equal(card.service.headcode, '1A01');
    assert.equal(card.calls.length, 2);
    assert.ok(card.position);
    // a window a year wide still returns at most 15
    const deps = (await one((tx) => tx`select public.departures('YRK', ${at(-60 * 24 * 365)}, ${at(60 * 24 * 365)}) as r`)) as unknown[];
    assert.equal(deps.length, 15);
    assert.equal(((await one((tx) => tx`select public.search_trains('1A') as r`)) as unknown[]).length, 50);
    assert.deepEqual(await one((tx) => tx`select public.search_trains('select') as r`), []);
    assert.equal(((await one((tx) => tx`select public.search_journeys('YRK', 'GLD', ${at(-1)}) as r`)) as unknown[]).length, 10);
    assert.equal(((await one((tx) => tx`select public.search_journeys_any(${['YRK']}::text[], ${['GLD']}::text[], ${at(-1)}) as r`)) as unknown[]).length, 10);
    assert.deepEqual(await one((tx) => tx`select public.search_journeys_any(${Array(21).fill('YRK')}::text[], ${['GLD']}::text[], ${at(-1)}) as r`), [], 'at most 20 stations a side');
    assert.deepEqual(await one((tx) => tx`select public.search_journeys_any(${[]}::text[], ${['GLD']}::text[]) as r`), []);
    assert.equal(((await one((tx) => tx`select public.search_stations('York') as r`)) as Array<{ name: string }>)[0]?.name, 'York');
    assert.deepEqual(await one((tx) => tx`select public.search_stations(${'x'.repeat(81)}) as r`), []);
    assert.equal(await one((tx) => tx`select public.gbtt_planned_class('EMU', '450') as r`), '450');
    assert.equal(await one((tx) => tx`select public.gbtt_platform('2', null, false) as r`), '2');
  });

  it('the share RPCs and watch_live still work as anon', async () => {
    const created = await sql.begin(async (tx) => {
      await tx.unsafe('set local role anon');
      return (await tx`select public.create_share(${`R010:${today}`}::text, null::text) as r`)[0]!.r as { token: string; revoke_key: string };
    });
    const resolved = (await one((tx) => tx`select public.resolve_share(${created.token}) as r`)) as { service_id: string };
    assert.equal(resolved.service_id, `R010:${today}`);
    const revoked = await sql.begin(async (tx) => {
      await tx.unsafe('set local role anon');
      return (await tx`select public.revoke_share(${created.token}, ${created.revoke_key}) as r`)[0]!.r;
    });
    assert.equal(revoked, true);
    // 0: no worker has read live_watch, so the tab keeps polling; the call itself is allowed
    assert.equal(await one((tx) => tx`select public.watch_live(gen_random_uuid(), ${['tile:z8/127/85']}::text[]) as r`), 0);
  });
});
