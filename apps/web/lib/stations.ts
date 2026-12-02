import type { StationInfo } from '@gbtt/shared';

/**
 * One map dot per station: a station can have several TIPLOCs (Clapham Junction
 * has five), each a row in `location`. Grouped by CRS, placed at their mean
 * position, named by the shortest name (as search_stations does).
 */
export function stationsByCrs(stations: readonly StationInfo[]): StationInfo[] {
  const groups = new Map<string, StationInfo[]>();
  const out: StationInfo[] = [];
  for (const s of stations) {
    if (!s.crs) {
      out.push(s);
      continue;
    }
    const g = groups.get(s.crs);
    if (g) g.push(s);
    else groups.set(s.crs, [s]);
  }
  for (const g of groups.values()) {
    const named = [...g].sort((a, b) => a.name.length - b.name.length || a.tiploc.localeCompare(b.tiploc))[0]!;
    out.push({
      ...named,
      lat: g.reduce((sum, s) => sum + s.lat, 0) / g.length,
      lon: g.reduce((sum, s) => sum + s.lon, 0) / g.length,
    });
  }
  return out;
}
