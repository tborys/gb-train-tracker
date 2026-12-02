/** M1-AC7 (STP precedence, run date) and M1-AC11 (passenger filter) on fixtures. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../db.ts';
import { ScheduleStore } from './store.ts';
import { callTimes, cifMinutes, passengerFilter, pickVariant, runDateFromOriginDep, runsOn } from './rules.ts';
import { parseVstp } from './vstp.ts';
import type { ScheduleRecord } from './types.ts';

const fx = (f: string) => readFileSync(new URL(`../../fixtures/${f}`, import.meta.url), 'utf8');

function loaded() {
  const db = openDb(':memory:');
  const store = new ScheduleStore(db);
  const counts = store.loadLines(fx('schedule.jsonl').split('\n'));
  return { db, store, counts };
}

describe('SCHEDULE loader', () => {
  it('loads schedules, applies deletes, counts malformed lines', () => {
    const { counts, store, db } = loaded();
    assert.equal(counts.schedules, 10);
    assert.equal(counts.deletes, 1);
    assert.equal(counts.tiplocs, 1);
    assert.equal(counts.malformed, 1);
    assert.equal(store.variants('D60001').length, 0);
    assert.equal(store.variants('C10001').length, 3);
    assert.equal((db.prepare("SELECT stanox FROM corpus WHERE tiploc = 'WATRLMN'").get() as { stanox: string }).stanox, '87701');
  });
});

describe('STP precedence and run dates (M1-AC7)', () => {
  const { store } = loaded();
  it('permanent on a normal weekday', () => {
    const r = store.resolve('C10001', '2026-11-18')!; // Wednesday
    assert.equal(r.rec.stp, 'P');
    assert.equal(r.cancelled, false);
    assert.equal(r.rec.locations[0]!.dep, '0800');
  });
  it('overlay wins on its date', () => {
    const r = store.resolve('C10001', '2026-11-16')!; // Monday
    assert.equal(r.rec.stp, 'O');
    assert.equal(r.rec.locations[0]!.dep, '0805');
  });
  it('cancellation wins on its date', () => {
    const r = store.resolve('C10001', '2026-11-17')!;
    assert.equal(r.rec.stp, 'C');
    assert.equal(r.cancelled, true);
  });
  it('no variant at weekends or outside the validity window', () => {
    assert.equal(store.resolve('C10001', '2026-11-21'), null); // Saturday
    assert.equal(store.resolve('C10001', '2027-01-04'), null);
  });
  it('run date comes from the origin departure, not the schedule start date', () => {
    // activation fixture: schedule_start_date 2026-05-17, origin dep 2026-11-16 08:00
    assert.equal(runDateFromOriginDep(Date.UTC(2026, 10, 16, 8, 0)), '2026-11-16');
    // 23:30 UTC on 30 June is 00:30 BST on 1 July
    assert.equal(runDateFromOriginDep(Date.UTC(2026, 5, 30, 23, 30)), '2026-07-01');
  });
  it('days-runs and validity', () => {
    const rec = { startDate: '2026-11-01', endDate: '2026-11-30', daysRuns: '0000011' };
    assert.ok(runsOn(rec, '2026-11-21'));
    assert.ok(!runsOn(rec, '2026-11-20'));
  });
  it('pickVariant handles N and P together', () => {
    const v = [
      { stp: 'P' as const, startDate: '2026-11-01', endDate: '2026-11-30', daysRuns: '1111111' },
      { stp: 'N' as const, startDate: '2026-11-16', endDate: '2026-11-16', daysRuns: '1111111' },
    ];
    assert.equal(pickVariant(v, '2026-11-16')?.rec.stp, 'N');
    assert.equal(pickVariant(v, '2026-11-15')?.rec.stp, 'P');
  });
});

describe('call times', () => {
  const { store } = loaded();
  it('converts working times, half minutes and passing points', () => {
    const t = callTimes(store.resolve('C10001', '2026-11-18')!.rec, '2026-11-18');
    assert.equal(t[0]!.dep, Date.UTC(2026, 10, 18, 8, 0));
    assert.equal(t[2]!.isPass, true);
    assert.equal(t[2]!.dep, Date.UTC(2026, 10, 18, 8, 11, 30));
    assert.equal(t[3]!.arr, Date.UTC(2026, 10, 18, 8, 30));
    assert.equal(t[1]!.isPublic, true);
    assert.equal(cifMinutes('0811H'), 491.5);
  });
  it('rolls over midnight', () => {
    const t = callTimes(store.resolve('C10009', '2026-11-18')!.rec, '2026-11-18');
    assert.equal(t[1]!.dep, Date.UTC(2026, 10, 19, 0, 1));
    assert.equal(t[2]!.arr, Date.UTC(2026, 10, 19, 0, 20));
  });
});

describe('passenger filter (M1-AC11)', () => {
  const { store } = loaded();
  const verdict = (uid: string) => {
    const rec = store.variants(uid)[0] as ScheduleRecord;
    const r = passengerFilter(rec);
    return r.ok ? 'ok' : r.reason;
  };
  it('keeps passenger trains', () => assert.equal(verdict('C10001'), 'ok'));
  it('drops empty coaching stock', () => assert.equal(verdict('F20001'), 'ecs'));
  it('drops freight', () => assert.equal(verdict('F20002'), 'freight'));
  it('drops buses', () => assert.equal(verdict('B30001'), 'bus'));
  it('drops ships', () => assert.equal(verdict('S40001'), 'ship'));
  it('drops light locomotives', () => assert.equal(verdict('L50001'), 'light_loco'));
  it('drops class 5 and class 0 headcodes even with a passenger category', () => {
    assert.deepEqual(passengerFilter({ category: 'OO', trainStatus: 'P', headcode: '5Z10' }), { ok: false, reason: 'ecs' });
    assert.deepEqual(passengerFilter({ category: 'OO', trainStatus: 'P', headcode: '0Z10' }), { ok: false, reason: 'light_loco' });
    assert.deepEqual(passengerFilter({ category: 'XX', trainStatus: '1', headcode: '1S50' }), { ok: true });
  });
});

describe('VSTP merge', () => {
  it('parses a VSTP create and makes the activation resolvable', () => {
    const r = parseVstp(fx('vstp-create.json'));
    assert.equal(r?.kind, 'create');
    if (r?.kind !== 'create') return;
    assert.equal(r.rec.uid, 'Y12345');
    assert.equal(r.rec.locations[1]!.pass, '0921H');
    const { store } = loaded();
    store.upsert(r.rec, 'vstp');
    assert.equal(store.resolve('Y12345', '2026-11-16')?.rec.headcode, '2Q99');
    assert.equal(parseVstp('{"bad":1}'), null);
  });
});
