/** Small geodesy helpers (WGS84, spherical approximations are fine at GB scale). */

export interface LatLon {
  lat: number;
  lon: number;
}

const R = 6371008.8; // mean Earth radius, metres
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function distanceM(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b, degrees clockwise from north, 0..359. */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (Math.round(deg(Math.atan2(y, x))) + 360) % 360;
}

export function lerp(a: LatLon, b: LatLon, f: number): LatLon {
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
}

export function polylineLengthM(pts: readonly LatLon[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += distanceM(pts[i - 1]!, pts[i]!);
  return d;
}

/** Point at fraction f (0..1) of the polyline's length, plus the local bearing. */
export function alongPolyline(pts: readonly LatLon[], f: number): LatLon & { bearing: number } {
  if (pts.length === 0) throw new Error('empty polyline');
  if (pts.length === 1) return { ...pts[0]!, bearing: 0 };
  const total = polylineLengthM(pts);
  let target = Math.max(0, Math.min(1, f)) * total;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const seg = distanceM(a, b);
    if (target <= seg || i === pts.length - 1) {
      const p = lerp(a, b, seg === 0 ? 0 : Math.min(1, target / seg));
      return { ...p, bearing: bearingDeg(a, b) };
    }
    target -= seg;
  }
  const last = pts[pts.length - 1]!;
  return { ...last, bearing: bearingDeg(pts[pts.length - 2]!, last) };
}

/** Shortest distance (m) from p to the segment ab (equirectangular projection). */
export function distanceToSegmentM(p: LatLon, a: LatLon, b: LatLon): number {
  const k = Math.cos(rad(p.lat));
  const ax = a.lon * k, ay = a.lat, bx = b.lon * k, by = b.lat, px = p.lon * k, py = p.lat;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return distanceM(p, { lat: ay + t * dy, lon: (ax + t * dx) / k });
}

export function distanceToPolylineM(p: LatLon, pts: readonly LatLon[]): number {
  if (pts.length === 1) return distanceM(p, pts[0]!);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, distanceToSegmentM(p, pts[i - 1]!, pts[i]!));
  return best;
}

/**
 * OSGB36 National Grid easting/northing (metres) to WGS84 lat/lon.
 * Inverse Transverse Mercator on Airy 1830 + Helmert transform; ~5 m accuracy,
 * plenty for station dots and BPLAN timing points.
 */
export function osgbToWgs84(easting: number, northing: number): LatLon {
  const a = 6377563.396, b = 6356256.909, F0 = 0.9996012717;
  const lat0 = rad(49), lon0 = rad(-2), N0 = -100000, E0 = 400000;
  const e2 = 1 - (b * b) / (a * a), n = (a - b) / (a + b);
  let lat = lat0, M = 0;
  do {
    lat = (northing - N0 - M) / (a * F0) + lat;
    const Ma = (1 + n + (5 / 4) * n ** 2 + (5 / 4) * n ** 3) * (lat - lat0);
    const Mb = (3 * n + 3 * n ** 2 + (21 / 8) * n ** 3) * Math.sin(lat - lat0) * Math.cos(lat + lat0);
    const Mc = ((15 / 8) * n ** 2 + (15 / 8) * n ** 3) * Math.sin(2 * (lat - lat0)) * Math.cos(2 * (lat + lat0));
    const Md = (35 / 24) * n ** 3 * Math.sin(3 * (lat - lat0)) * Math.cos(3 * (lat + lat0));
    M = b * F0 * (Ma - Mb + Mc - Md);
  } while (Math.abs(northing - N0 - M) >= 0.00001);
  const sin = Math.sin(lat), cos = Math.cos(lat), tan = Math.tan(lat);
  const nu = (a * F0) / Math.sqrt(1 - e2 * sin * sin);
  const rho = (a * F0 * (1 - e2)) / (1 - e2 * sin * sin) ** 1.5;
  const eta2 = nu / rho - 1;
  const VII = tan / (2 * rho * nu);
  const VIII = (tan / (24 * rho * nu ** 3)) * (5 + 3 * tan ** 2 + eta2 - 9 * tan ** 2 * eta2);
  const IX = (tan / (720 * rho * nu ** 5)) * (61 + 90 * tan ** 2 + 45 * tan ** 4);
  const X = 1 / (cos * nu);
  const XI = (1 / (cos * 6 * nu ** 3)) * (nu / rho + 2 * tan ** 2);
  const XII = (1 / (cos * 120 * nu ** 5)) * (5 + 28 * tan ** 2 + 24 * tan ** 4);
  const XIIA = (1 / (cos * 5040 * nu ** 7)) * (61 + 662 * tan ** 2 + 1320 * tan ** 4 + 720 * tan ** 6);
  const dE = easting - E0;
  const latO = lat - VII * dE ** 2 + VIII * dE ** 4 - IX * dE ** 6;
  const lonO = lon0 + X * dE - XI * dE ** 3 + XII * dE ** 5 - XIIA * dE ** 7;
  // OSGB36 -> WGS84 via cartesian Helmert
  const nuA = a / Math.sqrt(1 - e2 * Math.sin(latO) ** 2);
  const z1 = (1 - e2) * nuA * Math.sin(latO);
  const x1b = nuA * Math.cos(latO) * Math.cos(lonO), y1b = nuA * Math.cos(latO) * Math.sin(lonO);
  const tx = 446.448, ty = -125.157, tz = 542.06, s = -20.4894e-6;
  const rx = rad(0.1502 / 3600), ry = rad(0.247 / 3600), rz = rad(0.8421 / 3600);
  const x2 = tx + (1 + s) * x1b - rz * y1b + ry * z1;
  const y2 = ty + rz * x1b + (1 + s) * y1b - rx * z1;
  const z2 = tz - ry * x1b + rx * y1b + (1 + s) * z1;
  const a2 = 6378137, b2 = 6356752.3142, e22 = 1 - (b2 * b2) / (a2 * a2);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let phi = Math.atan2(z2, p * (1 - e22)), phiP = 2 * Math.PI;
  while (Math.abs(phi - phiP) > 1e-12) {
    const nu2 = a2 / Math.sqrt(1 - e22 * Math.sin(phi) ** 2);
    phiP = phi;
    phi = Math.atan2(z2 + e22 * nu2 * Math.sin(phi), p);
  }
  return { lat: deg(phi), lon: deg(Math.atan2(y2, x2)) };
}

/** Zoom level of the position tiles: snapshot queries and Realtime `tile:` channels (design §6). */
export const TILE_ZOOM = 8;

/** Web-mercator tile key of a point, `z8/<x>/<y>` (design §5.1 `train_position.tile`). */
export function tileKey(lat: number, lon: number, z = TILE_ZOOM): string {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = rad(lat);
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return `z${z}/${Math.min(n - 1, Math.max(0, x))}/${Math.min(n - 1, Math.max(0, y))}`;
}

/** Most tiles a client asks the snapshot for; a wider view uses the national snapshot. */
export const MAX_SNAPSHOT_TILES = 9;

/** The z8 tile keys covering a lat/lon box, sorted (a stable CDN cache key), or null when there are too many. */
export function tilesForBounds(b: { west: number; south: number; east: number; north: number }, max = MAX_SNAPSHOT_TILES): string[] | null {
  const parse = (k: string) => k.split('/').slice(1).map(Number) as [number, number];
  const [x0, y0] = parse(tileKey(b.north, b.west));
  const [x1, y1] = parse(tileKey(b.south, b.east));
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > max) return null;
  const out: string[] = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(`z${TILE_ZOOM}/${x}/${y}`);
  return out.sort();
}

/** True for a well-formed z8 tile key such as `z8/127/85`. */
export function isTileKey(k: string): boolean {
  const m = /^z8\/(\d{1,3})\/(\d{1,3})$/.exec(k);
  return m !== null && Number(m[1]) < 2 ** TILE_ZOOM && Number(m[2]) < 2 ** TILE_ZOOM;
}
