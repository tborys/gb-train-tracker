import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, tileKey } from '@gbtt/shared';
import { parseJourneyQuery, runSearch } from './search-query.ts';
import { mockSource, type DataSource } from './source.ts';
import type { TrainSearchHit } from '@gbtt/shared/mock';

describe('search box', () => {
  it('reads "A to B" with an optional London time', () => {
    assert.deepEqual(parseJourneyQuery('York to London'), { from: 'York', to: 'London', at: null });
    assert.deepEqual(parseJourneyQuery('from YRK to KGX at 08:30'), { from: 'YRK', to: 'KGX', at: 8 * 60 + 30 });
    assert.deepEqual(parseJourneyQuery('yrk -> kgx 1745'), { from: 'yrk', to: 'kgx', at: 17 * 60 + 45 });
    assert.equal(parseJourneyQuery('York'), null);
    assert.equal(parseJourneyQuery('1D10'), null);
    assert.equal(parseJourneyQuery('a to b at 25:00'), null);
  });

  it('finds demo journeys between two stations, in departure order', async () => {
    const now = Date.UTC(2026, 10, 16, 8, 0);
    const r = await runSearch(mockSource, 'York to London', now);
    assert.ok(r.trains.length > 0);
    assert.ok(r.trains.every((t) => t.origin === 'York' && t.departs >= now - 10 * MIN));
    assert.deepEqual(r.trains.map((t) => t.departs), [...r.trains.map((t) => t.departs)].sort((a, b) => a - b));
  });

  it('tries the next station match when the first pair has no trains (york to waterloo)', async () => {
    const st = (name: string, crs: string) => ({ tiploc: crs, name, crs, lat: 51, lon: 0 });
    const hit = { serviceId: 'S1' } as unknown as TrainSearchHit;
    const asked: string[] = [];
    const src: DataSource = {
      ...mockSource,
      search: async (q) => ({
        stations: /waterloo/i.test(q)
          ? [st('Waterloo (Merseyside)', 'WLO'), st('London Waterloo', 'WAT'), st('London Waterloo East', 'WAE')]
          : /york/i.test(q) ? [st('York', 'YRK')] : [],
        trains: [],
      }),
      journeys: async (from, to) => {
        asked.push(`${from}-${to}`);
        return from === 'YRK' && to === 'WAT' ? [hit] : [];
      },
    };
    const r = await runSearch(src, 'york to waterloo', Date.UTC(2026, 10, 16, 8, 0));
    assert.deepEqual(r.trains, [hit]);
    assert.ok(asked.length <= 9);

    const none = await runSearch({ ...src, journeys: async () => [] }, 'york to waterloo', 0);
    assert.equal(none.trains.length, 0);
    assert.equal(none.stations.length, 3, 'falls back to plain search when no pair has trains');
  });

  it('a place with many stations searches all of them (london to sunningdale)', async () => {
    const st = (name: string, crs: string) => ({ tiploc: crs, name, crs, lat: 51, lon: 0 });
    const LONDON = [
      st('London Blackfriars', 'BFR'), st('London Bridge', 'LBG'), st('London Cannon Street', 'CST'), st('London Charing Cross', 'CHX'),
      st('London Euston', 'EUS'), st('London Fenchurch Street', 'FST'), st('London Fields', 'LOF'), st('London Kings Cross', 'KGX'),
      st('London Waterloo', 'WAT'), st('London Paddington', 'PAD'),
    ];
    const ALL = [...LONDON, st('Sunningdale', 'SNG'), st('Clapham Junction', 'CLJ')];
    const hit = { serviceId: 'WAT-SNG', departs: 1 } as unknown as TrainSearchHit;
    const asked: string[][][] = [];
    const src: DataSource = {
      ...mockSource,
      stations: async () => ALL,
      // search_stations gives 8 rows at most, best first; London Waterloo is not among them
      search: async (q) => ({ stations: ALL.filter((s) => s.name.toLowerCase().includes(q.toLowerCase())).slice(0, 8), trains: [] }),
      journeys: async (from, to) => (from === 'WAT' && to === 'SNG' ? [hit] : []),
      journeysAny: async (froms, tos) => {
        asked.push([[...froms], [...tos]]);
        return froms.includes('WAT') && tos.includes('SNG') ? [hit] : [];
      },
    };
    const r = await runSearch(src, 'London to sunningdale', Date.UTC(2026, 10, 19, 18, 45));
    assert.deepEqual(r.trains, [hit]);
    assert.equal(asked.length, 1, 'one lookup for the whole place');
    assert.deepEqual(asked[0]![0]!.toSorted(), LONDON.map((s) => s.crs).toSorted());

    // and the other way round
    const back = await runSearch({ ...src, journeysAny: async (f, t) => (f.includes('SNG') && t.includes('WAT') ? [hit] : []) }, 'Sunningdale to London', 0);
    assert.deepEqual(back.trains, [hit]);
  });

  it('a name that is one station is not a place (york, waterloo)', async () => {
    const st = (name: string, crs: string) => ({ tiploc: crs, name, crs, lat: 51, lon: 0 });
    const ALL = [st('York', 'YRK'), st('Waterloo (Merseyside)', 'WLO'), st('London Waterloo', 'WAT'), st('Peterborough', 'PBO'), st('Doncaster', 'DON')];
    const many: string[][] = [];
    const src: DataSource = {
      ...mockSource,
      stations: async () => ALL,
      search: async (q) => ({ stations: ALL.filter((s) => s.name.toLowerCase().includes(q.toLowerCase())), trains: [] }),
      journeys: async () => [],
      journeysAny: async (froms, tos) => {
        if (froms.length > 1 || tos.length > 1) many.push([...froms, ...tos]);
        return [];
      },
    };
    await runSearch(src, 'york to waterloo', 0);
    await runSearch(src, 'waterloo to york', 0);
    assert.deepEqual(many, []);
  });

  it('plain text still searches stations and headcodes', async () => {
    const r = await runSearch(mockSource, 'YRK', Date.UTC(2026, 10, 16, 8, 0));
    assert.equal(r.stations[0]?.crs, 'YRK');
  });

  it('mock snapshot can be limited to tiles', async () => {
    const now = Date.UTC(2026, 10, 16, 8, 0);
    const all = await mockSource.snapshot(now);
    const t = all.trains[0]!;
    const some = await mockSource.snapshot(now, [tileKey(t.lat, t.lon)]);
    assert.ok(some.trains.length > 0 && some.trains.length < all.trains.length);
  });
});
