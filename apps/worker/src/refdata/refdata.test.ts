/** M1-AC6: reference loaders and the TIPLOC -> coordinate table on fixture files. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { distanceM } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { parseBplan, parseCorpus, parseNaptan, parseSmart } from './parsers.ts';
import { buildLocations, coverageReport, loadBplan, loadCorpus, loadNaptan, loadSmart } from './build.ts';
import { downloadToFile, fetchFollowingRedirectsWithoutAuth, NR_FILES } from './download.ts';

const fx = (f: string) => readFileSync(new URL(`../../fixtures/${f}`, import.meta.url), 'utf8');

function built() {
  const db = openDb(':memory:');
  loadCorpus(db, parseCorpus(fx('corpus.json')));
  loadSmart(db, parseSmart(fx('smart.json')));
  loadNaptan(db, parseNaptan(fx('naptan-stops.csv')));
  const b = parseBplan(fx('bplan.txt'));
  loadBplan(db, b.locs, b.links);
  buildLocations(db);
  return db;
}

describe('reference parsers', () => {
  it('CORPUS: blanks become undefined, CRS from 3ALPHA', () => {
    const r = parseCorpus(fx('corpus.json'));
    assert.equal(r.length, 6);
    assert.deepEqual(r[1], { tiploc: 'CLPHMJM', stanox: '87219', crs: 'CLJ', nlc: '559500', name: 'CLAPHAM JUNCTION' });
    assert.equal(r[4]!.crs, undefined);
  });
  it('SMART: rows with a TD area, numeric offsets', () => {
    const r = parseSmart(fx('smart.json'));
    assert.equal(r.length, 3);
    assert.equal(r[0]!.offset, -12);
    assert.equal(r[2]!.fromBerth, undefined);
  });
  it('NaPTAN Stops.csv: RLY rows only, TIPLOC from the ATCO code, bad coordinates dropped', () => {
    const r = parseNaptan(fx('naptan-stops.csv'));
    assert.deepEqual(r.map((x) => x.tiploc), ['WATRLMN', 'CLPHMJM', 'WOKING', 'WDON', 'GLDFD']);
    assert.equal(r[0]!.name, 'London Waterloo');
  });
  it('NaPTAN RailReferences.csv: OSGB grid converted to WGS84', () => {
    const r = parseNaptan(fx('rail-references.csv'));
    assert.equal(r[0]!.crs, 'WAT');
    assert.ok(distanceM(r[0]!, { lat: 51.50311, lon: -0.11318 }) < 150);
  });
  it('BPLAN: LOC with grid refs, NWK links with distances, malformed counted', () => {
    const b = parseBplan(fx('bplan.txt'));
    assert.equal(b.locs.length, 2);
    assert.equal(b.links[0]!.distanceM, 650);
    assert.equal(b.malformed, 1);
    assert.ok(b.locs[0]!.lat! > 51.4 && b.locs[0]!.lat! < 51.43);
  });
});

describe('location table and coverage', () => {
  it('joins CORPUS codes with NaPTAN coordinates, falling back to BPLAN', () => {
    const db = built();
    const get = (t: string) => db.prepare('SELECT * FROM location WHERE tiploc = ?').get(t) as Record<string, unknown>;
    assert.equal(get('WATRLMN').stanox, '87701');
    assert.equal(get('WATRLMN').crs, 'WAT');
    assert.equal(get('WATRLMN').coord_source, 'naptan');
    assert.equal(get('WATRLMN').is_station, 1);
    assert.equal(get('WDONJN').coord_source, 'bplan');
    assert.equal(get('WDONJN').is_station, 0);
    assert.equal(get('GLDFD').stanox, null); // NaPTAN only, unknown to CORPUS
  });
  it('reports passenger-station coverage and unresolved TIPLOCs', () => {
    const c = coverageReport(built());
    // stations with a CRS: WAT, CLJ, WOK, WIM (GLDFD has no CRS in these fixtures)
    assert.equal(c.passengerStations, 4);
    assert.equal(c.passengerStationsResolved, 4);
    assert.equal(c.passengerStationPct, 100);
    assert.equal(c.smartStanox, 3);
    assert.equal(c.smartStanoxWithCoords, 3);
  });
});

describe('downloads (fake fetch, no network)', () => {
  it('sends Basic auth to Network Rail only, not to the redirect target', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const fake = async (url: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, auth: h.authorization });
      if (url.startsWith('https://publicdatafeeds.networkrail.co.uk/'))
        return new Response(null, { status: 302, headers: { location: 'https://storage.example/corpus.json.gz?sig=x' } });
      return new Response('{"TIPLOCDATA":[]}', { status: 200 });
    };
    const res = await fetchFollowingRedirectsWithoutAuth(NR_FILES.CORPUS, { username: 'u', password: 'p' }, fake);
    assert.equal(await res.text(), '{"TIPLOCDATA":[]}');
    assert.ok(calls[0]!.auth?.startsWith('Basic '));
    assert.equal(calls[1]!.auth, undefined);
  });
  it('errors carry status and host only', async () => {
    const fake = async () => new Response('nope', { status: 401 });
    await assert.rejects(downloadToFile(NR_FILES.SMART, '/nonexistent/x', { username: 'u', password: 'secret-pw' }, fake), (e: Error) => {
      assert.match(e.message, /HTTP 401 from publicdatafeeds\.networkrail\.co\.uk/);
      assert.doesNotMatch(e.message, /secret-pw/);
      return true;
    });
  });
});

describe('BPLAN coordinates', () => {
  it('ignores the 999999 placeholder and grid references that fall outside Great Britain', () => {
    const line = (tiploc: string, e: string, n: string) => ['LOC', 'A', tiploc, tiploc, '01-01-1995 00:00:00', '', e, n, 'T', '3', '', 'N'].join('\t');
    const b = parseBplan([line('WATRLMN', '531170', '179808'), line('HOLBJCN', '999999', '999999'), line('BONENDJ', '675856', '768585')].join('\n'));
    const byTiploc = Object.fromEntries(b.locs.map((l) => [l.tiploc, l]));
    assert.ok(byTiploc.WATRLMN!.lat! > 51.4 && byTiploc.WATRLMN!.lat! < 51.6, 'Waterloo keeps its coordinates');
    assert.equal(byTiploc.HOLBJCN!.lat, undefined, '999999 means no coordinate');
    assert.equal(byTiploc.BONENDJ!.lat, undefined, 'a grid reference in the North Sea is dropped');
  });
});

describe('station CRS on the TIPLOCs that schedules call at', () => {
  // Live CORPUS puts the CRS on one row per station (WATRLOO) while timetables call at another
  // TIPLOC with the same STANOX (WATRLMN); DC line platforms have their own STANOX and no CRS.
  function split() {
    const db = openDb(':memory:');
    loadCorpus(db, [
      { tiploc: 'WATRLOO', stanox: '87212', crs: 'WAT', nlc: '559800', name: 'WATERLOO LONDON' },
      { tiploc: 'WATRLMN', stanox: '87212', nlc: '559801', name: 'WATERLOO MAIN' },
      { tiploc: 'CLPHMJN', stanox: '87219', crs: 'CLJ', nlc: '559500', name: 'CLAPHAM JUNCTION LONDON' },
      { tiploc: 'CLPHJCS', stanox: '87219', crs: 'XCP', nlc: '559513', name: 'BR CARRIAGE SIDINGS' },
      { tiploc: 'CLPHMJM', stanox: '87219', nlc: '559591', name: 'CLAPHAM JN (MAIN)' },
      { tiploc: 'CLPHSDG', stanox: '87219', nlc: '559599', name: 'CLAPHAM SIDINGS' },
      { tiploc: 'HROW', stanox: '72016', crs: 'HRW', nlc: '138000', name: 'HARROW & WEALDSTONE' },
      { tiploc: 'HROWDC', stanox: '72017', nlc: '138001', name: 'HARROW & WEALDSTONE D.C.' },
      { tiploc: 'LRDDEAC', stanox: '72357', name: 'LONDON ROAD DEPOT' },
      { tiploc: 'QPRK', stanox: '72300', crs: 'QPW', nlc: '137800', name: 'QUEENS PARK' },
    ]);
    loadNaptan(db, [
      { tiploc: 'WATRLMN', name: 'London Waterloo', lat: 51.5033, lon: -0.1131 },
      { tiploc: 'CLPHMJM', name: 'Clapham Junction', lat: 51.4642, lon: -0.1703 },
      { tiploc: 'HROW', name: 'Harrow & Wealdstone', lat: 51.5923, lon: -0.3345 },
      { tiploc: 'HROWDC', name: 'Harrow & Wealdstone', lat: 51.5924, lon: -0.3344 },
      { tiploc: 'QPRK', name: 'Queens Park (London)', lat: 51.534, lon: -0.2047 },
      { tiploc: 'MORDEN', name: 'Morden South', lat: 51.396, lon: -0.1995 },
    ]);
    loadBplan(db, [{ tiploc: 'LRDDEAC', lat: 51.5345, lon: -0.2045 }], []);
    buildLocations(db);
    const crs = (t: string) => (db.prepare('SELECT crs FROM location WHERE tiploc = ?').get(t) as { crs: string | null }).crs;
    return { db, crs };
  }

  it('borrows the station CRS from the CORPUS row with the same STANOX', () => {
    const { crs } = split();
    assert.equal(crs('WATRLMN'), 'WAT');
    assert.equal(crs('WATRLOO'), 'WAT');
  });
  it('picks the station code (NLC ending 00), not the carriage sidings code', () => {
    assert.equal(split().crs('CLPHMJM'), 'CLJ');
  });
  it('takes the CRS of the station at the same spot when CORPUS has none on the STANOX', () => {
    assert.equal(split().crs('HROWDC'), 'HRW');
  });
  it('leaves non-station TIPLOCs and lone stations without a CRS', () => {
    const { crs } = split();
    assert.equal(crs('CLPHSDG'), null, 'a siding is not a station');
    assert.equal(crs('LRDDEAC'), null, 'a depot next to Queens Park is not a station');
    assert.equal(crs('MORDEN'), null, 'no source for this one');
  });
});
