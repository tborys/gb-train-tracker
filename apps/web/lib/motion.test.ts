import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computePlacement, distanceM, distanceToPolylineM, MIN, type EngineCall, type LatLon, type TrainView } from '@gbtt/shared';
import { GLIDE_MS, motionPace, planMotion, poseAt, approachTrack, redrawIntervalMs, sameReport, trackAt, type PathLookup } from './motion.ts';
import { decodePolyline, encodePolyline, pathShardFile, prepareTrack, projectOnTrack, pointOnTrack, shardPaths } from './track.ts';

const T = Date.UTC(2026, 10, 17, 18, 0);

// A curved line from A (Clapham-ish) bowing north to B, then straight on to C.
const A: LatLon = { lat: 51.464, lon: -0.17 };
const B: LatLon = { lat: 51.464, lon: -0.13 };
const C: LatLon = { lat: 51.464, lon: -0.1 };
const arc = (from: LatLon, to: LatLon, bow: number): LatLon[] =>
  Array.from({ length: 21 }, (_, i) => {
    const f = i / 20;
    return { lat: from.lat + (to.lat - from.lat) * f + bow * Math.sin(Math.PI * f), lon: from.lon + (to.lon - from.lon) * f };
  });
const AB = arc(A, B, 0.01);
const BC = arc(B, C, 0);
const known: Record<string, LatLon[]> = { 'A|B': AB, 'B|C': BC };
const paths: PathLookup = (f, t) => known[`${f}|${t}`];
const noPaths: PathLookup = () => undefined;

function train(over: Partial<TrainView>): TrainView {
  return {
    serviceId: 'S1', headcode: '1A23', operator: 'Test', origin: { tiploc: 'A', name: 'A' }, destination: { tiploc: 'C', name: 'C' },
    lat: A.lat, lon: A.lon, bearing: 90, method: 'td_berth', label: 'live', observedAt: T, positionText: '', delayMin: 0,
    status: 'running', state: 'normal', ...over,
  };
}
const at = (p: LatLon, seg: [string, string], over: Partial<TrainView> = {}) => train({ lat: p.lat, lon: p.lon, segment: { from: seg[0], to: seg[1] }, ...over });

describe('track paths', () => {
  it('polyline encoding round-trips to about a metre', () => {
    const back = decodePolyline(encodePolyline(AB));
    assert.equal(back.length, AB.length);
    for (let i = 0; i < AB.length; i++) assert.ok(distanceM(back[i]!, AB[i]!) < 1.5);
  });

  it('shards paths by the tile of their first point', () => {
    const shards = shardPaths([
      { from: 'A', to: 'B', coords: AB },
      { from: 'X', to: 'Y', coords: [{ lat: 55.95, lon: -3.19 }, { lat: 55.96, lon: -3.2 }] },
    ]);
    assert.deepEqual(Object.keys(shards.get(pathShardFile(A.lat, A.lon))!), ['A|B']);
    assert.deepEqual(Object.keys(shards.get(pathShardFile(55.95, -3.19))!), ['X|Y']);
  });

  it('projecting a point on the track and reading it back agree', () => {
    const t = prepareTrack(AB)!;
    const p = pointOnTrack(t, t.length * 0.3);
    const q = projectOnTrack(t, p);
    assert.ok(Math.abs(q.s - t.length * 0.3) < 1);
    assert.ok(q.offTrackM < 0.5);
  });
});

describe('marker motion', () => {
  it('a live train glides along the curved track to its new report, then holds there', () => {
    const prev = at(A, ['A', 'A']);
    const next = at(B, ['B', 'B'], { observedAt: T + 30_000 });
    const m = planMotion({ ...A, bearing: 90 }, prev, next, paths, T, false);
    assert.equal(m.kind, 'glide');
    const mid = poseAt(m, T + GLIDE_MS / 2);
    assert.ok(distanceToPolylineM(mid, AB) < 2, 'mid-glide point is on the track');
    assert.ok(distanceToPolylineM(mid, [A, B]) > 300, 'not on the straight chord');
    const end = poseAt(m, T + GLIDE_MS);
    assert.ok(distanceM(end, B) < 2);
    assert.equal(motionPace(m, T + GLIDE_MS + 1), 'still');
  });

  it('a dead-reckoned estimated train is where the position engine would place it at that moment', () => {
    const calls: EngineCall[] = [
      { tiploc: 'B', name: 'B', isPublic: true, ...B, schedDep: T, actDep: T + 2 * MIN },
      { tiploc: 'C', name: 'C', isPublic: true, ...C, schedArr: T + 6 * MIN },
    ];
    const engineAt = (now: number) => computePlacement({ calls, status: 'running', now, paths: [BC] })!;
    const snapAt = T + 3 * MIN;
    const p = engineAt(snapAt);
    const next = at(p, ['B', 'C'], { method: 'trust_interp', label: 'estimated', observedAt: p.observedAt, segment: { from: 'B', to: 'C', runMs: 6 * MIN } });
    const m = planMotion({ ...p }, next, next, paths, snapAt, false);
    assert.equal(m.kind, 'reckon');
    for (const dt of [0, 20_000, 90_000, 10 * MIN]) {
      const e = engineAt(snapAt + dt);
      assert.ok(distanceM(poseAt(m, snapAt + dt), e) < 3, `matches the engine ${dt / 1000} s after the snapshot`);
    }
    assert.equal(motionPace(m, snapAt + 20_000), 'slow');
    assert.equal(motionPace(m, snapAt + 10 * MIN), 'still', 'held at the engine clamp');
  });

  it('a train placed from a Darwin forecast is dead reckoned at Darwin\'s pace, as the engine places it', () => {
    const calls: EngineCall[] = [
      { tiploc: 'B', name: 'B', isPublic: true, ...B, schedDep: T, actDep: T + 2 * MIN },
      // Darwin expects C 4 min after the late departure, not the booked 6
      { tiploc: 'C', name: 'C', isPublic: true, ...C, schedArr: T + 6 * MIN, darwinArr: T + 6 * MIN },
    ];
    const engineAt = (now: number) => computePlacement({ calls, status: 'running', now, paths: [BC] })!;
    const snapAt = T + 3 * MIN;
    const p = engineAt(snapAt);
    assert.equal(p.method, 'darwin_interp');
    const next = at(p, ['B', 'C'], { method: p.method, label: 'estimated', observedAt: p.observedAt, segment: { from: 'B', to: 'C', runMs: p.runMs } });
    const m = planMotion({ ...p }, next, next, paths, snapAt, false);
    assert.equal(m.kind, 'reckon');
    for (const dt of [0, 30_000, 2 * MIN]) assert.ok(distanceM(poseAt(m, snapAt + dt), engineAt(snapAt + dt)) < 3, `matches the engine ${dt / 1000} s after the snapshot`);
  });

  it('dead reckoning starts from the marker on screen, so a new report never makes it jump', () => {
    const shown = { ...pointOnTrack(prepareTrack(AB)!, 500) };
    const next = at(B, ['B', 'C'], { method: 'trust_interp', label: 'estimated', observedAt: T, segment: { from: 'B', to: 'C', runMs: 6 * MIN } });
    const m = planMotion(shown, at(A, ['A', 'B'], { method: 'trust_interp' }), next, paths, T + MIN, false);
    assert.equal(m.kind, 'reckon');
    assert.ok(distanceM(poseAt(m, T + MIN), shown) < 2);
    assert.equal(motionPace(m, T + MIN + 100), 'frame');
  });

  it('without a cached path the marker slides in a straight line to the report', () => {
    const next = at(B, ['B', 'B']);
    const m = planMotion({ ...A, bearing: 90 }, at(A, ['A', 'A']), next, noPaths, T, false);
    assert.equal(m.kind, 'line');
    assert.ok(distanceToPolylineM(poseAt(m, T + GLIDE_MS / 2), [A, B]) < 1);
    assert.ok(distanceM(poseAt(m, T + GLIDE_MS), B) < 1);
  });

  it('a report behind the marker is not glided backwards along the track', () => {
    const shown = { ...pointOnTrack(prepareTrack(AB)!, 1500) };
    const m = planMotion(shown, at(A, ['A', 'B']), at(A, ['A', 'B']), paths, T, false);
    assert.equal(m.kind, 'line');
  });

  it('reduced motion: the marker jumps straight to each report', () => {
    const next = at(B, ['B', 'B']);
    const m = planMotion({ ...A, bearing: 90 }, at(A, ['A', 'A']), next, noPaths, T, true);
    assert.deepEqual(poseAt(m, T), { lat: B.lat, lon: B.lon, bearing: 90 });
    const onTrack = planMotion({ ...A, bearing: 90 }, at(A, ['A', 'A']), at(B, ['A', 'B']), paths, T, true);
    assert.ok(distanceM(poseAt(onTrack, T), B) < 2);
    assert.equal(motionPace(onTrack, T), 'still');
    assert.equal(motionPace(m, T), 'still');
  });

  it('a train seen for the first time appears at its report, on its track', () => {
    const m = planMotion(undefined, undefined, at(B, ['A', 'B'], { lat: AB[10]!.lat, lon: AB[10]!.lon }), paths, T, false);
    assert.ok(distanceM(poseAt(m, T), AB[10]!) < 2);
    assert.ok(trackAt(m, T), 'the track behind it is known');
    assert.equal(motionPace(m, T), 'still');
    assert.equal(planMotion(undefined, undefined, at(B, ['B', 'B']), noPaths, T, false).kind, 'hold');
  });

  it('a train first seen standing at a timing point gets the line it came in on, chosen by its heading', () => {
    const intoB = [AB, [...BC].reverse()];
    const eastbound = approachTrack(intoB, 90)!;
    assert.ok(distanceToPolylineM(pointOnTrack(eastbound, eastbound.length / 2), AB) < 2, 'heading east: came from A');
    const westbound = approachTrack(intoB, 270)!;
    assert.ok(distanceToPolylineM(pointOnTrack(westbound, westbound.length / 2), BC) < 2, 'heading west: came from C');
    assert.equal(approachTrack(intoB, 0), null, 'no path matches a northbound heading');
    const m = planMotion(undefined, undefined, at(B, ['B', 'B'], { bearing: 90 }), paths, T, false, () => intoB);
    assert.ok(trackAt(m, T));
    assert.ok(distanceM(poseAt(m, T), B) < 2);
  });

  it('the track behind a gliding marker follows the marker', () => {
    const m = planMotion({ ...A, bearing: 90 }, at(A, ['A', 'A']), at(B, ['B', 'B']), paths, T, false);
    const mid = trackAt(m, T + GLIDE_MS / 2)!;
    assert.ok(distanceM(pointOnTrack(mid.track, mid.s), poseAt(m, T + GLIDE_MS / 2)) < 0.5);
    assert.equal(trackAt(planMotion({ ...A, bearing: 90 }, undefined, at(B, ['B', 'B']), noPaths, T, false), T), null);
  });

  it('a redraw with the same report keeps the motion going; a new position or report does not', () => {
    const t = at(A, ['A', 'B'], { method: 'trust_interp', segment: { from: 'A', to: 'B', runMs: MIN } });
    assert.ok(sameReport(t, { ...t, delayMin: 4, status: 'running' }));
    assert.ok(!sameReport(t, { ...t, lat: t.lat + 0.001 }));
    assert.ok(!sameReport(t, { ...t, observedAt: t.observedAt + 1 }));
    assert.ok(!sameReport(t, { ...t, segment: { from: 'B', to: 'C' } }));
  });

  it('redraws dead-reckoned trains often only when zoomed in', () => {
    assert.equal(redrawIntervalMs(6, 51.5), 1000);
    assert.ok(redrawIntervalMs(13, 51.5) < 60);
    assert.ok(redrawIntervalMs(16, 51.5) < 8);
  });
});
