/** In-memory view of the location table (TIPLOC <-> STANOX, names, coordinates). */
import type { DatabaseSync } from 'node:sqlite';

export interface Loc {
  tiploc: string;
  stanox?: string;
  crs?: string;
  name: string;
  lat?: number;
  lon?: number;
  isStation: boolean;
}

export class LocationIndex {
  readonly byTiploc = new Map<string, Loc>();
  readonly byStanox = new Map<string, Loc[]>();

  static fromDb(db: DatabaseSync): LocationIndex {
    const idx = new LocationIndex();
    for (const r of db.prepare('SELECT tiploc, stanox, crs, name, lat, lon, is_station FROM location').all() as Array<Record<string, string | number | null>>) {
      idx.add({
        tiploc: String(r.tiploc),
        stanox: r.stanox === null ? undefined : String(r.stanox),
        crs: r.crs === null ? undefined : String(r.crs),
        name: String(r.name),
        lat: r.lat === null ? undefined : Number(r.lat),
        lon: r.lon === null ? undefined : Number(r.lon),
        isStation: Number(r.is_station) === 1,
      });
    }
    return idx;
  }

  add(l: Loc): void {
    this.byTiploc.set(l.tiploc, l);
    if (l.stanox) {
      const list = this.byStanox.get(l.stanox) ?? [];
      list.push(l);
      this.byStanox.set(l.stanox, list);
    }
  }

  /** Human name: CORPUS names are upper case, NaPTAN names are not. */
  name(tiploc: string): string {
    const n = this.byTiploc.get(tiploc)?.name ?? tiploc;
    return n === n.toUpperCase() ? n.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : n;
  }
}
