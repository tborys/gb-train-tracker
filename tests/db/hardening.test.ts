/**
 * Public hardening (supabase/migrations/20261119100000_public_hardening.sql,
 * docs/security.md): new objects are not exposed to anon by default, the
 * views carry no write grants, long station searches are refused, and one
 * client cannot use up the shares for everyone.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type postgres from 'postgres';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;

describe('public hardening', { skip }, () => {
  let db: TestDb;
  let sql: postgres.Sql;
  before(async () => {
    db = await startTestDb();
    sql = db.sql;
    await sql`insert into location (tiploc, crs, name, lat, lon, is_station) values ('YORK', 'YRK', 'York', 51.3185, -0.5569, true)`;
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  it('a table created later is neither readable nor writable by anon, even without RLS', async () => {
    await sql`create table public.later_table (x int)`;
    await sql`insert into public.later_table values (1)`;
    await assert.rejects(asRole(sql, 'anon', (tx) => tx`select * from public.later_table`), /permission denied/);
    await assert.rejects(asRole(sql, 'anon', (tx) => tx`insert into public.later_table values (2)`), /permission denied/);
    await sql`drop table public.later_table`;
  });

  it('a function created later is not executable by anon', async () => {
    await sql`create function public.later_fn() returns int language sql as 'select 1'`;
    await assert.rejects(asRole(sql, 'anon', (tx) => tx`select public.later_fn()`), /permission denied/);
    await sql`drop function public.later_fn()`;
  });

  it('anon has no privilege on the station and freshness views', async () => {
    const rows = await sql`select table_name, privilege_type from information_schema.role_table_grants
      where grantee in ('anon', 'authenticated') and table_schema = 'public' and table_name in ('station', 'freshness')`;
    assert.deepEqual(rows.map((r) => ({ ...r })), []);
  });

  it('search_stations still finds a station and refuses a query over 80 characters', async () => {
    const run = (q: string) => asRole(sql, 'anon', async (tx) => (await tx`select search_stations(${q}::text) as r`)[0]!.r as { name: string }[]);
    assert.equal((await run('York'))[0]?.name, 'York');
    assert.deepEqual(await run('York' + ' '.repeat(10) + 'x'.repeat(80)), []);
  });

  describe('per-client share cap', () => {
    beforeEach(async () => {
      await sql`delete from service`;
      await sql`delete from share_created`;
      await sql`insert into service (service_id, train_uid, run_date, status, origin_tiploc, destination_tiploc, origin_dep, dest_arr)
        values ('S1', 'S1', current_date, 'running', 'ORIGIN', 'DEST', now() - interval '30 minutes', now() + interval '1 hour')`;
      await sql`insert into service_call (service_id, seq, tiploc, dep_sched, arr_sched) values
        ('S1', 1, 'ORIGIN', now() - interval '30 minutes', null), ('S1', 3, 'DEST', null, now() + interval '1 hour')`;
    });

    /** create_share as anon, committed, with the headers PostgREST would set for this caller. */
    function create(headers: Record<string, string> | null) {
      return sql.begin(async (tx) => {
        await tx.unsafe('set local role anon');
        if (headers) await tx`select set_config('request.headers', ${JSON.stringify(headers)}, true)`;
        return (await tx`select create_share('S1'::text, null::text) as r`)[0]!.r;
      });
    }

    it('allows 10 shares an hour per client, then says busy, while other clients can still share', async () => {
      for (let i = 0; i < 10; i++) await create({ 'cf-connecting-ip': '203.0.113.7' });
      await assert.rejects(create({ 'cf-connecting-ip': '203.0.113.7' }), /sharing is busy/);
      await create({ 'cf-connecting-ip': '198.51.100.2' });
      await create({ 'x-forwarded-for': '192.0.2.9, 10.0.0.1' });
    });

    it('stores only a hash of the client, and an hour later the client can share again', async () => {
      for (let i = 0; i < 10; i++) await create({ 'x-forwarded-for': '203.0.113.7' });
      const [row] = await sql`select encode(client, 'hex') c from share_created limit 1`;
      assert.equal(row!.c.length, 64, 'sha256');
      assert.ok(!Buffer.from(row!.c, 'hex').toString('latin1').includes('203.0.113.7'));
      await assert.rejects(create({ 'x-forwarded-for': '203.0.113.7' }), /sharing is busy/);
      await sql`update share_created set created_at = now() - interval '61 minutes'`;
      await create({ 'x-forwarded-for': '203.0.113.7' });
    });

    it('a call with no client headers is bound only by the global caps', async () => {
      for (let i = 0; i < 12; i++) await create(null);
      assert.equal((await sql`select count(*)::int n from share_created where client is null`)[0]!.n, 12);
    });

    it('anon cannot call share_client directly', async () => {
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`select public.share_client()`), /permission denied/);
    });
  });
});
