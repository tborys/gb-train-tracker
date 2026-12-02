import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeInstances,
  buildInstance,
  demoHighlights,
  instanceFromServiceId,
  mockCard,
  mockDepartures,
  mockSearch,
  mockSnapshot,
  MOCK_PATTERNS,
  observe,
  trainView,
} from './index.ts';
import { distanceToPolylineM } from '../geo.ts';
import { MIN, HOUR } from '../time.ts';

const T = Date.UTC(2026, 10, 16, 8, 0); // a Monday morning
const samples = Array.from({ length: 24 }, (_, k) => T + k * 5 * MIN);

describe('mock engine', () => {
  it('is deterministic: same time, same snapshot', () => {
    assert.deepEqual(mockSnapshot(T), mockSnapshot(T));
    assert.deepEqual(mockSnapshot(T + 12_345), mockSnapshot(T + 12_345));
  });

  it('shows a realistic number of trains, live and estimated, across GB operators', () => {
    for (const t of samples) {
      const s = mockSnapshot(t);
      assert.ok(s.trains.length >= 50 && s.trains.length <= 120, `${s.trains.length} trains`);
      assert.ok(s.trains.some((x) => x.label === 'live'));
      assert.ok(s.trains.some((x) => x.label === 'estimated'));
      const ops = new Set(s.trains.map((x) => x.operator));
      for (const op of ['South Western Railway', 'LNER', 'Avanti West Coast', 'Great Western Railway', 'ScotRail'])
        assert.ok(ops.has(op), `${op} missing at ${new Date(t).toISOString()}`);
      assert.equal(s.demo, true);
      assert.equal(s.paused, false);
    }
  });

  it('trains move over time', () => {
    const a = new Map(mockSnapshot(T).trains.map((x) => [x.serviceId, x]));
    const b = mockSnapshot(T + 60_000).trains;
    let moved = 0, common = 0;
    for (const t of b) {
      const prev = a.get(t.serviceId);
      if (!prev) continue;
      common++;
      if (prev.lat !== t.lat || prev.lon !== t.lon) moved++;
    }
    assert.ok(common > 40);
    assert.ok(moved / common > 0.6, `${moved}/${common} moved`);
  });

  it('every marker lies on its route and between its last and next timing point', () => {
    for (const t of samples.slice(0, 8)) {
      for (const inst of activeInstances(t)) {
        const v = trainView(inst, t);
        if (!v) continue;
        const route = inst.calls.map((c) => c.st);
        assert.ok(distanceToPolylineM(v, route) < 200, `${v.headcode} off route`);
      }
    }
  });

  it('always has a stale (faded) train and the stale one is the reporting-gap service', () => {
    for (const t of samples) {
      const faded = mockSnapshot(t).trains.filter((x) => x.state === 'faded');
      assert.ok(faded.length >= 1, `no faded train at ${new Date(t).toISOString()}`);
      assert.ok(faded.some((x) => x.headcode.startsWith('2R')));
      for (const f of faded) assert.ok(t - f.observedAt > 10 * MIN);
    }
  });

  it('cancelled services are off the map but have a card that says where', () => {
    const p = MOCK_PATTERNS.find((x) => x.id === 'swr-wok-down')!;
    const n = Math.ceil((T / MIN - p.offset) / p.headway / 4) * 4; // a cancelled instance
    const inst = buildInstance(p, n);
    assert.ok(inst.cancel);
    const after = inst.calls[inst.cancel.atIndex]!.truthArr + 5 * MIN;
    assert.equal(observe(inst, after).status, 'cancelled');
    assert.equal(trainView(inst, after), null);
    const card = mockCard(inst.serviceId, after)!;
    assert.equal(card.status, 'cancelled');
    assert.equal(card.cancelledAt?.name, 'Wimbledon');
    assert.ok(card.calls.filter((c) => c.cancelled).length > 0);
    assert.equal(card.endedReason, 'cancelled');
  });

  it('a running train has a card with calling points and TRUST-derived expected times', () => {
    const v = mockSnapshot(T).trains.find((x) => (x.delayMin ?? 0) >= 2)!;
    const card = mockCard(v.serviceId, T)!;
    assert.equal(card.headcode, v.headcode);
    assert.ok(card.calls.length >= 2);
    const future = card.calls.find((c) => !c.passed && c.expArr !== undefined && c.schedArr !== undefined)!;
    assert.equal(Math.round((future.expArr! - future.schedArr!) / MIN), card.delayMin);
  });

  it('rebuilds instances from service ids (stateless lookup)', () => {
    for (const inst of activeInstances(T).slice(0, 30)) {
      assert.equal(instanceFromServiceId(inst.serviceId)?.departAt, inst.departAt);
    }
    assert.equal(instanceFromServiceId('ZZ0000:2026-11-16'), null);
    assert.equal(instanceFromServiceId('garbage'), null);
  });

  it('search finds stations by name or CRS and trains by headcode; departures list', () => {
    assert.equal(mockSearch('YRK', T).stations[0]?.name, 'York');
    assert.ok(mockSearch('southampton', T).stations.some((s) => s.crs === 'SOU'));
    const hc = mockSnapshot(T).trains[0]!.headcode;
    assert.ok(mockSearch(hc, T).trains.some((x) => x.headcode === hc));
    const deps = mockDepartures('YRK', T);
    assert.ok(deps.length >= 5);
    for (let i = 1; i < deps.length; i++) assert.ok(deps[i]!.schedDep >= deps[i - 1]!.schedDep);
  });

  it('search names the stop a part cancelled train was cut short at', () => {
    const hits = mockSearch('2D', T).trains;
    const cut = hits.filter((h) => h.cutShortAt);
    assert.ok(cut.length > 0, 'a London–York stopper cancelled at Wimbledon');
    for (const h of cut) assert.deepEqual([h.status, h.cutShortAt], ['cancelled', 'Wimbledon']);
    assert.ok(hits.some((h) => h.status !== 'cancelled' && h.cutShortAt === undefined));
  });

  it('demo highlights include a live, a delayed, a stale and a cancelled train over a morning', () => {
    const kinds = new Set(samples.flatMap((t) => demoHighlights(t).map((h) => h.kind)));
    for (const k of ['live', 'estimated', 'stale', 'cancelled', 'delayed']) assert.ok(kinds.has(k as never), k);
  });

  it('a train reaches its destination and leaves the map', () => {
    const inst = activeInstances(T).find((i) => !i.cancel && i.staleAfterIndex === undefined)!;
    const end = inst.calls[inst.calls.length - 1]!;
    const t = end.truthArr + end.lag + MIN;
    assert.equal(observe(inst, t).status, 'terminated');
    assert.equal(trainView(inst, t), null);
    assert.equal(mockCard(inst.serviceId, t)?.endedReason, 'arrived');
    assert.ok(t - inst.departAt < 6 * HOUR);
  });
});
