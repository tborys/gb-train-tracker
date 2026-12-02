/**
 * Milestone 2 core schema (design §5, M2-AC21 schema/RLS part): the anon role
 * cannot read or write the tables, and sees liveness only through snapshot.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;

describe('core schema', { skip }, () => {
  let db: TestDb;
  before(async () => {
    db = await startTestDb();
    const { sql } = db;
    await sql`insert into location (tiploc, crs, name, lat, lon, is_station) values ('YORK', 'YRK', 'York', 51.3185, -0.5569, true)`;
    await sql`insert into service (service_id, train_uid, run_date, headcode, status, origin_dep) values ('C12345:2026-11-17', 'C12345', '2026-11-17', '1A23', 'running', now())`;
    await sql`insert into service_call (service_id, seq, tiploc, dep_sched) values ('C12345:2026-11-17', 1, 'YORK', now())`;
    await sql`insert into train_position (service_id, lat, lon, bearing, method, observed_at, computed_at, tile, position_text)
              values ('C12345:2026-11-17', 51.3, -0.55, 90, 'td_berth', now(), now(), 'z8/127/85', 'At York')`;
    await sql`insert into worker_heartbeat (component, last_seen, last_feed_at, mode, stats) values ('feed-worker', now(), now(), 'live', '{"trains": 1}')`;
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  it('anon reads no table directly (the read RPCs are the only way in, 20261121100000_close_anon_table_reads.sql)', async () => {
    for (const t of ['location', 'service', 'service_call', 'train_position', 'freshness']) {
      await assert.rejects(asRole(db.sql, 'anon', (tx) => tx.unsafe(`select count(*) from ${t}`)), /permission denied/, t);
    }
  });

  for (const stmt of [
    "insert into location (tiploc, name) values ('X', 'X')",
    "update service set status = 'cancelled'",
    'delete from train_position',
    'truncate service_call cascade',
    "update worker_heartbeat set mode = 'mock'",
  ]) {
    it(`anon cannot write: ${stmt}`, async () => {
      await assert.rejects(asRole(db.sql, 'anon', (tx) => tx.unsafe(stmt)), /permission denied/);
    });
  }

  it('anon sees heartbeat liveness through snapshot, but not the heartbeat table or its stats', async () => {
    const [r] = await asRole(db.sql, 'anon', (tx) => tx`select public.snapshot() -> 'heartbeat' as hb`);
    const hb = r!.hb as Record<string, unknown>;
    assert.equal(hb.mode, 'live');
    assert.ok(hb.last_seen);
    assert.equal(hb.stats, undefined);
    await assert.rejects(asRole(db.sql, 'anon', (tx) => tx`select last_seen from worker_heartbeat`), /permission denied/);
    await assert.rejects(asRole(db.sql, 'anon', (tx) => tx`select stats from worker_heartbeat`), /permission denied/);
  });

  it('retention keeps today, drops two-day-old services and stale positions', async () => {
    const { sql } = db;
    await sql`insert into service (service_id, train_uid, run_date, status) values
      ('OLD:x', 'OLD', (now() at time zone 'Europe/London')::date - 2, 'terminated'),
      ('TODAY:x', 'TODAY', (now() at time zone 'Europe/London')::date, 'scheduled')`;
    await sql`update train_position set observed_at = now() - interval '31 minutes'`;
    await sql`select gbtt_retention()`;
    const ids = (await sql`select service_id from service order by 1`).map((r) => r.service_id);
    assert.ok(!ids.includes('OLD:x'), 'two-day-old service deleted');
    assert.ok(ids.includes('TODAY:x'), "today's service kept");
    assert.equal((await sql`select count(*)::int n from train_position`)[0]!.n, 0, 'stale position deleted');
  });

  it('schedules the retention job with pg_cron', async () => {
    const [job] = await db.sql`select schedule from cron.job where jobname = 'gbtt-retention'`;
    assert.equal(job?.schedule, '*/10 * * * *');
  });
});
