/** M1-AC7 (identity via TRUST), M1-AC8 (TD matcher), M1-AC12 (placement), M1-AC15 (batched writes) on fixtures. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import { ScheduleStore } from '../schedule/store.ts';
import type { ScheduleRecord } from '../schedule/types.ts';
import type { TrustEvent } from '../parse/trust.ts';
import type { TdEvent } from '../parse/td.ts';
import { HEARTBEAT_INTERVAL_MS, POSITION_INTERVAL_MS } from './writer.ts';

const DAY = '2026-11-16'; // Monday
const T8 = Date.UTC(2026, 10, 16, 8, 0);

function sched(uid: string, headcode: string, stops: Array<[string, string]>, extra: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    uid,
    stp: 'P',
    startDate: '2026-11-01',
    endDate: '2026-12-01',
    daysRuns: '1111111',
    trainStatus: 'P',
    category: 'OO',
    headcode,
    atoc: 'SW',
    locations: stops.map(([tiploc, t], i) =>
      i === 0 ? { tiploc, dep: t, publicDep: t } : i === stops.length - 1 ? { tiploc, arr: t, publicArr: t } : { tiploc, arr: t, dep: t, publicArr: t, publicDep: t },
    ),
    ...extra,
  };
}

function world() {
  const db = openDb(':memory:');
  const loc = db.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
  // SWR (TD area WK)
  loc.run('WATRLMN', '87701', 'WAT', 'London Waterloo', 51.5031, -0.1132);
  loc.run('CLPHMJM', '87219', 'CLJ', 'Clapham Junction', 51.4642, -0.1703);
  loc.run('YORK', '86101', 'YRK', 'York', 51.3185, -0.557);
  // North East (TD area NE)
  loc.run('NWCSTLE', '13702', 'NCL', 'Newcastle', 54.9683, -1.6171);
  loc.run('DRHM', '13001', 'DHM', 'Durham', 54.7792, -1.5817);
  const smart = db.prepare('INSERT INTO smart (td, from_berth, to_berth, stanox, platform, event, step_type, offset_s) VALUES (?, ?, ?, ?, ?, ?, ?, 0)');
  smart.run('WK', '0461', '0463', '87701', '5', 'D', 'B');
  smart.run('WK', '0510', '0512', '87219', '9', 'A', 'B');
  smart.run('NE', '1001', '1003', '13702', '2', 'D', 'B');
  const store = new ScheduleStore(db);
  store.upsert(sched('A00001', '2D10', [['WATRLMN', '0800'], ['CLPHMJM', '0808'], ['YORK', '0830']]));
  store.upsert(sched('B00001', '2D10', [['NWCSTLE', '0800'], ['DRHM', '0815']]));
  store.upsert(sched('C00001', '2D10', [['WATRLMN', '0805'], ['YORK', '0835']]));
  store.upsert(sched('D00001', '2D10', [['WATRLMN', '0900'], ['YORK', '0930']]));
  store.upsert(sched('F00001', '6M45', [['WATRLMN', '0800'], ['YORK', '0830']], { category: 'JJ', trainStatus: 'F' }));
  return { db, p: new Pipeline(db) };
}

const activation = (trainId: string, uid: string, originStanox: string, originDep: number): TrustEvent => ({
  type: 'activation', trainId, trainUid: uid, scheduleStartDate: '2026-11-01', scheduleType: 'P', scheduleSource: 'C', originStanox, originDep, tocId: '84', msgTime: originDep - 30 * MIN,
});
const move = (trainId: string, stanox: string, eventType: 'ARRIVAL' | 'DEPARTURE', actual: number, planned: number, terminated = false): TrustEvent => ({
  type: 'movement', trainId, eventType, stanox, actual, planned, terminated, offRoute: false, correction: false, msgTime: actual,
});
const ca = (area: string, from: string, to: string, descr: string, time: number): TdEvent => ({ type: 'CA', area, from, to, descr, time });

describe('TRUST processor (M1-AC7)', () => {
  it('resolves an activation to <uid>:<run date> and materialises service + calls', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    const s = p.state.byTrain('872D10MV16')!;
    assert.equal(s.serviceId, `A00001:${DAY}`);
    assert.equal(s.calls.length, 3);
    assert.equal(s.operator, 'South Western Railway');
    const row = db.prepare('SELECT status, headcode FROM service WHERE service_id = ?').get(s.serviceId) as Record<string, string>;
    assert.deepEqual({ ...row }, { status: 'activated', headcode: '2D10' });
    assert.equal(p.metrics.get('trust.activation_resolved'), 1);
  });

  it('applies movements: actual times, delay, running, then terminated', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8 + 2 * MIN, T8), T8 + 2 * MIN);
    const s = p.state.byTrain('872D10MV16')!;
    assert.equal(s.status, 'running');
    assert.equal(s.delayMin, 2);
    assert.equal(s.calls[0]!.actDep, T8 + 2 * MIN);
    p.trust.handle(move('872D10MV16', '86101', 'ARRIVAL', T8 + 32 * MIN, T8 + 30 * MIN, true), T8 + 32 * MIN);
    assert.equal(s.status, 'terminated');
  });

  it('cancellation, reinstatement and change of identity', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle({ type: 'cancellation', trainId: '872D10MV16', stanox: '87219', at: T8 + 9 * MIN, msgTime: 0 }, T8 + 9 * MIN);
    const s = p.state.byTrain('872D10MV16')!;
    assert.equal(s.status, 'activated'); // part cancelled: it still runs to Clapham Junction
    assert.deepEqual(s.calls.map((c) => Boolean(c.cancelled)), [false, false, true]);
    p.trust.handle({ type: 'reinstatement', trainId: '872D10MV16', stanox: '87219', at: T8 + 12 * MIN, msgTime: 0 }, T8 + 12 * MIN);
    assert.equal(s.status, 'activated');
    p.trust.handle({ type: 'change_of_identity', trainId: '872D10MV16', revisedTrainId: '872D99MV16', at: T8, msgTime: 0 }, T8);
    assert.equal(p.state.byTrain('872D99MV16')?.headcode, '2D99');
  });

  it('counts unresolved and filtered activations (M1-AC11 log evidence)', () => {
    const { p } = world();
    p.trust.handle(activation('876M45MV16', 'F00001', '87701', T8), T8);
    p.trust.handle(activation('871Z99MV16', 'NOPE01', '87701', T8), T8);
    assert.equal(p.metrics.get('filtered.freight'), 1);
    assert.equal(p.metrics.get('trust.activation_unresolved'), 1);
    assert.equal(p.state.byId.size, 0);
  });
});

describe('cancellations (part way: runs on to the stop it is cut short at)', () => {
  const TID = '872D10MV16';
  const cancelAt = (stanox: string, at: number): TrustEvent => ({ type: 'cancellation', trainId: TID, stanox, at, msgTime: at });
  const row = (db: ReturnType<typeof world>['db']) =>
    ({ ...(db.prepare('SELECT status, cancelled_at_tiploc, ended_at FROM service').get() as object) }) as { status: string; cancelled_at_tiploc: string | null; ended_at: number | null };

  it('at the origin: cancelled, ended and off the map at once', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move(TID, '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    assert.equal(p.tick(T8 + 2 * MIN).rows.length, 1);
    p.trust.handle(cancelAt('87701', T8 + 2 * MIN), T8 + 2 * MIN);
    assert.deepEqual(row(db), { status: 'cancelled', cancelled_at_tiploc: 'WATRLMN', ended_at: T8 + 2 * MIN });
    assert.deepEqual(p.state.byTrain(TID)!.calls.map((c) => Boolean(c.cancelled)), [true, true, true]);
    assert.equal(p.tick(T8 + 3 * MIN).deleted, 1);
  });

  it('from a later stop: stays on the map until it arrives there, then ends as terminated', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move(TID, '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    p.trust.handle(cancelAt('87219', T8 + 3 * MIN), T8 + 3 * MIN);
    assert.deepEqual(row(db), { status: 'running', cancelled_at_tiploc: 'CLPHMJM', ended_at: null });
    assert.deepEqual(
      (db.prepare('SELECT cancelled FROM service_call ORDER BY seq').all() as Array<{ cancelled: number }>).map((r) => r.cancelled),
      [0, 0, 1],
    );
    const onMap = p.tick(T8 + 4 * MIN).rows;
    assert.equal(onMap.length, 1);
    assert.equal(onMap[0]!.positionText, 'Between London Waterloo and Clapham Junction');

    p.trust.handle(move(TID, '87219', 'ARRIVAL', T8 + 9 * MIN, T8 + 8 * MIN), T8 + 9 * MIN);
    assert.deepEqual(row(db), { status: 'terminated', cancelled_at_tiploc: 'CLPHMJM', ended_at: T8 + 9 * MIN });
    assert.equal(p.tick(T8 + 10 * MIN).deleted, 1);
    // a later report (the empty train moving on) does not move the end
    p.trust.handle(move(TID, '87219', 'DEPARTURE', T8 + 15 * MIN, T8 + 8 * MIN), T8 + 15 * MIN);
    assert.equal(row(db).ended_at, T8 + 9 * MIN);
  });

  it('from the stop it is standing at: ends at its arrival there', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move(TID, '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    p.trust.handle(move(TID, '87219', 'ARRIVAL', T8 + 9 * MIN, T8 + 8 * MIN), T8 + 9 * MIN);
    p.trust.handle(cancelAt('87219', T8 + 12 * MIN), T8 + 12 * MIN);
    assert.deepEqual(row(db), { status: 'terminated', cancelled_at_tiploc: 'CLPHMJM', ended_at: T8 + 9 * MIN });
  });

  it('a part cancellation before departure keeps the train due to run to that stop', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(cancelAt('87219', T8 - 20 * MIN), T8 - 20 * MIN);
    assert.deepEqual(row(db), { status: 'activated', cancelled_at_tiploc: 'CLPHMJM', ended_at: null });
  });

  it('a reinstatement clears a part cancellation, so the train runs to its destination again', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move(TID, '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    p.trust.handle(cancelAt('87219', T8 + 3 * MIN), T8 + 3 * MIN);
    p.trust.handle({ type: 'reinstatement', trainId: TID, stanox: '87219', at: T8 + 5 * MIN, msgTime: T8 + 5 * MIN }, T8 + 5 * MIN);
    assert.deepEqual(row(db), { status: 'running', cancelled_at_tiploc: null, ended_at: null });
    p.trust.handle(move(TID, '87219', 'ARRIVAL', T8 + 9 * MIN, T8 + 8 * MIN), T8 + 9 * MIN);
    assert.equal(row(db).status, 'running');
    assert.equal(p.tick(T8 + 10 * MIN).rows.length, 1);
    p.trust.handle(move(TID, '86101', 'ARRIVAL', T8 + 30 * MIN, T8 + 30 * MIN), T8 + 30 * MIN);
    assert.deepEqual(row(db), { status: 'terminated', cancelled_at_tiploc: null, ended_at: T8 + 30 * MIN });
  });

  it('a restart between the cancellation and the arrival keeps the cut short stop', () => {
    const { p, db } = world();
    p.trust.handle(activation(TID, 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move(TID, '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    p.trust.handle(cancelAt('87219', T8 + 3 * MIN), T8 + 3 * MIN);

    const after = new Pipeline(db);
    assert.equal(after.trust.restore(DAY), 1);
    const s = after.state.byTrain(TID)!;
    assert.equal(s.status, 'running');
    assert.equal(s.cancelledAtIndex, 1);
    assert.deepEqual(s.calls.map((c) => Boolean(c.cancelled)), [false, false, true]);
    assert.equal(after.tick(T8 + 4 * MIN).rows.length, 1);

    after.trust.handle(move(TID, '87219', 'ARRIVAL', T8 + 9 * MIN, T8 + 8 * MIN), T8 + 9 * MIN);
    assert.deepEqual(row(db), { status: 'terminated', cancelled_at_tiploc: 'CLPHMJM', ended_at: T8 + 9 * MIN });
    assert.equal(after.tick(T8 + 10 * MIN).deleted, 1);
    assert.equal(new Pipeline(db).trust.restore(DAY), 0, 'ended: not restored again');
  });
});

describe('repeated activation', () => {
  it('keeps a running train\'s reports, delay and position; counts the repeat', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8 + 2 * MIN, T8), T8 + 2 * MIN);
    assert.equal(p.tick(T8 + 3 * MIN).rows.length, 1);
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 + 3 * MIN);
    const s = p.state.byTrain('872D10MV16')!;
    assert.equal(s.status, 'running');
    assert.equal(s.calls[0]!.actDep, T8 + 2 * MIN);
    assert.equal(s.delayMin, 2);
    assert.equal(p.tick(T8 + 4 * MIN).rows.length, 1);
    assert.equal((db.prepare('SELECT dep_actual FROM service_call WHERE seq = 0').get() as { dep_actual: number }).dep_actual, T8 + 2 * MIN);
    assert.deepEqual({ ...(db.prepare('SELECT status, delay_min FROM service').get() as object) }, { status: 'running', delay_min: 2 });
    assert.equal((db.prepare('SELECT count(*) AS n FROM train_position').get() as { n: number }).n, 1);
    assert.equal(p.metrics.get('trust.activation_repeated'), 1);
  });

  it('a repeat under a new TRUST id moves the id mapping only', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8, T8), T8);
    p.trust.handle(activation('872D10MW16', 'A00001', '87701', T8), T8 + MIN);
    assert.equal(p.state.byTrain('872D10MV16'), undefined);
    const s = p.state.byTrain('872D10MW16')!;
    assert.equal(s.calls[0]!.actDep, T8);
    assert.equal((db.prepare('SELECT trust_train_id FROM service').get() as { trust_train_id: string }).trust_train_id, '872D10MW16');
  });
});

describe('TD matcher (M1-AC8)', () => {
  it('matches a unique headcode and places the train live at the SMART location', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    assert.equal(p.metrics.get('td.matched'), 1);
    const rows = p.tick(T8 + 2 * MIN).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.method, 'td_berth');
    assert.equal(rows[0]!.lat, 51.5031);
  });

  it('rejects the same headcode in another part of the country', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle(activation('132D10MV16', 'B00001', '13702', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    assert.equal(p.state.byId.get(`A00001:${DAY}`)!.td?.area, 'WK');
    assert.equal(p.state.byId.get(`B00001:${DAY}`)!.td, undefined);
  });

  it('is ambiguous when two same-headcode trains are due in the area within 10 min of each other', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle(activation('872D10MW16', 'C00001', '87701', T8 + 5 * MIN), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    assert.equal(p.metrics.get('td.ambiguous'), 1);
    assert.equal(p.metrics.get('td.matched'), 0);
    for (const s of p.state.byId.values()) assert.equal(s.td, undefined);
  });

  it('picks the nearest in time when the other same-headcode train is an hour away', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle(activation('872D10MX16', 'D00001', '87701', T8 + 60 * MIN), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    assert.ok(p.state.byId.get(`A00001:${DAY}`)!.td);
    assert.equal(p.state.byId.get(`D00001:${DAY}`)!.td, undefined);
  });

  it('follows a matched train berth to berth without re-matching', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    // a same-headcode train appears that would make re-matching ambiguous
    p.trust.handle(activation('872D10MW16', 'C00001', '87701', T8 + 5 * MIN), T8);
    p.td.handle(ca('WK', '0463', '0510', '2D10', T8 + 4 * MIN));
    p.td.handle(ca('WK', '0510', '0512', '2D10', T8 + 8 * MIN));
    assert.equal(p.metrics.get('td.followed'), 2);
    assert.equal(p.metrics.get('td.ambiguous'), 0);
    const a = p.state.byId.get(`A00001:${DAY}`)!;
    assert.equal(a.td?.berth, '0512');
    assert.equal(a.td?.callIndex, 1); // Clapham Junction
    assert.equal(a.td?.atStation, true);
  });

  it('ignores non-headcode descriptions; CB clears the berth; unmapped berths give no position', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '****', T8));
    assert.equal(p.metrics.get('td.non_headcode'), 1);
    p.td.handle(ca('WK', '0700', '0702', '2D10', T8 + MIN));
    assert.equal(p.metrics.get('td.unmapped'), 1);
    p.td.handle({ type: 'CB', area: 'WK', from: '0702', descr: '2D10', time: T8 + 2 * MIN });
    p.td.handle(ca('WK', '0702', '0704', '2D10', T8 + 3 * MIN));
    assert.equal(p.metrics.get('td.followed'), 0);
  });

  it('confirms matches against the next TRUST report at the SMART location', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN));
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    assert.equal(p.metrics.get('td.check_confirmed'), 1);
    assert.equal(p.metrics.get('td.check_false'), 0);
  });
});

describe('positions and batched writes (M1-AC12, M1-AC15)', () => {
  it('interpolates after a departure, holds at a station, writes only changes, deletes ended trains', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    assert.equal(p.tick(T8).rows.length, 0); // activated, not departed: not on the map
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8, T8), T8);
    const r1 = p.tick(T8 + 4 * MIN);
    assert.equal(r1.upserted, 1);
    assert.equal(r1.rows[0]!.method, 'trust_interp');
    assert.equal(r1.rows[0]!.positionText, 'Between London Waterloo and Clapham Junction');
    assert.ok(r1.rows[0]!.fromTiploc && r1.rows[0]!.toTiploc && r1.rows[0]!.fromTiploc !== r1.rows[0]!.toTiploc);
    assert.ok(r1.rows[0]!.runMs! >= MIN / 2, `runMs ${r1.rows[0]!.runMs}`);
    assert.equal(p.tick(T8 + 4 * MIN).upserted, 0); // nothing changed
    p.trust.handle(move('872D10MV16', '87219', 'ARRIVAL', T8 + 8 * MIN, T8 + 8 * MIN), T8 + 8 * MIN);
    const atClapham = p.tick(T8 + 9 * MIN).rows[0]!;
    assert.equal(atClapham.positionText, 'At Clapham Junction');
    assert.equal(atClapham.runMs, undefined);
    p.trust.handle(move('872D10MV16', '86101', 'ARRIVAL', T8 + 30 * MIN, T8 + 30 * MIN, true), T8 + 30 * MIN);
    assert.equal(p.tick(T8 + 31 * MIN).deleted, 1);
    assert.equal((db.prepare('SELECT count(*) AS n FROM train_position').get() as { n: number }).n, 0);
  });

  it('heartbeat row and write intervals (5 s batches, 60 s heartbeat)', () => {
    const { p, db } = world();
    p.writer.heartbeat(T8, 'mock', { trains: 0 });
    const hb = db.prepare('SELECT last_seen, mode FROM worker_heartbeat').get() as Record<string, unknown>;
    assert.deepEqual({ ...hb }, { last_seen: T8, mode: 'mock' });
    assert.ok(POSITION_INTERVAL_MS >= 5000);
    p.writer.heartbeat(T8 + MIN, 'live', { trains: 0 }, T8 - 5 * MIN);
    const stats = JSON.parse((db.prepare('SELECT stats FROM worker_heartbeat').get() as { stats: string }).stats) as Record<string, number>;
    assert.deepEqual(stats, { trains: 0, last_feed_at: T8 - 5 * MIN }); // the web pauses on feed silence too
    assert.ok(HEARTBEAT_INTERVAL_MS <= 60_000);
  });
});

describe('restart (state restored from SQLite)', () => {
  it('a running train keeps its identity, reports and next TRUST movement after a restart', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8 + MIN, T8), T8 + MIN);
    p.trust.handle(activation('892D10MV16', 'C00001', '87701', T8 + 5 * MIN), T8);
    p.trust.handle({ type: 'cancellation', trainId: '892D10MV16', stanox: '87701', at: T8, reasonCode: 'XX', msgTime: T8 } as TrustEvent, T8);

    const after = new Pipeline(db); // a fresh process over the same database
    assert.equal(after.trust.restore(DAY), 1);
    const s = after.state.byTrain('872D10MV16')!;
    assert.equal(s.serviceId, `A00001:${DAY}`);
    assert.equal(s.status, 'running');
    assert.equal(s.reportedIndex, 0);
    assert.equal(s.calls[0]!.actDep, T8 + MIN);
    assert.equal(after.state.byTrain('892D10MV16'), undefined); // cancelled: not restored

    after.trust.handle(move('872D10MV16', '87219', 'ARRIVAL', T8 + 9 * MIN, T8 + 8 * MIN), T8 + 9 * MIN);
    assert.equal(after.state.byTrain('872D10MV16')!.reportedIndex, 1);
    assert.equal(after.metrics.get('trust.movement_unmatched') ?? 0, 0);
  });

  it('ignores services from before yesterday', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    assert.equal(new Pipeline(db).trust.restore('2026-11-20'), 0);
  });
});

describe('stale services (activated, never reported)', () => {
  const D = 24 * 60 * MIN;

  it('purges a never-reported service once its schedule is long over, not before', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.housekeeping(T8 + 60 * MIN); // 30 min after its scheduled arrival
    assert.equal(p.state.byId.size, 1);
    p.housekeeping(T8 + 3 * D);
    assert.equal(p.state.byId.size, 0);
    assert.equal(p.state.byTrain('872D10MV16'), undefined);
  });

  it('drops services from memory when prune deletes their rows, so the writer never sees them', () => {
    const { p } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8, T8), T8);
    const now = T8 + 2 * D;
    p.state.byTrain('872D10MV16')!.lastReportAt = now; // e.g. a stray TD step kept it "fresh"
    p.housekeeping(now);
    assert.equal(p.state.byId.size, 0);
    assert.doesNotThrow(() => p.tick(now));
  });

  it("a lone TD candidate is not matched when its expected time is a day away", () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    const now = T8 + D; // 08:00 next day, today's 2D10 not activated yet
    p.td.handle(ca('WK', '0461', '0463', '2D10', now));
    assert.equal(p.metrics.get('td.matched') ?? 0, 0);
    assert.equal(p.metrics.get('td.positioned') ?? 0, 0);
    assert.equal(p.tick(now).rows.length, 0);
    assert.equal((db.prepare('SELECT count(*) AS n FROM train_position').get() as { n: number }).n, 0);
  });

  it('the position writer skips a row it cannot write instead of throwing', () => {
    const { p, db } = world();
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8 - 30 * MIN);
    p.trust.handle(move('872D10MV16', '87701', 'DEPARTURE', T8, T8), T8);
    db.prepare('DELETE FROM service WHERE service_id = ?').run(`A00001:${DAY}`);
    let r: ReturnType<typeof p.tick> | undefined;
    assert.doesNotThrow(() => (r = p.tick(T8 + 4 * MIN)));
    assert.equal(r!.upserted, 0);
    assert.equal(r!.failed, 1);
    assert.equal(p.metrics.get('db.position_write_failed'), 1);
  });
});

describe('TD match rate per area (M1-AC8 pilot area)', () => {
  // world(): WK is SWR territory (A/C/D are SWR services), NE has the B00001 service
  function steps(p: Pipeline) {
    p.trust.handle(activation('872D10MV16', 'A00001', '87701', T8), T8);
    p.trust.handle(activation('132D10MV16', 'B00001', '13702', T8), T8);
    p.td.handle(ca('WK', '0461', '0463', '2D10', T8 + MIN)); // matched (A)
    p.td.handle(ca('WK', '0463', '0510', '2D10', T8 + 4 * MIN)); // followed
    p.td.handle(ca('WK', '0600', '0602', '1Z99', T8 + 5 * MIN)); // unmatched
    p.td.handle(ca('NE', '1001', '1003', '5Q01', T8 + MIN)); // unmatched
    p.td.handle(ca('NE', '0001', '0003', '****', T8 + MIN)); // not a headcode: not counted
  }

  it('counts headcode steps, matched, followed, ambiguous and unmatched per TD area', () => {
    const { db } = world();
    const p = new Pipeline(db, { pilotTdAreas: ['WK'] });
    steps(p);
    assert.deepEqual(p.td.areas.get('WK'), { headcode_steps: 3, matched: 1, followed: 1, ambiguous: 0, unmatched: 1, swr: 2 });
    assert.deepEqual(p.td.areas.get('NE'), { headcode_steps: 1, matched: 0, followed: 0, ambiguous: 0, unmatched: 1, swr: 0 });
    assert.equal(p.areaStats().WK!.match_pct, 66.7);
    // national counters are unchanged by the breakdown
    assert.equal(p.metrics.get('td.headcode_steps'), 4);
  });

  it('heartbeat stats carry the national rate plus the configured pilot areas only', () => {
    const { db } = world();
    const p = new Pipeline(db, { pilotTdAreas: ['WK'] });
    steps(p);
    const s = p.stats([]);
    assert.equal(s.td_match_pct, 50); // 2 of 4 nationally
    assert.equal(s.td_match_pct_pilot, 66.7); // 2 of 3 in WK
    assert.equal(s.td_headcode_steps_pilot, 3);
    assert.equal(s.td_pilot_areas, 1);
    assert.equal(s['td_area.WK.steps'], 3);
    assert.equal(s['td_area.WK.match_pct'], 66.7);
    assert.equal(Object.keys(s).some((k) => k.startsWith('td_area.NE')), false);
  });

  it('sums several pilot areas and ignores a configured area with no steps yet', () => {
    const { db } = world();
    const p = new Pipeline(db, { pilotTdAreas: ['WK', 'NE', 'XX'] });
    steps(p);
    const s = p.stats([]);
    assert.equal(s.td_headcode_steps_pilot, 4);
    assert.equal(s.td_match_pct_pilot, 50);
    assert.equal(s.td_pilot_areas, 3);
  });

  it('without configuration, the pilot is the areas where SWR trains are most of the matches', () => {
    const { p } = world();
    assert.deepEqual(p.pilotAreas(), []);
    assert.equal(p.stats([]).td_match_pct_pilot, 0);
    // fake enough history: WK mostly SWR, NE matched but not SWR, LB too few matches
    p.td.areas.set('WK', { headcode_steps: 400, matched: 100, followed: 200, ambiguous: 0, unmatched: 100, swr: 280 });
    p.td.areas.set('NE', { headcode_steps: 400, matched: 100, followed: 200, ambiguous: 0, unmatched: 100, swr: 0 });
    p.td.areas.set('LB', { headcode_steps: 50, matched: 20, followed: 20, ambiguous: 0, unmatched: 10, swr: 40 });
    assert.deepEqual(p.pilotAreas(), ['WK']);
    assert.equal(p.stats([]).td_match_pct_pilot, 75);
  });
});
