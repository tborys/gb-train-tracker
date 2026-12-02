/**
 * plannedClass() (packages/shared/src/stock.ts) and public.gbtt_planned_class
 * (supabase/migrations/20261118120000_planned_stock.sql) agree on every input,
 * so a card shows the same class from the local store and from Supabase.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plannedClass } from '@gbtt/shared';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../support/test-db.ts';

const skip = dbTestsUnavailable() ?? undefined;

// power types and timing loads seen in the SCHEDULE full extract, plus edge cases
const POWER = [null, '', 'EMU', 'DMU', 'DEM', 'EML', 'D', 'E', 'ED', 'HST', 'emu'];
const LOAD = [null, '', '0', '00', '07', '69', '195', '378', '800', '1600', '2400', 'E', 'S', 'X', '80a', ' 800', '800 '];

describe('planned class parity (SQL and TypeScript)', { skip }, () => {
  let db: TestDb;
  before(async () => {
    db = await startTestDb();
  }, { timeout: 120_000 });
  after(async () => db?.stop());

  it('gbtt_planned_class() returns what plannedClass() returns, as anon', async () => {
    const pairs = POWER.flatMap((p) => LOAD.map((l) => ({ p, l })));
    const rows = await asRole(db.sql, 'anon', (tx) =>
      tx<Array<{ i: number; c: string | null }>>`
        select (x.ordinality - 1)::int as i, public.gbtt_planned_class(x.v ->> 'p', x.v ->> 'l') as c
        from jsonb_array_elements(${JSON.stringify(pairs)}::text::jsonb) with ordinality as x(v, ordinality)`,
    );
    const sql = rows.sort((a, b) => a.i - b.i).map((r) => r.c);
    const ts = pairs.map(({ p, l }) => plannedClass(p, l));
    assert.ok(ts.filter(Boolean).length >= 10, 'some inputs have a class');
    assert.deepEqual(sql, ts);
  });
});
