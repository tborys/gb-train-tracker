/**
 * Private Realtime channels and viewer announcements
 * (supabase/migrations/20261120100000_private_realtime.sql, docs/security.md).
 *
 * Realtime authorises a private channel the way these tests do: inside a
 * transaction, as the client's role, with `realtime.topic` set, it selects
 * (may this client receive?) and inserts (may it send?) a row of
 * realtime.messages, then rolls back. Anon may receive broadcasts on `tile:`
 * and `svc:` and nothing else, and may never send. Browsers announce what
 * they watch through watch_live; only the worker (service role) reads it.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type postgres from 'postgres';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;
const V1 = '00000000-0000-4000-8000-000000000001';
const V2 = '00000000-0000-4000-8000-000000000002';

describe('private Realtime channels and announcements', { skip }, () => {
  let db: TestDb;
  let sql: postgres.Sql;
  before(async () => {
    db = await startTestDb();
    sql = db.sql;
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  /** Realtime's two checks for `role` on `topic`. */
  async function access(role: 'anon' | 'authenticated', topic: string, extension = 'broadcast'): Promise<{ read: boolean; write: boolean }> {
    let read = false;
    let write = false;
    await sql.begin(async (tx) => {
      await tx`select set_config('realtime.topic', ${topic}, true)`;
      await tx`insert into realtime.messages (topic, extension, private) values (${topic}, ${extension}, true)`;
      await tx.unsafe(`set local role ${role}`);
      read = (await tx`select count(*)::int as n from realtime.messages where topic = ${topic} and extension = ${extension}`)[0]!.n > 0;
      await tx`savepoint w`;
      try {
        await tx`insert into realtime.messages (topic, extension, payload, event, private) values (${topic}, ${extension}, '{}', 'pos', true)`;
        write = true;
      } catch (e) {
        assert.match(String(e), /row-level security/);
        await tx`rollback to savepoint w`;
      }
      throw new Error('rollback');
    }).catch((e) => {
      if (String(e).includes('rollback') === false) throw e;
    });
    return { read, write };
  }

  it('anon and authenticated receive on tile: and svc: but can never send', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      for (const topic of ['tile:z8/127/85', 'svc:C04488:2026-11-16']) {
        assert.deepEqual(await access(role, topic), { read: true, write: false }, `${role} on ${topic}`);
      }
    }
  });

  it('anon can neither receive nor send on any other channel, nor use presence', async () => {
    for (const topic of ['viewers', 'worker', 'tiles', 'admin:x', '']) assert.deepEqual(await access('anon', topic), { read: false, write: false }, topic);
    assert.deepEqual(await access('anon', 'tile:z8/127/85', 'presence'), { read: false, write: false });
  });

  describe('watch_live and live_watched', () => {
    beforeEach(async () => {
      await sql`delete from live_watch`;
      await sql`delete from live_reader`;
    });
    /** as anon, committed (asRole rolls back) */
    const watch = async (viewer: string, channels: string[]) => {
      let n = -1;
      await sql.begin(async (tx) => {
        await tx`set local role anon`;
        n = (await tx`select watch_live(${viewer}::uuid, ${channels}::text[]) as n`)[0]!.n as number;
      });
      return n;
    };
    const watched = async (since: string | null = null) => {
      let out: { v: string; viewers: number; channels?: string[] } | undefined;
      await sql.begin(async (tx) => {
        await tx`set local role service_role`;
        out = (await tx`select live_watched(${since}) as r`)[0]!.r;
      });
      return out!;
    };

    it('keeps valid names only, at most 6 tiles then 1 service, and says 0 until the worker reads', async () => {
      const tiles = Array.from({ length: 8 }, (_, i) => `tile:z8/${i}/1`);
      assert.equal(await watch(V1, ['svc:A:1', 'viewers', tiles[0]!, tiles[0]!, 'svc:B:1', 'tile:z8/300/1', 'tile:*', ...tiles]), 0);
      const [row] = await sql`select channels from live_watch where viewer = ${V1}`;
      assert.deepEqual(row!.channels, [...tiles.slice(0, 6), 'svc:A:1']);
      await watched();
      assert.equal(await watch(V1, [tiles[0]!]), 150, 'live once the worker has read');
    });

    it('the worker sees the distinct channels and a viewer count; an unchanged answer leaves out the list', async () => {
      await watch(V1, ['tile:z8/1/1', 'svc:A:1']);
      await watch(V2, ['tile:z8/1/1', 'tile:z8/2/2']);
      const a = await watched();
      assert.deepEqual(a.channels, ['svc:A:1', 'tile:z8/1/1', 'tile:z8/2/2']);
      assert.equal(a.viewers, 2);
      assert.deepEqual(await watched(a.v), { v: a.v, viewers: 2 });
      // an empty list removes the tab
      assert.equal(await watch(V2, []), 150);
      assert.deepEqual((await watched(a.v)).channels, ['svc:A:1', 'tile:z8/1/1']);
    });

    it('announcements expire after 150 s and a worker silent for 30 s means no pushes', async () => {
      await watch(V1, ['tile:z8/1/1']);
      await sql`update live_watch set expires_at = now() - interval '1 second'`;
      assert.deepEqual((await watched()).channels, []);
      await sql`update live_reader set read_at = now() - interval '31 seconds'`;
      assert.equal(await watch(V1, ['tile:z8/1/1']), 0);
    });

    it('caps live announcements at 1000: a new tab gets 0, a known tab can still renew', async () => {
      await watched();
      await sql`insert into live_watch (viewer, channels, expires_at) select gen_random_uuid(), '{tile:z8/1/1}', now() + interval '1 minute' from generate_series(1, 999)`;
      assert.equal(await watch(V1, ['tile:z8/2/2']), 150);
      assert.equal(await watch(V2, ['tile:z8/3/3']), 0);
      assert.equal(await watch(V1, ['tile:z8/4/4']), 150);
      assert.equal((await sql`select count(*)::int as n from live_watch`)[0]!.n, 1000);
    });

    it('refuses a missing viewer and an oversized list', async () => {
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`select watch_live(null, '{tile:z8/1/1}')`), /viewer is required/);
      await assert.rejects(watch(V1, Array.from({ length: 33 }, (_, i) => `tile:z8/${i}/1`)), /too many channels/);
    });

    it('anon cannot read the tables or call live_watched', async () => {
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`select * from live_watch`), /permission denied/);
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`select * from live_reader`), /permission denied/);
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`select live_watched()`), /permission denied/);
      await assert.rejects(asRole(sql, 'anon', (tx) => tx`insert into live_watch values (gen_random_uuid(), '{}', now())`), /permission denied/);
    });
  });
});
