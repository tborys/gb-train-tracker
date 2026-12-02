/**
 * The publisher's copy of the retention predicate (apps/worker/src/publish/retention.ts)
 * picks exactly the services `public.gbtt_retention()` deletes. Both run on the
 * same rows at the same instant: the function's `now()` is the transaction start,
 * read back and handed to the TypeScript side.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, HOUR, londonParts, MIN } from '@gbtt/shared';
import { removedByRetention, type RetentionFields } from '../../apps/worker/src/publish/retention.ts';
import { dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;

describe('retention predicate parity (SQL and TypeScript)', { skip }, () => {
  let db: TestDb;
  before(async () => {
    db = await startTestDb();
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  it('gbtt_retention() deletes exactly the services removedByRetention() matches', async () => {
    const result = await db.sql.begin(async (tx) => {
      const [{ now }] = await tx<[{ now: number }]>`select (extract(epoch from now()) * 1000)::float8 as now`;
      const today = londonParts(now).date;
      // a minute either side of each threshold, so sub-millisecond rounding cannot decide a row
      const times = [null, now - 3 * HOUR - MIN, now - 3 * HOUR + MIN, now - HOUR - MIN, now - HOUR + MIN, now + HOUR];
      const rows: Array<RetentionFields & { service_id: string }> = [];
      for (const run_date of [addDays(today, 1), today, addDays(today, -1), addDays(today, -2)])
        for (const ended_at of [null, now - HOUR - MIN, now - HOUR + MIN])
          for (const dest_arr of times)
            for (const origin_dep of times) rows.push({ service_id: `S${rows.length}`, run_date, ended_at, dest_arr, origin_dep });
      await tx`
        insert into service (service_id, train_uid, run_date, status, origin_dep, dest_arr, ended_at)
        select x.service_id, 'U', x.run_date::date, 'running', to_timestamp(x.origin_dep / 1000), to_timestamp(x.dest_arr / 1000), to_timestamp(x.ended_at / 1000)
        from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as x(service_id text, run_date text, origin_dep float8, dest_arr float8, ended_at float8)`;
      await tx`select gbtt_retention()`;
      const kept = new Set((await tx<Array<{ service_id: string }>>`select service_id from service`).map((r) => r.service_id));
      return { now, rows, kept };
    });
    const { now, rows, kept } = result;
    const sqlRemoved = rows.filter((r) => !kept.has(r.service_id)).map((r) => r.service_id);
    const tsRemoved = rows.filter((r) => removedByRetention(r, now)).map((r) => r.service_id);
    assert.ok(sqlRemoved.length > 0 && sqlRemoved.length < rows.length, `removed ${sqlRemoved.length} of ${rows.length}`);
    assert.deepEqual(tsRemoved, sqlRemoved);
  });
});
