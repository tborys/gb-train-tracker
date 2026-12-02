import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, tileKey, type PosPayload, type RtTrain, type ServiceCard, type TrainView } from '@gbtt/shared';
import {
  applyPos,
  applySnapshot,
  applySvc,
  dropRealtime,
  emptyLive,
  keepWatched,
  LatencyLog,
  liveTrains,
  percentile,
  SNAPSHOT_MAX_AGE_MS,
  subscriptionFor,
  unknownTrains,
} from './live.ts';

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
// York and Bristol Temple Meads are in different z8 tiles
const YRK = { lat: 51.3185, lon: -0.557 };
const BRI = { lat: 51.449, lon: -2.581 };
const TILE_WOK = tileKey(YRK.lat, YRK.lon);
const TILE_BRI = tileKey(BRI.lat, BRI.lon);

function view(id: string, at: { lat: number; lon: number }, extra: Partial<TrainView> = {}): TrainView {
  return {
    serviceId: id,
    headcode: '1A23',
    operator: 'SW',
    origin: { tiploc: 'YORK', name: 'York' },
    destination: { tiploc: 'WATRLMN', name: 'London Waterloo' },
    lat: at.lat,
    lon: at.lon,
    bearing: 45,
    method: 'trust_interp',
    label: 'estimated',
    observedAt: NOW - MIN,
    positionText: 'near York',
    delayMin: 0,
    status: 'running',
    state: 'normal',
    ...extra,
  };
}

const rt = (id: string, at: { lat: number; lon: number }, extra: Partial<RtTrain> = {}): RtTrain => ({ id, lat: at.lat, lon: at.lon, brg: 90, m: 'td_berth', obs: NOW, d: 2, ...extra });
const pos = (t: number, trains: RtTrain[], gone: string[] = [], extra: Partial<PosPayload> = {}): PosPayload => ({ t, trains, gone, ...extra });

describe('subscriptionFor: the channels a view needs', () => {
  const small = { zoom: 11, west: -0.6, south: 51.3, east: -0.5, north: 51.35 };

  it('watches nothing zoomed out (national snapshot polling instead)', () => {
    assert.deepEqual(subscriptionFor({ ...small, zoom: 8 }, null).channels, []);
    assert.deepEqual(subscriptionFor(null, null).channels, []);
  });

  it('watches the z8 tiles in view from zoom 9', () => {
    const s = subscriptionFor(small, null);
    assert.deepEqual(s.tiles, [TILE_WOK]);
    assert.deepEqual(s.channels, [`tile:${TILE_WOK}`]);
  });

  it('adds the open card as one svc channel', () => {
    assert.deepEqual(subscriptionFor(small, 'A:1').channels, [`tile:${TILE_WOK}`, 'svc:A:1']);
    assert.deepEqual(subscriptionFor(null, 'A:1').channels, ['svc:A:1']);
  });

  it('never more than 6 tiles plus 1 svc: a view needing more watches no tiles and polls', () => {
    const wide = { zoom: 9, west: -2, south: 51, east: 0.5, north: 52.5 };
    const s = subscriptionFor(wide, 'A:1');
    assert.deepEqual(s.tiles, []);
    assert.deepEqual(s.channels, ['svc:A:1']);
    // sweep views from tiny to huge: the cap always holds
    for (let w = 0.05; w < 3; w += 0.05) {
      for (const zoom of [8.9, 9, 10, 12]) {
        const c = subscriptionFor({ zoom, west: -1 - w, south: 51.5 - w / 2, east: -1 + w, north: 51.5 + w / 2 }, 'X').channels;
        assert.ok(c.filter((n) => n.startsWith('tile:')).length <= 6, `w=${w}`);
        assert.equal(c.filter((n) => n.startsWith('svc:')).length, 1);
      }
    }
  });
});

describe('merging Realtime into the snapshot', () => {
  it('first paint is the snapshot; a delta moves the train and keeps its details', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK)], generatedAt: NOW - 5000 });
    assert.deepEqual(liveTrains(s, NOW), [view('A:1', YRK)]);
    const moved = { lat: YRK.lat + 0.01, lon: YRK.lon + 0.01 };
    assert.equal(applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('A:1', moved)])), true);
    const [t] = liveTrains(s, NOW);
    assert.equal(t!.headcode, '1A23');
    assert.equal(t!.positionText, 'near York');
    assert.deepEqual([t!.lat, t!.lon, t!.bearing, t!.method, t!.label, t!.observedAt, t!.delayMin], [moved.lat, moved.lon, 90, 'td_berth', 'live', NOW, 2]);
  });

  it('keeps the snapshot segment until a delta replaces it with its own seg', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK, { segment: { from: 'YORK', to: 'WBYFLET', runMs: 240_000 } })], generatedAt: NOW - 5000 });
    assert.deepEqual(liveTrains(s, NOW)[0]!.segment, { from: 'YORK', to: 'WBYFLET', runMs: 240_000 });
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('A:1', YRK, { seg: { f: 'WBYFLET', t: 'SURBITN', r: 300_000 } })]));
    assert.deepEqual(liveTrains(s, NOW)[0]!.segment, { from: 'WBYFLET', to: 'SURBITN', runMs: 300_000 });
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW + 5000, [rt('A:1', YRK, { seg: { f: 'SURBITN', t: 'SURBITN' } })]));
    assert.deepEqual(liveTrains(s, NOW)[0]!.segment, { from: 'SURBITN', to: 'SURBITN' });
    // a delta without seg: no stale stretch, the renderer moves it in a straight line
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW + 10_000, [rt('A:1', YRK)]));
    assert.ok(!('segment' in liveTrains(s, NOW)[0]!));
  });

  it('gone removes, and a stale cached snapshot does not bring the train back', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK), view('B:1', YRK)], generatedAt: NOW - 5000 });
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [], ['A:1']));
    assert.deepEqual(liveTrains(s, NOW).map((t) => t.serviceId), ['B:1']);
    applySnapshot(s, { trains: [view('A:1', YRK), view('B:1', YRK)], generatedAt: NOW + 10_000 });
    assert.deepEqual(liveTrains(s, NOW).map((t) => t.serviceId), ['B:1']);
    // a snapshot made well after the removal is trusted again
    applySnapshot(s, { trains: [view('A:1', YRK)], generatedAt: NOW + SNAPSHOT_MAX_AGE_MS + 1 });
    assert.deepEqual(liveTrains(s, NOW).map((t) => t.serviceId), ['A:1']);
  });

  it('a train crossing tiles survives either order of the gone and the arrival', () => {
    for (const order of ['gone-first', 'arrival-first']) {
      const s = emptyLive();
      applySnapshot(s, { trains: [view('A:1', YRK)], generatedAt: NOW - 5000 });
      const goneMsg = () => applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [], ['A:1']));
      const arrive = () => applyPos(s, `tile:${TILE_BRI}`, pos(NOW, [rt('A:1', BRI)]));
      if (order === 'gone-first') {
        goneMsg();
        arrive();
      } else {
        arrive();
        goneMsg();
      }
      const out = liveTrains(s, NOW);
      assert.equal(out.length, 1, order);
      assert.equal(out[0]!.lat, BRI.lat, order);
    }
  });

  it('drops a message older than what it already has (out-of-order t)', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK)], generatedAt: NOW - 5000 });
    const newer = { lat: YRK.lat + 0.02, lon: YRK.lon };
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW + 5000, [rt('A:1', newer)]));
    assert.equal(applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('A:1', YRK)])), false);
    assert.equal(liveTrains(s, NOW)[0]!.lat, newer.lat);
    // an old gone does not remove a newer position either
    assert.equal(applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [], ['A:1'])), false);
    assert.equal(liveTrains(s, NOW).length, 1);
  });

  it('svc status removes a train that has terminated; fades by age like the snapshot', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK), view('B:1', YRK)], generatedAt: NOW - 5000 });
    applyPos(s, 'svc:A:1', pos(NOW, [], [], { status: 'terminated', delay: 3 }));
    assert.deepEqual(liveTrains(s, NOW).map((t) => t.serviceId), ['B:1']);
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('B:1', YRK, { obs: NOW - 11 * MIN })]));
    assert.equal(liveTrains(s, NOW)[0]!.state, 'faded');
  });

  it('holds back trains the snapshot does not describe yet and reports them', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [], generatedAt: NOW - 5000 });
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('N:1', YRK)]));
    const sub = subscriptionFor({ zoom: 11, west: -0.6, south: 51.3, east: -0.5, north: 51.35 }, null);
    assert.deepEqual(liveTrains(s, NOW), []);
    assert.deepEqual(unknownTrains(s, sub), ['N:1']);
    applySnapshot(s, { trains: [view('N:1', BRI)], generatedAt: NOW - 2000 });
    // the Realtime position wins over the older snapshot position
    assert.equal(liveTrains(s, NOW)[0]!.lat, YRK.lat);
    assert.deepEqual(unknownTrains(s, sub), []);
  });

  it('forgets overlays outside the watched tiles, and all of them when the socket drops', () => {
    const s = emptyLive();
    applySnapshot(s, { trains: [view('A:1', YRK), view('B:1', BRI)], generatedAt: NOW - 5000 });
    applyPos(s, `tile:${TILE_WOK}`, pos(NOW, [rt('A:1', YRK)]));
    applyPos(s, `tile:${TILE_BRI}`, pos(NOW, [rt('B:1', BRI)]));
    keepWatched(s, { tiles: [TILE_WOK], serviceId: null, channels: [] });
    assert.deepEqual([...s.overlay.keys()], ['A:1']);
    dropRealtime(s);
    assert.equal(s.overlay.size, 0);
    assert.deepEqual(liveTrains(s, NOW), [view('A:1', YRK), view('B:1', BRI)]);
  });

  it('ignores junk', () => {
    const s = emptyLive();
    assert.equal(applyPos(s, 'tile:nope', pos(NOW, [rt('A:1', YRK)])), false);
    assert.equal(applyPos(s, `tile:${TILE_WOK}`, { trains: [] } as unknown as PosPayload), false);
  });
});

describe('applySvc: the open card follows its svc channel', () => {
  const card: ServiceCard = {
    serviceId: 'A:1',
    headcode: '1A23',
    operator: 'SW',
    origin: { tiploc: 'YORK', name: 'York' },
    destination: { tiploc: 'WATRLMN', name: 'London Waterloo' },
    status: 'running',
    delayMin: 0,
    calls: [],
    position: view('A:1', YRK),
    destSchedArr: NOW + 30 * MIN,
    demo: false,
  };

  it('updates position, status and delay', () => {
    const next = applySvc(card, pos(NOW, [rt('A:1', BRI, { d: 4 })], [], { status: 'running', delay: 4 }), NOW);
    assert.equal(next.delayMin, 4);
    assert.equal(next.position!.lat, BRI.lat);
    assert.equal(next.position!.label, 'live');
    assert.equal(next.position!.positionText, 'near York');
  });

  it('returns the same object when nothing changed', () => {
    assert.equal(applySvc(card, pos(NOW, [], [], { status: 'running', delay: 0 }), NOW), card);
  });

  it('gone clears the position; terminated removes it', () => {
    assert.equal(applySvc(card, pos(NOW, [], ['A:1']), NOW).position, null);
    const ended = applySvc(card, pos(NOW, [], [], { status: 'terminated', delay: 1 }), NOW);
    assert.equal(ended.status, 'terminated');
    assert.equal(ended.position, null);
  });

  it('a card without a position gets one from the card details', () => {
    const next = applySvc({ ...card, position: null }, pos(NOW, [rt('A:1', YRK)]), NOW);
    assert.equal(next.position!.headcode, '1A23');
    const withSeg = applySvc({ ...card, position: null }, pos(NOW, [rt('A:1', YRK, { seg: { f: 'YORK', t: 'WBYFLET' } })]), NOW);
    assert.deepEqual(withSeg.position!.segment, { from: 'YORK', to: 'WBYFLET' });
    assert.equal(next.position!.origin.name, 'York');
  });
});

describe('latency log', () => {
  it('nearest-rank p95', () => {
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 0.95), 19);
    const l = new LatencyLog(3);
    assert.deepEqual(l.stats(), { n: 0, p50: null, p95: null, max: null });
    for (const ms of [500, 100, 300, 200]) l.add(ms);
    assert.deepEqual(l.stats(), { n: 3, p50: 200, p95: 300, max: 300 });
  });
});
