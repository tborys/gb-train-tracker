/**
 * Track geometry for drawing train motion along the line: polyline encoding
 * of the cached TIPLOC-to-TIPLOC paths, the shard files they ship in, and
 * distance-along-track maths on a local flat projection (fine at GB scale).
 */
import { tileKey, type LatLon } from '@gbtt/shared';

/** Zoom of the path shard tiles: about 40 km across in GB. */
export const PATH_SHARD_ZOOM = 10;

/** File name of the shard holding paths that start at this point, e.g. `z10-511-340.json`. */
export function pathShardFile(lat: number, lon: number): string {
  return `${tileKey(lat, lon, PATH_SHARD_ZOOM).replaceAll('/', '-')}.json`;
}

export const pathKey = (from: string, to: string) => `${from}|${to}`;

/** Google polyline encoding at 1e-5 degrees (about 1 m). */
export function encodePolyline(pts: readonly LatLon[]): string {
  let out = '';
  let lat = 0, lon = 0;
  const put = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) {
      out += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    out += String.fromCharCode(x + 63);
  };
  for (const p of pts) {
    const la = Math.round(p.lat * 1e5), lo = Math.round(p.lon * 1e5);
    put(la - lat);
    put(lo - lon);
    lat = la;
    lon = lo;
  }
  return out;
}

export function decodePolyline(s: string): LatLon[] {
  const out: LatLon[] = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, x = 0, b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      x |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return x & 1 ? ~(x >> 1) : x >> 1;
  };
  while (i < s.length) {
    lat += next();
    lon += next();
    out.push({ lat: lat / 1e5, lon: lon / 1e5 });
  }
  return out;
}

/** Group cached paths into shard files by the tile of their first point. */
export function shardPaths(rows: Iterable<{ from: string; to: string; coords: readonly LatLon[] }>): Map<string, Record<string, string>> {
  const shards = new Map<string, Record<string, string>>();
  for (const r of rows) {
    const first = r.coords[0];
    if (!first || r.coords.length < 2) continue;
    const file = pathShardFile(first.lat, first.lon);
    let shard = shards.get(file);
    if (!shard) shards.set(file, (shard = {}));
    shard[pathKey(r.from, r.to)] = encodePolyline(r.coords);
  }
  return shards;
}

const M_PER_DEG_LAT = 110_540;
const M_PER_DEG_LON = 111_320;

/** A polyline prepared for distance-along queries. */
export interface Track {
  readonly x: Float64Array;
  readonly y: Float64Array;
  /** cumulative length in metres at each vertex */
  readonly cum: Float64Array;
  readonly k: number;
  readonly length: number;
}

export function prepareTrack(pts: readonly LatLon[]): Track | null {
  if (pts.length < 2) return null;
  const k = Math.cos((pts[0]!.lat * Math.PI) / 180) * M_PER_DEG_LON;
  const n = pts.length;
  const x = new Float64Array(n), y = new Float64Array(n), cum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = pts[i]!.lon * k;
    y[i] = pts[i]!.lat * M_PER_DEG_LAT;
    if (i) cum[i] = cum[i - 1]! + Math.hypot(x[i]! - x[i - 1]!, y[i]! - y[i - 1]!);
  }
  return cum[n - 1]! > 0 ? { x, y, cum, k, length: cum[n - 1]! } : null;
}

/** Distance along the track of the nearest point to p, and how far p is from the track (both metres). */
export function projectOnTrack(t: Track, p: LatLon): { s: number; offTrackM: number } {
  const px = p.lon * t.k, py = p.lat * M_PER_DEG_LAT;
  let best = Infinity, s = 0;
  for (let i = 1; i < t.x.length; i++) {
    const ax = t.x[i - 1]!, ay = t.y[i - 1]!, dx = t.x[i]! - ax, dy = t.y[i]! - ay;
    const len2 = dx * dx + dy * dy;
    const f = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const d = Math.hypot(ax + f * dx - px, ay + f * dy - py);
    if (d < best) {
      best = d;
      s = t.cum[i - 1]! + f * Math.sqrt(len2);
    }
  }
  return { s, offTrackM: best };
}

/** Point and direction of travel (degrees from north) at distance s along the track. */
export function pointOnTrack(t: Track, s: number): LatLon & { bearing: number } {
  const d = Math.max(0, Math.min(t.length, s));
  let lo = 1, hi = t.cum.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t.cum[mid]! < d) lo = mid + 1;
    else hi = mid;
  }
  const seg = t.cum[lo]! - t.cum[lo - 1]!;
  const f = seg ? (d - t.cum[lo - 1]!) / seg : 0;
  const dx = t.x[lo]! - t.x[lo - 1]!, dy = t.y[lo]! - t.y[lo - 1]!;
  return {
    lat: (t.y[lo - 1]! + dy * f) / M_PER_DEG_LAT,
    lon: (t.x[lo - 1]! + dx * f) / t.k,
    bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
  };
}
