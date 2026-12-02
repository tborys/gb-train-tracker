import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseChannel, rtTrain, segFromRt, svcChannel, tileChannel, viewerPresence, watchedChannels, watchList } from './realtime.ts';
import { tileKey } from './geo.ts';

describe('realtime contract', () => {
  it('builds and parses channel names', () => {
    const tile = tileKey(51.3186, -0.5569);
    assert.equal(tileChannel(tile), `tile:${tile}`);
    assert.deepEqual(parseChannel(tileChannel(tile)), { kind: 'tile', tile });
    assert.deepEqual(parseChannel(svcChannel('C04488:2026-11-16')), { kind: 'svc', serviceId: 'C04488:2026-11-16' });
    for (const bad of ['tile:z9/1/2', 'tile:z8/1', 'tile:z8/256/1', 'tile:*', 'svc:', 'svc:a b', 'viewers', 42, null]) assert.equal(parseChannel(bad), null, String(bad));
  });

  it('a viewer presence lists at most 6 tiles and 1 service', () => {
    const tiles = Array.from({ length: 9 }, (_, i) => `z8/${i}/1`);
    const p = viewerPresence([...tiles, tiles[0]!], 'A:1');
    assert.equal(p.channels.length, 7);
    assert.equal(p.channels.at(-1), 'svc:A:1');
    assert.deepEqual(viewerPresence([]), { channels: [] });
  });

  it('a watch list keeps valid names only, at most 6 tiles then 1 service, deduplicated', () => {
    const tiles = Array.from({ length: 9 }, (_, i) => tileChannel(`z8/${i}/1`));
    assert.deepEqual(watchList(['svc:A:1', tiles[0], 'viewers', tiles[0], 'svc:B:1', ...tiles, 'tile:z8/300/1', 42]), [...tiles.slice(0, 6), 'svc:A:1']);
    assert.deepEqual(watchList([]), []);
  });

  it('watched channels are the union over viewers, capped and validated per payload', () => {
    const state = {
      a: [viewerPresence(['z8/1/1', 'z8/2/2'], 'A:1')],
      b: [viewerPresence(['z8/2/2']), { channels: ['tile:nope', 'svc:B:1', 'svc:C:1'] }],
      c: [{ channels: 'tile:z8/9/9' }, null],
      d: 'junk',
    };
    assert.deepEqual([...watchedChannels(state)].sort(), ['svc:A:1', 'svc:B:1', 'tile:z8/1/1', 'tile:z8/2/2']);
    assert.equal(watchedChannels({}).size, 0);
  });

  it('rtTrain uses the short keys and whole-degree bearing', () => {
    assert.deepEqual(rtTrain({ serviceId: 'A:1', lat: 51.1, lon: -0.2, bearing: 89.6, method: 'trust_interp', observedAt: 5, delayMin: null }), {
      id: 'A:1',
      lat: 51.1,
      lon: -0.2,
      brg: 90,
      m: 'trust_interp',
      obs: 5,
      d: null,
    });
  });

  it('rtTrain carries the segment when both ends are known, with the run time while interpolating', () => {
    const src = { serviceId: 'A:1', lat: 51.1, lon: -0.2, bearing: 90, method: 'trust_interp' as const, observedAt: 5, delayMin: 2 };
    assert.deepEqual(rtTrain({ ...src, fromTiploc: 'YORK', toTiploc: 'BRKWD', runMs: 240_000 }).seg, { f: 'YORK', t: 'BRKWD', r: 240_000 });
    assert.deepEqual(rtTrain({ ...src, method: 'td_berth', fromTiploc: 'YORK', toTiploc: 'YORK' }).seg, { f: 'YORK', t: 'YORK' });
    assert.equal('seg' in rtTrain({ ...src, fromTiploc: 'YORK' }), false);
  });

});

describe('segFromRt', () => {
  it('maps the short seg keys to a TrackSegment, or undefined', () => {
    assert.equal(segFromRt(undefined), undefined);
    assert.deepEqual(segFromRt({ f: 'YORK', t: 'WBYFLET' }), { from: 'YORK', to: 'WBYFLET' });
    assert.deepEqual(segFromRt({ f: 'YORK', t: 'WBYFLET', r: 240_000 }), { from: 'YORK', to: 'WBYFLET', runMs: 240_000 });
  });
});
