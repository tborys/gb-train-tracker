/**
 * Data sources for the web API.
 *  - mock (default; Vercel demo): computed from the demo timetable + current time.
 *    No database, no filesystem, no background process.
 *  - sqlite (local only, DATA_MODE=sqlite): reads the worker's local SQLite file.
 *  - supabase (DATA_MODE=supabase): calls the read RPCs over HTTPS with the anon key.
 */
import { tileKey, type DataMode, type ServiceCard, type Snapshot, type StationInfo } from '@gbtt/shared';
import {
  demoHighlights,
  mockCard,
  mockDepartures,
  mockSearch,
  mockSnapshot,
  mockStations,
  type DemoHighlight,
  type DepartureRow,
  type TrainSearchHit,
} from '@gbtt/shared/mock';
import { mockJourneys } from './mock-journeys.ts';

export interface DataSource {
  mode: DataMode;
  /** trains on the map; `tiles` limits them to those z8 tiles */
  snapshot(now: number, tiles?: readonly string[]): Promise<Snapshot>;
  stations(): Promise<StationInfo[]>;
  card(serviceId: string, now: number): Promise<ServiceCard | null>;
  search(q: string, now: number): Promise<{ stations: StationInfo[]; trains: TrainSearchHit[] }>;
  departures(crs: string, now: number): Promise<DepartureRow[]>;
  /** services calling at `fromCrs` and later at `toCrs`, leaving from `departAfter` (default: about now) */
  journeys(fromCrs: string, toCrs: string, departAfter: number | null, now: number): Promise<TrainSearchHit[]>;
  /** as `journeys`, from any of `fromCrs` to any of `toCrs` (at most MAX_PLACE_CRS each): "London to Sunningdale" */
  journeysAny(fromCrs: readonly string[], toCrs: readonly string[], departAfter: number | null, now: number): Promise<TrainSearchHit[]>;
  highlights(now: number): Promise<DemoHighlight[]>;
}

/** Stations per side of a journey search; the search_journeys_any RPC refuses more. */
export const MAX_PLACE_CRS = 20;
/** Rows a journey search returns, as search_journeys. */
const JOURNEY_LIMIT = 10;

/**
 * journeysAny from one `journeys` call per pair, for sources without a
 * many-station query: each service once, from its first matching departure.
 */
export async function journeysByPair(
  src: Pick<DataSource, 'journeys'>,
  fromCrs: readonly string[],
  toCrs: readonly string[],
  departAfter: number | null,
  now: number,
): Promise<TrainSearchHit[]> {
  const pairs = fromCrs.flatMap((f) => toCrs.filter((t) => t !== f).map((t) => [f, t] as const));
  const lists = await Promise.all(pairs.map(([f, t]) => src.journeys(f, t, departAfter, now)));
  const first = new Map<string, TrainSearchHit>();
  for (const h of lists.flat()) {
    const seen = first.get(h.serviceId);
    if (!seen || h.departs < seen.departs) first.set(h.serviceId, h);
  }
  return [...first.values()].sort((a, b) => a.departs - b.departs || a.serviceId.localeCompare(b.serviceId)).slice(0, JOURNEY_LIMIT);
}

/** For sources that cannot filter by tile themselves. */
export function inTiles(snapshot: Snapshot, tiles?: readonly string[]): Snapshot {
  if (!tiles) return snapshot;
  const want = new Set(tiles);
  return { ...snapshot, trains: snapshot.trains.filter((t) => want.has(tileKey(t.lat, t.lon))) };
}

export const mockSource: DataSource = {
  mode: 'mock',
  snapshot: async (now, tiles) => inTiles(mockSnapshot(now), tiles),
  stations: async () => mockStations(),
  card: async (id, now) => mockCard(id, now),
  search: async (q, now) => mockSearch(q, now),
  departures: async (crs, now) => mockDepartures(crs, now),
  journeys: async (from, to, after, now) => mockJourneys(from, to, after, now),
  journeysAny: async (froms, tos, after, now) =>
    journeysByPair({ journeys: async (f, t) => mockJourneys(f, t, after, now) }, froms, tos, after, now),
  highlights: async (now) => demoHighlights(now),
};

export function dataMode(env: Record<string, string | undefined> = process.env): DataMode {
  const m = (env.DATA_MODE ?? '').toLowerCase();
  if (m === 'supabase') return 'supabase';
  return m === 'sqlite' || m === 'live' ? 'sqlite' : 'mock';
}

let real: Promise<DataSource> | null = null;

export async function getSource(): Promise<DataSource> {
  const mode = dataMode();
  if (mode === 'mock') return mockSource;
  // Loaded lazily so the mock path (and Vercel) never touches node:sqlite.
  real ??=
    mode === 'supabase'
      ? import('./supabase-source.ts').then((m) => m.supabaseSourceFromEnv(process.env))
      : import('./sqlite-source.ts').then((m) => m.openSqliteSource(process.env.GBTT_DB_PATH ?? '../../data/gbtt.sqlite'));
  return real;
}
