import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { darwinFields, latestRid, matchDarwinCalls, type DarwinCall } from './darwin.ts';
import { londonToUtc } from './time.ts';

const DAY = '2026-11-18';
const at = (min: number) => londonToUtc(DAY, min);
const dc = (tpl: string, wt: string, x: Partial<DarwinCall> = {}): DarwinCall => ({
  tpl, wt, arrEt: null, arrAt: null, depEt: null, depAt: null, delayed: false, plat: null, platHidden: false, cancelled: false, ...x,
});

describe('Darwin call matching (M3-T3)', () => {
  it('pairs by TIPLOC and working time, half minutes included, departure first and arrival at the destination', () => {
    const ours = [
      { tiploc: 'WATRLMN', depSched: at(18 * 60 + 10) },
      { tiploc: 'CLPHMJC', arrSched: at(18 * 60 + 16), depSched: at(18 * 60 + 17.5) },
      { tiploc: 'YORK', arrSched: at(18 * 60 + 40) },
    ];
    const d = [dc('YORK', '18:40'), dc('CLPHMJC', '18:17:30'), dc('WATRLMN', '18:10')];
    assert.deepEqual(matchDarwinCalls(ours, d).map((x) => x?.wt), ['18:10', '18:17:30', '18:40']);
  });

  it('a train calling twice at a station keeps both calls apart', () => {
    const ours = [
      { tiploc: 'GLGQHL', depSched: at(9 * 60) },
      { tiploc: 'LOOP', depSched: at(9 * 60 + 20) },
      { tiploc: 'GLGQHL', arrSched: at(9 * 60 + 45) },
    ];
    const d = [dc('GLGQHL', '09:45'), dc('GLGQHL', '09:00')];
    assert.deepEqual(matchDarwinCalls(ours, d).map((x) => x?.wt), ['09:00', undefined, '09:45']);
  });

  it('works across midnight and refuses a call more than 30 min away', () => {
    const ours = [{ tiploc: 'A', depSched: at(23 * 60 + 58) }, { tiploc: 'B', arrSched: at(24 * 60 + 12) }, { tiploc: 'C', arrSched: at(24 * 60 + 40) }];
    const d = [dc('A', '23:58'), dc('B', '00:12'), dc('C', '01:30')];
    assert.deepEqual(matchDarwinCalls(ours, d).map((x) => x?.tpl), ['A', 'B', undefined]);
  });

  it('a hidden platform is not given out; the rest passes through', () => {
    assert.equal(darwinFields(undefined), null);
    assert.deepEqual(darwinFields(dc('A', '10:00', { plat: '3', platHidden: true, depEt: 5, delayed: true })), {
      arrExpected: null, depExpected: 5, arrActual: null, depActual: null, delayed: true, platformLive: null, platformHidden: true, cancelled: false,
    });
    assert.equal(darwinFields(dc('A', '10:00', { plat: '3' }))!.platformLive, '3');
  });

  it('the newest RID wins when a service has two', () => {
    const m = latestRid([
      { service_id: 'S', rid: 'r1', updated_at: 5 },
      { service_id: 'S', rid: 'r2', updated_at: 9 },
      { service_id: 'T', rid: 'r3', updated_at: 1 },
    ]);
    assert.deepEqual([...m], [['S', 'r2'], ['T', 'r3']]);
  });
});
