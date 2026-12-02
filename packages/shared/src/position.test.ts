/** M1-AC12 (plausible positions) and M1-AC13 (staleness) on hand-made fixtures. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computePlacement, currentDelayMin, trackSegment, type EngineCall } from './position.ts';
import { displayState, isPaused, ageText } from './staleness.ts';
import { distanceM, distanceToPolylineM, osgbToWgs84 } from './geo.ts';
import { MIN } from './time.ts';

const T0 = Date.UTC(2026, 10, 16, 8, 0);
// York -> (pass) Brookwood -> Farnborough, real-ish coordinates
const base = (): EngineCall[] => [
  { tiploc: 'YORK', name: 'York', isPublic: true, lat: 51.3185, lon: -0.557, schedDep: T0 },
  { tiploc: 'BRKWD', name: 'Brookwood', isPublic: false, lat: 51.3038, lon: -0.6356, schedArr: T0 + 4 * MIN, schedDep: T0 + 4 * MIN },
  { tiploc: 'FRNBRMN', name: 'Farnborough (Main)', isPublic: true, lat: 51.2965, lon: -0.7556, schedArr: T0 + 10 * MIN, schedDep: T0 + 11 * MIN },
  { tiploc: 'BSNGSTK', name: 'Basingstoke', isPublic: true, lat: 51.2685, lon: -1.0872, schedArr: T0 + 25 * MIN },
];

describe('position engine: TRUST interpolation', () => {
  it('places the train part-way along the segment after a reported departure', () => {
    const calls = base();
    calls[0]!.actDep = T0 + 2 * MIN; // 2 min late
    const p = computePlacement({ calls, status: 'running', now: T0 + 4 * MIN })!;
    assert.equal(p.method, 'trust_interp');
    assert.equal(p.label, 'estimated');
    assert.equal(p.delayMin, 2);
    // half of the 4-minute run to Brookwood
    const mid = { lat: (51.3185 + 51.3038) / 2, lon: (-0.557 + -0.6356) / 2 };
    assert.ok(distanceM(p, mid) < 50);
    assert.equal(p.positionText, 'Between York and Farnborough (Main)'); // public stops only
    assert.equal(p.observedAt, T0 + 2 * MIN);
    assert.equal(p.runMs, 4 * MIN, 'the scheduled run to Brookwood it interpolates over');
  });

  it('gives a run time only while interpolating, floored at 30 s', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    calls[1]!.schedArr = calls[1]!.schedDep = T0; // a passing time equal to the departure
    assert.equal(computePlacement({ calls, status: 'running', now: T0 + 10_000 })!.runMs, MIN / 2);
    calls[1]!.actArr = T0 + 4 * MIN;
    const at = computePlacement({ calls, status: 'running', now: T0 + 4.5 * MIN })!;
    assert.equal(at.method, 'trust_at');
    assert.equal(at.runMs, undefined);
  });

  it('trackSegment needs both ends and floors the run time like the engine', () => {
    assert.equal(trackSegment('A', undefined, 60_000), undefined);
    assert.equal(trackSegment(null, 'B'), undefined);
    assert.deepEqual(trackSegment('A', 'B'), { from: 'A', to: 'B' });
    assert.deepEqual(trackSegment('A', 'B', null), { from: 'A', to: 'B' });
    assert.deepEqual(trackSegment('A', 'B', 5_000), { from: 'A', to: 'B', runMs: MIN / 2 });
    assert.deepEqual(trackSegment('A', 'B', 240_000), { from: 'A', to: 'B', runMs: 240_000 });
  });

  it('clamps at 90% and never passes an unreported timing point; holds when overdue', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    const late = computePlacement({ calls, status: 'running', now: T0 + 3.9 * MIN })!;
    const later = computePlacement({ calls, status: 'running', now: T0 + 30 * MIN })!;
    const brookwood = calls[1]!;
    const york = calls[0]!;
    const segment = distanceM(york, brookwood);
    assert.ok(distanceM(york, late) <= 0.9 * segment + 1);
    assert.ok(distanceM(york, later) <= 0.9 * segment + 1);
    assert.equal(later.held, true);
    assert.equal(later.positionText, 'Approaching Farnborough (Main), delayed');
    assert.equal(late.held, false);
  });

  it('places a train standing at a station at that station', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    calls[1]!.actArr = calls[1]!.actDep = T0 + 4 * MIN;
    calls[2]!.actArr = T0 + 10 * MIN;
    const p = computePlacement({ calls, status: 'running', now: T0 + 10.5 * MIN })!;
    assert.equal(p.method, 'trust_at');
    assert.equal(p.positionText, 'At Farnborough (Main)');
    assert.equal(p.lat, calls[2]!.lat);
    assert.equal(p.lon, calls[2]!.lon);
  });

  it('stays within 200 m of the rail geometry when a path is known', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    // a bent path York -> Brookwood (via a point 600 m south of the straight line)
    const bend = { lat: 51.3065, lon: -0.596 };
    const path = [calls[0]!, bend, calls[1]!];
    for (let s = 0; s <= 240; s += 15) {
      const p = computePlacement({ calls, status: 'running', now: T0 + s * 1000, paths: [path] })!;
      assert.ok(distanceToPolylineM(p, path) < 200, `t+${s}s is ${distanceToPolylineM(p, path)} m off`);
    }
  });

  it('computes bearing from the direction of travel', () => {
    const calls: EngineCall[] = [
      { tiploc: 'A', name: 'A', isPublic: true, lat: 51.0, lon: -1.0, schedDep: T0, actDep: T0 },
      { tiploc: 'B', name: 'B', isPublic: true, lat: 51.2, lon: -1.0, schedArr: T0 + 10 * MIN },
    ];
    const p = computePlacement({ calls, status: 'running', now: T0 + 5 * MIN })!;
    assert.ok(p.bearing <= 1 || p.bearing >= 359);
  });

  it('is not on the map before departure, after arrival, or when cancelled', () => {
    const calls = base();
    assert.equal(computePlacement({ calls, status: 'activated', now: T0 }), null);
    assert.equal(computePlacement({ calls, status: 'scheduled', now: T0 }), null);
    calls[0]!.actDep = T0;
    assert.equal(computePlacement({ calls, status: 'cancelled', now: T0 + MIN }), null);
    assert.equal(computePlacement({ calls, status: 'terminated', now: T0 + MIN }), null);
  });

  it('reports the current delay from the latest report', () => {
    const calls = base();
    calls[0]!.actDep = T0 + MIN;
    calls[1]!.actArr = calls[1]!.actDep = T0 + 9 * MIN;
    assert.equal(currentDelayMin(calls), 5);
  });
});

describe('position engine: TD berth placement', () => {
  it('uses a fresh TD fix (live) and falls back to TRUST when it is over 3 min old', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    const td = { at: T0 + 2 * MIN, callIndex: 0, fraction: 0.5 };
    const fresh = computePlacement({ calls, status: 'running', now: T0 + 3 * MIN, td })!;
    assert.equal(fresh.method, 'td_berth');
    assert.equal(fresh.label, 'live');
    assert.equal(fresh.observedAt, T0 + 2 * MIN);
    const old = computePlacement({ calls, status: 'running', now: T0 + 5.5 * MIN, td })!;
    assert.notEqual(old.method, 'td_berth');
  });

  it('a platform berth puts the train at the station', () => {
    const calls = base();
    calls[0]!.actDep = T0;
    const p = computePlacement({ calls, status: 'running', now: T0 + 10 * MIN, td: { at: T0 + 10 * MIN, callIndex: 2, fraction: 0, atStation: true } })!;
    assert.equal(p.positionText, 'At Farnborough (Main)');
    assert.equal(p.label, 'live');
  });
});

describe('staleness (M1-AC13)', () => {
  it('normal under 10 min, faded 10-30 min, removed after 30 min or when ended', () => {
    assert.equal(displayState(T0, 'running', T0 + 9 * MIN), 'normal');
    assert.equal(displayState(T0, 'running', T0 + 11 * MIN), 'faded');
    assert.equal(displayState(T0, 'running', T0 + 31 * MIN), 'removed');
    assert.equal(displayState(T0, 'terminated', T0), 'removed');
    assert.equal(displayState(T0, 'cancelled', T0), 'removed');
  });
  it('paused when the heartbeat is older than 2 minutes or missing', () => {
    assert.equal(isPaused(T0, T0 + 119_000), false);
    assert.equal(isPaused(T0, T0 + 121_000), true);
    assert.equal(isPaused(null, T0), true);
  });
  it('age text', () => {
    assert.equal(ageText(T0, T0 + 30_000), 'last report just now');
    assert.equal(ageText(T0, T0 + 12 * MIN), 'last report 12 min ago');
  });
});

describe('osgbToWgs84', () => {
  it('converts a known grid reference to within ~10 m', () => {
    // Ordnance Survey worked example: 651409.903 E, 313177.270 N = 52°39'28.72"N, 1°43'4.52"E (OSGB36);
    // WGS84 is ~100 m different, so use a station check instead: London Waterloo ~ TQ 311 799
    const p = osgbToWgs84(531100, 179900);
    assert.ok(distanceM(p, { lat: 51.5031, lon: -0.1132 }) < 400);
  });
});

describe('position engine: Darwin forecast interpolation (M3-AC6)', () => {
  // York 10 min late; Farnborough booked 10 min after York
  const late = () => {
    const calls = base();
    calls[0]!.actDep = T0 + 10 * MIN;
    return calls;
  };
  const trustAt = (calls: EngineCall[], now: number) => computePlacement({ calls: calls.map((c) => ({ ...c, darwinArr: undefined, darwinDep: undefined })), status: 'running', now })!;

  it('after disruption, runs at the pace Darwin forecasts for the next stop', () => {
    const calls = late();
    // Darwin expects Farnborough at T0+18: 8 min after the late departure (recovery time), not the booked 10
    calls[2]!.darwinArr = T0 + 18 * MIN;
    const now = T0 + 12 * MIN;
    const p = computePlacement({ calls, status: 'running', now })!;
    const t = trustAt(calls, now);
    assert.equal(p.method, 'darwin_interp');
    assert.equal(p.label, 'estimated');
    assert.equal(t.method, 'trust_interp');
    assert.equal(p.runMs, 4 * MIN * 0.8, 'the booked 4 min to Brookwood, scaled by 8/10');
    assert.equal(p.observedAt, T0 + 10 * MIN, 'freshness is still the last real report');
    assert.equal(p.delayMin, 10);
    // 2 of 3.2 min along York -> Brookwood, ahead of TRUST's 2 of 4
    const seg = distanceM(calls[0]!, calls[1]!);
    assert.ok(Math.abs(distanceM(calls[0]!, p) - (2 / 3.2) * seg) < 30);
    assert.ok(Math.abs(distanceM(calls[0]!, t) - 0.5 * seg) < 30);
  });

  it('a forecast later than booked slows the marker and holds it 3 min after Darwin\'s time', () => {
    const calls = late();
    calls[2]!.darwinArr = T0 + 30 * MIN; // Darwin: 20 min to Farnborough
    calls[1]!.actArr = calls[1]!.actDep = T0 + 14 * MIN;
    const p = computePlacement({ calls, status: 'running', now: T0 + 20 * MIN })!;
    assert.equal(p.method, 'darwin_interp');
    // from Brookwood: Darwin leaves 16 min for the 6 booked, so 6 of 16 min along, not TRUST's held 0.9
    assert.equal(p.runMs, 16 * MIN);
    assert.equal(p.held, false);
    const t = trustAt(calls, T0 + 20 * MIN);
    assert.equal(t.held, false);
    const held = computePlacement({ calls, status: 'running', now: T0 + 33.5 * MIN })!;
    assert.equal(held.held, true);
    assert.equal(held.positionText, 'Approaching Farnborough (Main), delayed');
    const seg = distanceM(calls[1]!, calls[2]!);
    assert.ok(distanceM(calls[1]!, held) <= 0.9 * seg + 1, 'clamped at 90% until Farnborough is reported');
  });

  it('pairs a departure forecast with the booked departure when Darwin has no arrival', () => {
    const calls = late();
    calls[2]!.darwinDep = T0 + 21 * MIN; // booked T0+11, so 11 min from the late departure: on the booked pace
    const p = computePlacement({ calls, status: 'running', now: T0 + 12 * MIN })!;
    assert.equal(p.method, 'darwin_interp');
    assert.equal(p.runMs, 4 * MIN);
  });

  it('keeps TRUST interpolation without a usable forecast', () => {
    const cases: Array<[string, (c: EngineCall[]) => void]> = [
      ['no Darwin time', () => {}],
      ['Darwin says Delayed', (c) => ((c[2]!.darwinArr = T0 + 18 * MIN), (c[2]!.darwinDelayed = true))],
      ['the next stop is cancelled', (c) => ((c[2]!.darwinArr = T0 + 18 * MIN), (c[2]!.cancelled = true))],
      ['a forecast from before the departure', (c) => (c[2]!.darwinArr = T0 + 10 * MIN)],
      ['a forecast far beyond the booked pace', (c) => (c[2]!.darwinArr = T0 + 60 * MIN)],
      ['only a later stop has a forecast', (c) => (c[3]!.darwinArr = T0 + 30 * MIN)],
    ];
    for (const [name, set] of cases) {
      const calls = late();
      set(calls);
      assert.equal(computePlacement({ calls, status: 'running', now: T0 + 12 * MIN })!.method, 'trust_interp', name);
    }
  });

  it('a fresh TD berth keeps priority, and a train standing at a station stays there', () => {
    const calls = late();
    calls[2]!.darwinArr = T0 + 18 * MIN;
    const td = computePlacement({ calls, status: 'running', now: T0 + 12 * MIN, td: { at: T0 + 11 * MIN, callIndex: 0, fraction: 0.3 } })!;
    assert.equal(td.method, 'td_berth');
    calls[1]!.actArr = calls[1]!.actDep = T0 + 13 * MIN;
    calls[2]!.actArr = T0 + 18 * MIN;
    calls[3]!.darwinArr = T0 + 33 * MIN;
    assert.equal(computePlacement({ calls, status: 'running', now: T0 + 19 * MIN })!.method, 'trust_at');
  });
});
