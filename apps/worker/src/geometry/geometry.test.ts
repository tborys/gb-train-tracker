/** M1-T10 geometry build on a tiny fixture (no GB extract). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { computePlacement, distanceToPolylineM, MIN, type EngineCall } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { ScheduleStore } from '../schedule/store.ts';
import { buildGeometry, isPassengerRail, PathCache, readLineFeatures, simplify } from './build.ts';

const fixture = fileURLToPath(new URL('../../fixtures/osm-rail.geojson', import.meta.url));

describe('geometry build', () => {
  it('keeps passenger railway=rail only', async () => {
    const f = await readLineFeatures(fixture);
    assert.equal(f.length, 2);
    assert.ok(!isPassengerRail({ railway: 'rail', service: 'yard' }));
    assert.ok(!isPassengerRail({ railway: 'rail', 'railway:traffic_mode': 'freight' }));
  });

  it('simplifies collinear points away but keeps bends', () => {
    const line: Array<[number, number]> = [[0, 51], [0.001, 51], [0.002, 51], [0.003, 51.001]];
    const s = simplify(line, 10);
    assert.deepEqual(s[0], [0, 51]);
    assert.ok(s.length < line.length);
    assert.deepEqual(s.at(-1), [0.003, 51.001]);
  });

  it('snaps TIPLOCs, caches the path between timing points, and the engine follows it within 200 m', async () => {
    const db = openDb(':memory:');
    const loc = db.prepare('INSERT INTO location (tiploc, name, crs, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, 1)');
    loc.run('YORK', 'York', 'YRK', 51.3186, -0.5571);
    loc.run('BRKWD', 'Brookwood', 'BKO', 51.3037, -0.6355);
    loc.run('FRNBRMN', 'Farnborough (Main)', 'FNB', 51.2965, -0.7556);
    loc.run('FARAWAY', 'Far away', null, 52.0, -1.0);
    new ScheduleStore(db).upsert({
      uid: 'G00001', stp: 'P', startDate: '2026-11-01', endDate: '2026-12-01', daysRuns: '1111111', category: 'OO', trainStatus: 'P', headcode: '2B10',
      locations: [{ tiploc: 'YORK', dep: '0800' }, { tiploc: 'BRKWD', arr: '0805', dep: '0806' }, { tiploc: 'FRNBRMN', arr: '0812' }],
    });
    const r = buildGeometry(db, await readLineFeatures(fixture));
    assert.equal(r.snapped, 3);
    assert.deepEqual(r.unsnapped, ['FARAWAY']);
    assert.equal(r.paths, 2);
    assert.equal(r.stations.features.length, 4);
    const path = new PathCache(db).get('YORK', 'BRKWD')!;
    assert.ok(path.length >= 3, 'path keeps the bend');
    // the straight chord would be ~500 m off the bend; the cached path is followed
    const T = Date.UTC(2026, 10, 16, 8, 0);
    const calls: EngineCall[] = [
      { tiploc: 'YORK', name: 'York', isPublic: true, lat: 51.3186, lon: -0.5571, schedDep: T, actDep: T },
      { tiploc: 'BRKWD', name: 'Brookwood', isPublic: true, lat: 51.3037, lon: -0.6355, schedArr: T + 5 * MIN },
    ];
    const track = (await readLineFeatures(fixture))[0]!.geometry.coordinates.map(([lon, lat]) => ({ lat, lon }));
    for (let s = 0; s <= 270; s += 30) {
      const p = computePlacement({ calls, status: 'running', now: T + s * 1000, paths: [path] })!;
      assert.ok(distanceToPolylineM(p, track) < 200);
    }
  });
});
