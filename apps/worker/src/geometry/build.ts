/**
 * Offline geometry build (design §3.5, plan M1-T10).
 *
 * Input: railway ways exported from an OSM extract as GeoJSON or GeoJSONSeq,
 * e.g.  osmium tags-filter great-britain-latest.osm.pbf w/railway=rail -o rail.osm.pbf
 *       osmium export rail.osm.pbf -f geojsonseq -o rail.geojsonseq
 * Steps: keep passenger-relevant railway=rail lines (no sidings/yards,
 * freight-only, disused), simplify (Douglas-Peucker ~10 m), build a graph,
 * snap TIPLOCs within 150 m, cache shortest paths between consecutive timing
 * points in tiploc_path. Outputs rail-lines.geojson and stations.geojson.
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { distanceM, distanceToSegmentM, type LatLon } from '@gbtt/shared';

export interface LineFeature {
  type: 'Feature';
  geometry: { type: 'LineString'; coordinates: Array<[number, number]> };
  properties: Record<string, unknown>;
}

const EXCLUDED_USAGE = new Set(['industrial', 'military', 'tourism', 'test']);

export function isPassengerRail(props: Record<string, unknown>): boolean {
  if (props.railway !== 'rail') return false;
  if (props.service !== undefined && props.service !== null) return false; // siding, yard, spur, crossover
  if (typeof props.usage === 'string' && EXCLUDED_USAGE.has(props.usage)) return false;
  if (props['railway:traffic_mode'] === 'freight') return false;
  if (props.disused === 'yes' || props.abandoned === 'yes') return false;
  return true;
}

export async function readLineFeatures(path: string): Promise<LineFeature[]> {
  const out: LineFeature[] = [];
  const take = (f: unknown) => {
    const x = f as LineFeature;
    if (x?.geometry?.type === 'LineString' && isPassengerRail(x.properties ?? {})) out.push(x);
  };
  if (path.endsWith('.geojsonseq') || path.endsWith('.jsonl')) {
    const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    for await (const raw of rl) {
      const line = (raw.startsWith('\u001e') ? raw.slice(1) : raw).trim(); // RFC 8142 record separator
      if (line) take(JSON.parse(line));
    }
  } else {
    const fc = JSON.parse(readFileSync(path, 'utf8')) as { features?: unknown[] };
    for (const f of fc.features ?? []) take(f);
  }
  return out;
}

const toLL = ([lon, lat]: [number, number]): LatLon => ({ lat, lon });

/** Douglas-Peucker simplification with a tolerance in metres. */
export function simplify(coords: Array<[number, number]>, tolM = 10): Array<[number, number]> {
  if (coords.length <= 2) return coords;
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let worst = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distanceToSegmentM(toLL(coords[i]!), toLL(coords[a]!), toLL(coords[b]!));
      if (d > worst) {
        worst = d;
        idx = i;
      }
    }
    if (worst > tolM && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

const key = ([lon, lat]: [number, number]) => `${lon.toFixed(6)},${lat.toFixed(6)}`;

export class RailGraph {
  readonly nodes: Array<[number, number]> = [];
  private readonly ids = new Map<string, number>();
  readonly adj: Array<Array<{ to: number; w: number }>> = [];
  private grid = new Map<string, number[]>();

  node(c: [number, number]): number {
    const k = key(c);
    let id = this.ids.get(k);
    if (id === undefined) {
      id = this.nodes.length;
      this.ids.set(k, id);
      this.nodes.push(c);
      this.adj.push([]);
      const g = `${Math.floor(c[0] * 100)},${Math.floor(c[1] * 100)}`;
      (this.grid.get(g) ?? this.grid.set(g, []).get(g)!).push(id);
    }
    return id;
  }

  addLine(coords: Array<[number, number]>): void {
    for (let i = 1; i < coords.length; i++) {
      const a = this.node(coords[i - 1]!), b = this.node(coords[i]!);
      const w = distanceM(toLL(coords[i - 1]!), toLL(coords[i]!));
      this.adj[a]!.push({ to: b, w });
      this.adj[b]!.push({ to: a, w });
    }
  }

  /** Nearest graph node within maxM metres (grid cells of 0.01 degrees). */
  nearest(p: LatLon, maxM = 150): number | null {
    let best: number | null = null, bestD = maxM;
    const gx = Math.floor(p.lon * 100), gy = Math.floor(p.lat * 100);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const id of this.grid.get(`${gx + dx},${gy + dy}`) ?? []) {
          const d = distanceM(p, toLL(this.nodes[id]!));
          if (d <= bestD) {
            bestD = d;
            best = id;
          }
        }
    return best;
  }

  /** Dijkstra shortest path; returns node coordinates or null. */
  path(from: number, to: number, maxM = 400_000): Array<[number, number]> | null {
    const dist = new Map<number, number>([[from, 0]]);
    const prev = new Map<number, number>();
    const heap: Array<[number, number]> = [[0, from]];
    const push = (d: number, n: number) => {
      heap.push([d, n]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p]![0] <= heap[i]![0]) break;
        [heap[p], heap[i]] = [heap[i]!, heap[p]!];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0]!;
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l]![0] < heap[m]![0]) m = l;
          if (r < heap.length && heap[r]![0] < heap[m]![0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i]!, heap[m]!];
          i = m;
        }
      }
      return top;
    };
    while (heap.length) {
      const [d, n] = pop();
      if (n === to) break;
      if (d > (dist.get(n) ?? Infinity) || d > maxM) continue;
      for (const e of this.adj[n]!) {
        const nd = d + e.w;
        if (nd < (dist.get(e.to) ?? Infinity)) {
          dist.set(e.to, nd);
          prev.set(e.to, n);
          push(nd, e.to);
        }
      }
    }
    if (!dist.has(to)) return null;
    const out: Array<[number, number]> = [];
    for (let n: number | undefined = to; n !== undefined; n = prev.get(n)) out.push(this.nodes[n]!);
    return out.reverse();
  }
}

export interface BuildResult {
  lines: { type: 'FeatureCollection'; features: LineFeature[] };
  stations: { type: 'FeatureCollection'; features: unknown[] };
  snapped: number;
  unsnapped: string[];
  paths: number;
}

/** Build outputs from features + the local store; writes tiploc_path rows. */
export function buildGeometry(db: DatabaseSync, features: LineFeature[], opts: { toleranceM?: number; snapM?: number } = {}): BuildResult {
  const graph = new RailGraph();
  const simplified: LineFeature[] = [];
  for (const f of features) {
    graph.addLine(f.geometry.coordinates);
    simplified.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: simplify(f.geometry.coordinates, opts.toleranceM ?? 10) }, properties: {} });
  }
  type Row = { tiploc: string; name: string; crs: string | null; lat: number; lon: number; is_station: number };
  const locs = db.prepare('SELECT tiploc, name, crs, lat, lon, is_station FROM location WHERE lat IS NOT NULL').all() as Row[];
  const snap = new Map<string, number>();
  const unsnapped: string[] = [];
  for (const l of locs) {
    const n = graph.nearest({ lat: l.lat, lon: l.lon }, opts.snapM ?? 150);
    if (n === null) unsnapped.push(l.tiploc);
    else snap.set(l.tiploc, n);
  }
  const pairs = db
    .prepare(
      `SELECT DISTINCT a.tiploc AS f, b.tiploc AS t FROM schedule_location a
       JOIN schedule_location b ON b.schedule_id = a.schedule_id AND b.seq = a.seq + 1`,
    )
    .all() as Array<{ f: string; t: string }>;
  const ins = db.prepare('INSERT OR REPLACE INTO tiploc_path (from_tiploc, to_tiploc, coords) VALUES (?, ?, ?)');
  let paths = 0;
  db.exec('BEGIN');
  for (const { f, t } of pairs) {
    const a = snap.get(f), b = snap.get(t);
    if (a === undefined || b === undefined) continue;
    const p = graph.path(a, b);
    if (!p) continue;
    ins.run(f, t, JSON.stringify(simplify(p, 5).map(([lon, lat]) => [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5])));
    paths++;
  }
  db.exec('COMMIT');
  return {
    lines: { type: 'FeatureCollection', features: simplified },
    stations: {
      type: 'FeatureCollection',
      features: locs
        .filter((l) => l.is_station === 1)
        .map((l) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [l.lon, l.lat] }, properties: { tiploc: l.tiploc, name: l.name, crs: l.crs } })),
    },
    snapped: snap.size,
    unsnapped,
    paths,
  };
}

/** Read cached paths (used by the worker for interpolation along real track). */
export class PathCache {
  private readonly db: DatabaseSync;
  private cache = new Map<string, LatLon[] | null>();
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  get(from: string, to: string): LatLon[] | undefined {
    const k = `${from}|${to}`;
    if (!this.cache.has(k)) {
      const r = this.db.prepare('SELECT coords FROM tiploc_path WHERE from_tiploc = ? AND to_tiploc = ?').get(from, to) as { coords: string } | undefined;
      this.cache.set(k, r ? (JSON.parse(r.coords) as Array<[number, number]>).map(([lon, lat]) => ({ lat, lon })) : null);
    }
    return this.cache.get(k) ?? undefined;
  }
}
