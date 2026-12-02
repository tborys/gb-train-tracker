import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stationsByCrs } from './stations.ts';

describe('station dots', () => {
  it('draws one dot per CRS, at the mean position, with the shortest name', () => {
    const clj = [
      { tiploc: 'CLPHMJN', name: 'Clapham Junction', crs: 'CLJ', lat: 51.464, lon: -0.17 },
      { tiploc: 'CLPHMJ1', name: 'Clapham Junction Platform 1', crs: 'CLJ', lat: 51.466, lon: -0.168 },
      { tiploc: 'CLPHMJW', name: 'Clapham Junction West', crs: 'CLJ', lat: 51.462, lon: -0.172 },
    ];
    const out = stationsByCrs([...clj, { tiploc: 'YORK', name: 'York', crs: 'YRK', lat: 51.318, lon: -0.557 }]);
    assert.equal(out.length, 2);
    const c = out.find((s) => s.crs === 'CLJ')!;
    assert.equal(c.name, 'Clapham Junction');
    assert.equal(c.tiploc, 'CLPHMJN');
    assert.ok(Math.abs(c.lat - 51.464) < 1e-9);
    assert.ok(Math.abs(c.lon + 0.17) < 1e-9);
  });

  it('keeps stations without a CRS as they are', () => {
    const out = stationsByCrs([
      { tiploc: 'A', name: 'A', lat: 1, lon: 1 },
      { tiploc: 'B', name: 'B', lat: 2, lon: 2 },
    ]);
    assert.equal(out.length, 2);
  });
});
