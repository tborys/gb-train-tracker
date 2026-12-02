/**
 * The browser share client (apps/web/lib/share-client.ts) against the real
 * share RPCs. A small stand-in for PostgREST runs each /rest/v1/rpc/<fn> call
 * as anon with the JSON body as named arguments, and turns a raised exception
 * into PostgREST's `{code, message}` error body.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type postgres from 'postgres';
import { dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';
import { ShareError, supabaseShareApi, viewState } from '../../apps/web/lib/share-client.ts';

const skip = dbTestsUnavailable() ?? undefined;

describe('share client on the share RPCs', { skip }, () => {
  let db: TestDb;
  let sql: postgres.Sql;
  const urls: string[] = [];
  before(async () => {
    db = await startTestDb();
    sql = db.sql;
  }, { timeout: 120_000 });
  after(async () => db?.stop());
  beforeEach(async () => {
    await sql`delete from service`;
    await sql`delete from share_created`;
  });

  const postgrest = (async (url: string, init: RequestInit) => {
    urls.push(url);
    const fn = url.split('/rpc/')[1]!;
    assert.match(fn, /^(create_share|resolve_share|revoke_share)$/);
    const args = JSON.parse(String(init.body)) as Record<string, string | null>;
    const names = Object.keys(args);
    try {
      // committed, as anon: the way PostgREST runs an RPC that writes
      const rows = await sql.begin(async (tx) => {
        await tx.unsafe('set local role anon');
        return tx.unsafe(`select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}::text`).join(', ')}) as r`, names.map((n) => args[n]!));
      });
      return Response.json(rows[0]!.r ?? null);
    } catch (e) {
      const err = e as { code?: string; message: string };
      return Response.json({ code: err.code, message: err.message }, { status: err.code?.startsWith('53') ? 503 : 400 });
    }
  }) as unknown as typeof fetch;
  const api = supabaseShareApi('https://local.test', 'anon-key', postgrest);

  async function service(id: string, status = 'running') {
    await sql`insert into service (service_id, train_uid, run_date, status, origin_tiploc, destination_tiploc, origin_dep, dest_arr)
      values (${id}, ${id}, current_date, ${status}, 'ORIGIN', 'DEST', now() - interval '30 minutes', now() + interval '1 hour')`;
    await sql`insert into service_call (service_id, seq, tiploc, dep_sched, arr_sched, is_public) values
      (${id}, 1, 'ORIGIN', now() - interval '30 minutes', null, true),
      (${id}, 2, 'MIDDLE', now() + interval '10 minutes', now() + interval '9 minutes', true),
      (${id}, 3, 'DEST', null, now() + interval '1 hour', true)`;
  }

  it('create, resolve live, arrive at the alighting stop (final state), revoke', async () => {
    await service('S1');
    const s = await api.create('S1', 'MIDDLE');
    assert.match(s.token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(s.revokeKey);
    assert.equal(viewState(await api.resolve(s.token), Date.now()).state, 'live');

    await sql`update service_call set arr_actual = now() - interval '2 minutes' where service_id = 'S1' and seq = 2`;
    const v = viewState(await api.resolve(s.token), Date.now());
    assert.equal(v.state, 'final');
    assert.equal(v.state === 'final' && v.record.endedReason, 'arrived');
    assert.equal(v.state === 'final' && v.record.alightTiploc, 'MIDDLE');

    assert.equal(await api.revoke(s.token, s.revokeKey!), true);
    assert.equal(await api.resolve(s.token), null);
    assert.ok(urls.every((u) => !u.includes(s.token) && !u.includes(s.revokeKey!)));
  });

  it('a cancelled train cannot be shared; over the cap the user reads "Sharing is busy, try later"', async () => {
    await service('C1', 'cancelled');
    await assert.rejects(api.create('C1'), (e: unknown) => e instanceof ShareError && e.kind === 'not-shareable');

    await service('B1');
    await sql`insert into share_created (created_at) select now() from generate_series(1, 30)`;
    await assert.rejects(api.create('B1'), (e: unknown) => e instanceof ShareError && e.kind === 'busy' && e.message === 'Sharing is busy, try later.');
  });
});
