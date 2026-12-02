/** M3-AC6: Darwin forecasts reach the position engine through the worker's SQLite tables. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import { ScheduleStore } from '../schedule/store.ts';
import type { TrustEvent } from '../parse/trust.ts';
import { applyDarwinSchema } from './store.ts';

const T8 = Date.UTC(2026, 10, 16, 8, 0); // 08:00 London (GMT)
const TID = '872D10MV16';
const SID = 'A00001:2026-11-16';

function world(darwin = true) {
  const db = openDb(':memory:');
  const loc = db.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
  loc.run('WATRLMN', '87701', 'WAT', 'London Waterloo', 51.5031, -0.1132);
  loc.run('CLPHMJM', '87219', 'CLJ', 'Clapham Junction', 51.4642, -0.1703);
  loc.run('YORK', '86101', 'YRK', 'York', 51.3185, -0.557);
  new ScheduleStore(db).upsert({
    uid: 'A00001', stp: 'P', startDate: '2026-11-01', endDate: '2026-12-01', daysRuns: '1111111', trainStatus: 'P', category: 'OO', headcode: '2D10', atoc: 'SW',
    locations: [
      { tiploc: 'WATRLMN', dep: '0800', publicDep: '0800' },
      { tiploc: 'CLPHMJM', arr: '0808', dep: '0808', publicArr: '0808', publicDep: '0808' },
      { tiploc: 'YORK', arr: '0830', publicArr: '0830' },
    ],
  });
  applyDarwinSchema(db);
  const p = new Pipeline(db, { darwin });
  const trust = (e: TrustEvent) => p.trust.handle(e, e.msgTime);
  trust({ type: 'activation', trainId: TID, trainUid: 'A00001', scheduleStartDate: '2026-11-01', scheduleType: 'P', scheduleSource: 'C', originStanox: '87701', originDep: T8, tocId: '84', msgTime: T8 - 30 * MIN });
  // 6 min late away from Waterloo
  trust({ type: 'movement', trainId: TID, eventType: 'DEPARTURE', stanox: '87701', actual: T8 + 6 * MIN, planned: T8, terminated: false, offRoute: false, correction: false, msgTime: T8 + 6 * MIN });
  return { db, p };
}

/** Darwin's row for the train, as the store writes it */
function darwinRows(db: ReturnType<typeof openDb>, at: number, cljEta: number | null) {
  db.prepare("INSERT OR REPLACE INTO darwin_service (rid, service_id, ssd, updated_at) VALUES ('202611167100001', ?, '2026-11-16', ?)").run(SID, at);
  const call = db.prepare("INSERT OR REPLACE INTO darwin_call (rid, tpl, wt, arr_et, dep_et, updated_at) VALUES ('202611167100001', ?, ?, ?, ?, ?)");
  call.run('WATRLMN', '08:00', null, null, at);
  call.run('CLPHMJM', '08:08', cljEta, cljEta === null ? null : cljEta + MIN / 2, at);
  call.run('YORK', '08:30', T8 + 34 * MIN, null, at);
}

describe('Darwin forecasts in the worker (M3-AC6)', () => {
  it('a train Darwin expects to recover time is placed by darwin_interp, and the stats count it', () => {
    const { db, p } = world();
    darwinRows(db, T8 + 6 * MIN, T8 + 12 * MIN); // Clapham Junction in 6 min, not the booked 8
    const { rows } = p.tick(T8 + 9 * MIN);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.method, 'darwin_interp');
    assert.equal(rows[0]!.runMs, 6 * MIN);
    assert.equal(rows[0]!.toTiploc, 'CLPHMJM');
    const stats = p.stats(rows);
    assert.equal(stats.darwin_interp, 1);
    assert.equal(stats.trust_interp, 0);
    assert.equal(stats.darwin_interp_pct, 100);
    const stored = db.prepare('SELECT method, run_ms FROM train_position').get() as { method: string; run_ms: number };
    assert.deepEqual({ ...stored }, { method: 'darwin_interp', run_ms: 6 * MIN });
  });

  it('picks up a later Darwin update, and falls back to TRUST when Darwin loses its estimate', () => {
    const { db, p } = world();
    assert.equal(p.tick(T8 + 7 * MIN).rows[0]!.method, 'trust_interp', 'no Darwin data yet');
    darwinRows(db, T8 + 7 * MIN, T8 + 15 * MIN);
    assert.equal(p.tick(T8 + 8 * MIN).rows[0]!.runMs, 9 * MIN);
    db.prepare("UPDATE darwin_call SET arr_et = NULL, dep_et = NULL, delayed = 1, updated_at = ? WHERE tpl = 'CLPHMJM'").run(T8 + 8 * MIN);
    db.prepare('UPDATE darwin_service SET updated_at = ?').run(T8 + 8 * MIN);
    assert.equal(p.tick(T8 + 9 * MIN).rows[0]!.method, 'trust_interp');
  });

  it('is off unless the worker reads Darwin', () => {
    const { db, p } = world(false);
    darwinRows(db, T8 + 6 * MIN, T8 + 12 * MIN);
    assert.equal(p.tick(T8 + 9 * MIN).rows[0]!.method, 'trust_interp');
    assert.equal(p.darwin, null);
  });
});
