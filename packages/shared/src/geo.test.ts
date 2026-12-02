import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isTileKey, tileKey, tilesForBounds } from './geo.ts';

describe('tileKey', () => {
  it('puts York in z8 tile 127/85 and London Waterloo in 127/85 too', () => {
    assert.equal(tileKey(51.3185, -0.5569), 'z8/127/85');
    assert.equal(tileKey(51.5032, -0.1123), 'z8/127/85');
  });
  it('splits east of Greenwich into the next column', () => {
    assert.equal(tileKey(51.5, 0.1), 'z8/128/85');
  });
  it('puts Edinburgh further north', () => {
    assert.equal(tileKey(55.952, -3.1883), 'z8/125/79');
  });
});

describe('snapshot tiles', () => {
  it('lists the z8 tiles covering a box, sorted', () => {
    const tiles = tilesForBounds({ west: -0.6, south: 51.3, east: -0.1, north: 51.55 });
    assert.deepEqual(tiles, ['z8/127/85']);
    const two = tilesForBounds({ west: -0.6, south: 51.3, east: 0.2, north: 51.55 })!;
    assert.deepEqual(two, [...two].sort());
    assert.ok(two.includes(tileKey(51.4, -0.5)) && two.includes(tileKey(51.4, 0.15)));
  });

  it('gives up on a national-sized box', () => {
    assert.equal(tilesForBounds({ west: -6.3, south: 50, east: 1.8, north: 58.6 }), null);
  });

  it('validates tile keys', () => {
    assert.ok(isTileKey('z8/127/85'));
    for (const bad of ['z8/256/1', 'z9/1/1', 'z8/1', 'z8/1/1;drop', '']) assert.equal(isTileKey(bad), false, bad);
  });
});
