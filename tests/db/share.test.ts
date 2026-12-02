/**
 * Share links in the database (design §7): M2-AC7 (database part), M2-AC9
 * (RPC part), M2-AC10 and M2-AC11. Every share call runs as anon, committed,
 * the way the browser makes it through PostgREST.
 *
 * The clock: everything is judged against now(), so feed events are written
 * with back-dated times (an arrival 31 minutes ago is past the 30 minute
 * grace). The hard maximum is tested on the real clock with a schedule that
 * runs out two seconds after the share is created.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;

interface Created {
  token: string;
  revoke_key: string;
  hard_expires_at: string;
}
interface Resolved {
  service_id: string;
  alight_tiploc: string | null;
  live_until: string;
  ended_at: string | null;
  ended_reason: string | null;
}

describe('share links', { skip }, () => {
  let db: TestDb;
  let sql: postgres.Sql;
  before(async () => {
    db = await startTestDb();
    sql = db.sql;
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  beforeEach(async () => {
    await sql`delete from service`;
    await sql`delete from share_created`;
  });

  /** A running service from ORIGIN through MIDDLE to DEST, due at DEST in `destInMin` minutes. */
  async function service(id: string, opts: { status?: string; destInMin?: number | null } = {}) {
    const dest = opts.destInMin === null ? null : (opts.destInMin ?? 60);
    await sql`insert into service (service_id, train_uid, run_date, status, origin_tiploc, destination_tiploc, origin_dep, dest_arr)
      values (${id}, ${id}, current_date, ${opts.status ?? 'running'}, 'ORIGIN', 'DEST', now() - interval '30 minutes',
              case when ${dest}::int is null then null else now() + make_interval(mins => ${dest}::int) end)`;
    await sql`insert into service_call (service_id, seq, tiploc, dep_sched, arr_sched) values
      (${id}, 1, 'ORIGIN', now() - interval '30 minutes', null),
      (${id}, 2, 'MIDDLE', now() + interval '10 minutes', now() + interval '9 minutes'),
      (${id}, 3, 'DEST', null, now() + interval '1 hour')`;
  }

  function anon<T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
    return sql.begin(async (tx) => {
      await tx.unsafe('set local role anon');
      return fn(tx);
    }) as Promise<T>;
  }
  async function create(id: string, alight: string | null = null): Promise<Created> {
    const [r] = await anon((tx) => tx`select create_share(${id}::text, ${alight}::text) as r`);
    return r!.r as Created;
  }
  async function resolve(token: string): Promise<Resolved | null> {
    const [r] = await anon((tx) => tx`select resolve_share(${token}::text) as r`);
    return r!.r as Resolved | null;
  }
  async function revoke(token: string, key: string): Promise<boolean> {
    const [r] = await anon((tx) => tx`select revoke_share(${token}::text, ${key}::text) as r`);
    return r!.r as boolean;
  }
  async function cleanupLeaves(): Promise<number> {
    await sql`select share_cleanup()`;
    return (await sql`select count(*)::int n from share`)[0]!.n as number;
  }
  const ago = (min: number) => sql`now() - make_interval(mins => ${min})`;

  describe('token security (M2-AC9)', () => {
    it('hands out 32 random bytes once and stores only their sha256', async () => {
      await service('S1');
      const a = await create('S1');
      const b = await create('S1');
      for (const t of [a.token, a.revoke_key]) assert.match(t, /^[A-Za-z0-9_-]{43}$/, 'base64url, no padding');
      const bytes = Buffer.from(a.token, 'base64url');
      assert.equal(bytes.length, 32);
      assert.notEqual(a.token, b.token);
      assert.notEqual(a.token, a.revoke_key);

      const rows = await sql`select token_hash, revoke_hash from share`;
      const stored = rows.map((r) => Buffer.from(r.token_hash as Uint8Array).toString('hex'));
      const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'base64url')).digest('hex');
      assert.ok(stored.includes(sha(a.token)), 'stored value is sha256 of the token');
      assert.ok(!stored.includes(bytes.toString('hex')), 'token itself not stored');
      const [mine] = await sql`select revoke_hash from share where token_hash = ${Buffer.from(sha(a.token), 'hex')}`;
      assert.equal(Buffer.from(mine!.revoke_hash as Uint8Array).toString('hex'), sha(a.revoke_key));
    });

    it('treats malformed and unknown tokens as not live', async () => {
      for (const t of ['', 'abc', 'x'.repeat(43), `${'A'.repeat(42)}=`, 'A'.repeat(44)]) assert.equal(await resolve(t), null, t);
    });
  });

  describe('access control and caps (M2-AC11)', () => {
    for (const stmt of [
      'select * from share',
      "insert into share (token_hash, service_id, hard_expires_at, revoke_hash) values ('\\x00', 'S1', now(), '\\x00')",
      "update share set ended_reason = 'arrived'",
      'delete from share',
      'truncate share',
      'select * from share_created',
      'select share_cleanup()',
      "select share_sync('S1')",
      "select * from share_journey_end('S1', null)",
    ]) {
      it(`anon cannot: ${stmt}`, async () => {
        await assert.rejects(asRole(sql, 'anon', (tx) => tx.unsafe(stmt)), /permission denied/);
      });
    }

    it('refuses unknown, terminated, cancelled and not-yet-activated services', async () => {
      await assert.rejects(create('NOPE'), /unknown service/);
      for (const status of ['terminated', 'cancelled', 'scheduled']) {
        await service(status, { status });
        await assert.rejects(create(status), new RegExp(`service is ${status}`));
      }
      assert.equal((await sql`select count(*)::int n from share`)[0]!.n, 0);
    });

    it('accepts a later calling point as the alighting stop and refuses anything else', async () => {
      await service('S1');
      assert.equal((await create('S1', 'MIDDLE')).token.length, 43);
      await assert.rejects(create('S1', 'ORIGIN'), /not a later calling point/);
      await assert.rejects(create('S1', 'ELSEWHERE'), /not a later calling point/);
      await sql`update service_call set arr_actual = now(), dep_actual = now() where service_id = 'S1' and seq = 2`;
      await assert.rejects(create('S1', 'MIDDLE'), /not a later calling point/, 'already passed');
      await sql`update service_call set cancelled = true where service_id = 'S1' and seq = 3`;
      await assert.rejects(create('S1', 'DEST'), /not a later calling point/, 'cancelled call');
    });

    it('allows 50 live shares at once and no more', async () => {
      await service('S1');
      await sql`insert into share (token_hash, service_id, hard_expires_at, revoke_hash)
        select sha256(int4send(g)), 'S1', now() + interval '1 hour', '\\x00' from generate_series(1, 49) g`;
      await create('S1');
      await sql`delete from share_created`;
      await assert.rejects(create('S1'), /sharing is busy/);
      await sql`update share set delete_after = now() - interval '1 second' where token_hash = sha256(int4send(1))`;
      await create('S1');
    });

    it('allows 30 shares an hour, even when each is revoked straight away', async () => {
      await service('S1');
      for (let i = 0; i < 30; i++) {
        const s = await create('S1');
        assert.equal(await revoke(s.token, s.revoke_key), true);
      }
      await assert.rejects(create('S1'), /sharing is busy/);
      await sql`update share_created set created_at = now() - interval '61 minutes'`;
      await sql`select share_cleanup()`;
      assert.equal((await sql`select count(*)::int n from share_created`)[0]!.n, 0, 'hour-old counters pruned');
      await create('S1');
    });
  });

  describe('expiry triggers (M2-AC10, M2-AC7 database part)', () => {
    it('arrival at the destination ends the share 30 minutes later, and cleanup deletes it', async () => {
      await service('S1');
      const s = await create('S1');
      const live = await resolve(s.token);
      assert.deepEqual({ ...live, live_until: undefined }, { service_id: 'S1', alight_tiploc: null, live_until: undefined, ended_at: null, ended_reason: null });

      await sql`update service_call set arr_actual = ${ago(29)} where service_id = 'S1' and seq = 3`;
      await sql`update service set status = 'terminated', ended_at = ${ago(29)} where service_id = 'S1'`;
      assert.equal((await resolve(s.token))?.ended_reason, 'arrived', 'still live in the grace window');
      assert.equal(await cleanupLeaves(), 1);

      await sql`update service_call set arr_actual = ${ago(31)} where service_id = 'S1' and seq = 3`;
      assert.equal(await resolve(s.token), null);
      assert.equal(await cleanupLeaves(), 0, 'one cleanup run deletes the row');
    });

    it('arrival at the alighting stop ends only that share', async () => {
      await service('S1');
      const off = await create('S1', 'MIDDLE');
      const through = await create('S1');
      await sql`update service_call set arr_actual = ${ago(31)} where service_id = 'S1' and seq = 2`;
      assert.equal(await resolve(off.token), null);
      assert.equal((await resolve(through.token))?.ended_reason, null);
    });

    it('a missed arrival report still ends the share once the train is reported beyond the stop', async () => {
      await service('S1');
      const off = await create('S1', 'MIDDLE');
      await sql`update service_call set dep_actual = ${ago(5)} where service_id = 'S1' and seq = 3`;
      assert.equal((await resolve(off.token))?.ended_reason, 'arrived');
    });

    it('terminating short of the destination ends the share 30 minutes later', async () => {
      await service('S1');
      const s = await create('S1');
      await sql`update service_call set arr_actual = ${ago(40)} where service_id = 'S1' and seq = 2`;
      assert.equal((await resolve(s.token))?.ended_reason, null, 'an intermediate stop is not the end');
      await sql`update service set status = 'terminated', ended_at = ${ago(29)} where service_id = 'S1'`;
      const graced = await resolve(s.token);
      assert.equal(graced?.ended_reason, 'terminated');
      await sql`update service set ended_at = ${ago(31)} where service_id = 'S1'`;
      assert.equal(await resolve(s.token), null);
      assert.equal(await cleanupLeaves(), 0);
    });

    it('cancellation ends the share 30 minutes later, and a reinstatement in time restores it', async () => {
      await service('S1');
      const s = await create('S1');
      await sql`update service set status = 'cancelled', cancelled_at_tiploc = 'ORIGIN', ended_at = ${ago(10)} where service_id = 'S1'`;
      assert.equal((await resolve(s.token))?.ended_reason, 'cancelled', 'friends see "cancelled" in the grace window');

      await sql`update service set status = 'running', cancelled_at_tiploc = null, ended_at = null where service_id = 'S1'`;
      const back = await resolve(s.token);
      assert.equal(back?.ended_reason, null);
      assert.equal(back?.ended_at, null);

      await sql`update service set status = 'cancelled', cancelled_at_tiploc = 'ORIGIN', ended_at = ${ago(31)} where service_id = 'S1'`;
      assert.equal(await resolve(s.token), null);
      await sql`update service set status = 'running', cancelled_at_tiploc = null, ended_at = null where service_id = 'S1'`;
      assert.equal(await resolve(s.token), null, 'a reinstatement after expiry does not revive the link');
      assert.equal(await cleanupLeaves(), 0);
    });

    it('a cancellation part way ends shares that go beyond it, as terminated short', async () => {
      await service('S1');
      const off = await create('S1', 'MIDDLE');
      const through = await create('S1');
      await sql`update service set status = 'cancelled', cancelled_at_tiploc = 'MIDDLE', ended_at = ${ago(1)} where service_id = 'S1'`;
      assert.equal((await resolve(off.token))?.ended_reason, null, 'still reaches MIDDLE');
      assert.equal((await resolve(through.token))?.ended_reason, 'terminated');
    });

    it('a part cancelled train keeps the share live until it reaches the cut short stop, then ends it as terminated', async () => {
      // What the worker publishes: on the cancellation the train keeps running with
      // cancelled_at_tiploc set; on arrival there it becomes terminated.
      await service('S1');
      const off = await create('S1', 'MIDDLE');
      const through = await create('S1');
      await sql`update service_call set cancelled = true where service_id = 'S1' and seq = 3`;
      await sql`update service set cancelled_at_tiploc = 'MIDDLE' where service_id = 'S1'`;
      for (const t of [off, through]) {
        const r = await resolve(t.token);
        assert.equal(r?.ended_reason, null, 'still travelling to MIDDLE');
        assert.equal(r?.ended_at, null);
      }

      const arrival = new Date(Date.now() - 5 * 60_000);
      await sql`update service_call set arr_actual = ${arrival} where service_id = 'S1' and seq = 2`;
      await sql`update service set status = 'terminated', ended_at = ${arrival} where service_id = 'S1'`;
      const ended = await resolve(through.token);
      assert.equal(ended?.ended_reason, 'terminated');
      assert.equal(new Date(ended!.ended_at!).getTime(), arrival.getTime());
      assert.equal(new Date(ended!.live_until).getTime(), arrival.getTime() + 30 * 60_000);
      assert.equal((await resolve(off.token))?.ended_reason, 'arrived', 'getting off at MIDDLE is an arrival');

      await sql`update service set ended_at = ${ago(31)} where service_id = 'S1'`;
      await sql`update service_call set arr_actual = ${ago(31)} where service_id = 'S1' and seq = 2`;
      assert.equal(await resolve(through.token), null, 'gone 30 minutes after the arrival');
    });

    it('the hard maximum ends a share with no feed events at all', async () => {
      await service('LATE');
      await sql`update service set dest_arr = now() - interval '3 hours' + interval '2 seconds' where service_id = 'LATE'`;
      const s = await create('LATE');
      assert.ok(await resolve(s.token), 'live just before the hard maximum');
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(await resolve(s.token), null);
      assert.equal(await cleanupLeaves(), 0);
    });

    it('the hard maximum is scheduled arrival + 3 h, capped at 24 h after creation', async () => {
      await service('SOON', { destInMin: 60 });
      await service('NODEST', { destInMin: null });
      await sql`update service_call set arr_sched = null where service_id = 'NODEST'`;
      await create('SOON');
      await create('NODEST');
      await create('SOON', 'MIDDLE');
      const rows = await sql`select sh.service_id, sh.alight_tiploc, extract(epoch from sh.hard_expires_at - s.dest_arr)::int dest_gap,
          extract(epoch from sh.hard_expires_at - sh.created_at)::int created_gap
        from share sh join service s using (service_id) order by 1, 2 nulls first`;
      assert.equal(rows[1]!.dest_gap, 3 * 3600, 'destination arrival + 3 h');
      assert.equal(rows[0]!.created_gap, 24 * 3600, 'no scheduled arrival: created + 24 h');
      assert.ok(Math.abs((rows[2]!.created_gap as number) - (9 * 60 + 3 * 3600)) <= 2, 'alighting stop arrival + 3 h');
    });

    it('a share would expire on creation if the train is already 3 h past its arrival, so it is refused', async () => {
      await service('GONE', { destInMin: -181 });
      await assert.rejects(create('GONE'), /past its hard expiry/);
    });

    it('revoking needs the revoke key and deletes the row at once', async () => {
      await service('S1');
      const s = await create('S1');
      const other = await create('S1');
      assert.equal(await revoke(s.token, other.revoke_key), false);
      assert.equal(await revoke(s.token, 'garbage'), false);
      assert.ok(await resolve(s.token));
      assert.equal(await revoke(s.token, s.revoke_key), true);
      assert.equal(await resolve(s.token), null);
      assert.equal((await sql`select count(*)::int n from share`)[0]!.n, 1, 'only the other share is left');
    });

    it('deleting the service deletes its shares', async () => {
      await service('S1');
      await create('S1');
      await sql`delete from service where service_id = 'S1'`;
      assert.equal((await sql`select count(*)::int n from share`)[0]!.n, 0);
    });

    it('schedules the expiry job every minute with pg_cron', async () => {
      const [job] = await sql`select schedule, command from cron.job where jobname = 'gbtt-share-expiry'`;
      assert.deepEqual({ ...job }, { schedule: '* * * * *', command: 'select public.share_cleanup()' });
    });
  });
});
