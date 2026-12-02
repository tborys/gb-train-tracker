/** Parsers for reference files: CORPUS, SMART (JSON), NaPTAN (CSV), BPLAN (TSV). */
import { osgbToWgs84 } from '@gbtt/shared';

const blank = (v: unknown) => {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s === '' ? undefined : s;
};

export interface CorpusRow {
  tiploc?: string;
  stanox?: string;
  crs?: string;
  nlc?: string;
  name?: string;
}

export function parseCorpus(text: string): CorpusRow[] {
  const o = JSON.parse(text) as { TIPLOCDATA?: Record<string, unknown>[] };
  return (o.TIPLOCDATA ?? []).map((r) => ({
    tiploc: blank(r.TIPLOC),
    stanox: blank(r.STANOX),
    crs: blank(r['3ALPHA']),
    nlc: blank(r.NLC),
    name: blank(r.NLCDESC),
  }));
}

export interface SmartRow {
  td: string;
  fromBerth?: string;
  toBerth?: string;
  stanox?: string;
  stanme?: string;
  platform?: string;
  event?: string;
  stepType?: string;
  offset: number;
}

export function parseSmart(text: string): SmartRow[] {
  const o = JSON.parse(text) as { BERTHDATA?: Record<string, unknown>[] };
  const out: SmartRow[] = [];
  for (const r of o.BERTHDATA ?? []) {
    const td = blank(r.TD);
    if (!td) continue;
    out.push({
      td,
      fromBerth: blank(r.FROMBERTH),
      toBerth: blank(r.TOBERTH),
      stanox: blank(r.STANOX),
      stanme: blank(r.STANME),
      platform: blank(r.PLATFORM),
      event: blank(r.EVENT),
      stepType: blank(r.STEPTYPE),
      offset: Number(blank(r.BERTHOFFSET) ?? 0) || 0,
    });
  }
  return out;
}

/** Minimal RFC 4180 CSV line splitter (no embedded newlines). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export interface NaptanRow {
  tiploc: string;
  crs?: string;
  name: string;
  lat: number;
  lon: number;
}

/**
 * NaPTAN rail stations. Accepts either the Stops.csv export (rows with
 * StopType RLY, ATCOCode "9100<TIPLOC>", WGS84 Latitude/Longitude) or the
 * RailReferences.csv export (TiplocCode, CrsCode, OSGB Easting/Northing).
 */
export function parseNaptan(text: string): NaptanRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return [];
  const head = splitCsvLine(lines[0]!).map((h) => h.trim());
  const col = (name: string) => head.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const out: NaptanRow[] = [];
  if (col('TiplocCode') >= 0) {
    const iT = col('TiplocCode'), iC = col('CrsCode'), iN = col('StationName'), iE = col('Easting'), iNo = col('Northing');
    for (const l of lines.slice(1)) {
      const c = splitCsvLine(l);
      const e = Number(c[iE]), n = Number(c[iNo]);
      if (!c[iT] || !(e > 0) || !(n > 0)) continue;
      const p = osgbToWgs84(e, n);
      out.push({ tiploc: c[iT]!.trim(), crs: blank(c[iC]), name: (c[iN] ?? '').replace(/ Rail Station$/i, '').trim(), lat: p.lat, lon: p.lon });
    }
    return out;
  }
  const iA = col('ATCOCode'), iN = col('CommonName'), iLat = col('Latitude'), iLon = col('Longitude'), iS = col('StopType');
  for (const l of lines.slice(1)) {
    const c = splitCsvLine(l);
    if (c[iS] !== 'RLY') continue;
    const atco = c[iA] ?? '';
    if (!atco.startsWith('9100')) continue;
    const lat = Number(c[iLat]), lon = Number(c[iLon]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0) continue;
    out.push({ tiploc: atco.slice(4), name: (c[iN] ?? '').replace(/ Rail Station$/i, '').trim(), lat, lon });
  }
  return out;
}

export interface BplanLoc {
  tiploc: string;
  name?: string;
  stanox?: string;
  lat?: number;
  lon?: number;
}
export interface BplanLink {
  from: string;
  to: string;
  distanceM?: number;
}

/** BPLAN: tab-separated LOC and NWK records (other record types ignored). */
export function parseBplan(text: string): { locs: BplanLoc[]; links: BplanLink[]; malformed: number } {
  const locs: BplanLoc[] = [];
  const links: BplanLink[] = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    const f = line.split('\t');
    if (f[0] === 'LOC') {
      // LOC, action, tiploc, name, start, end, easting, northing, timing point type, zone, stanox, ...
      const tiploc = blank(f[2]);
      if (!tiploc) {
        malformed++;
        continue;
      }
      const e = Number(f[6]), n = Number(f[7]);
      const loc: BplanLoc = { tiploc, name: blank(f[3]), stanox: blank(f[10]) };
      // BPLAN writes 999999 for "no coordinate", and a few grid references are simply wrong
      // (Bourne End Jn lands in the North Sea), so keep only points that fall inside GB.
      if (e > 0 && n > 0 && e < 999999 && n < 999999) {
        const ll = osgbToWgs84(e, n);
        if (inGreatBritain(ll)) Object.assign(loc, ll);
      }
      locs.push(loc);
    } else if (f[0] === 'NWK') {
      // NWK, action, origin, destination, running line code, description, start, end, initial dir, final dir, distance, ...
      const from = blank(f[2]), to = blank(f[3]);
      if (!from || !to) {
        malformed++;
        continue;
      }
      const d = Number(f[10]);
      links.push({ from, to, distanceM: Number.isFinite(d) && d > 0 ? d : undefined });
    }
  }
  return { locs, links, malformed };
}

/** Rough GB bounding box (mainland, islands, Northern Ireland), enough to reject impossible coordinates. */
export function inGreatBritain(p: { lat: number; lon: number }): boolean {
  return p.lat >= 49.8 && p.lat <= 61 && p.lon >= -8.7 && p.lon <= 1.9;
}
