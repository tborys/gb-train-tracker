/**
 * Search box input. Plain text finds stations and headcodes; "A to B", with
 * an optional "at HH:MM" (London time, today), finds journeys (SEARCH-2).
 */
import { londonParts, londonToUtc } from '@gbtt/shared';
import type { StationInfo } from '@gbtt/shared';
import { MAX_PLACE_CRS, type DataSource } from './source.ts';

export interface JourneyQuery {
  from: string;
  to: string;
  /** minutes after London midnight, or null for "now" */
  at: number | null;
}

export function parseJourneyQuery(q: string): JourneyQuery | null {
  const m = /^(?:from\s+)?(.+?)\s+(?:to|->|→)\s+(.+?)(?:\s+(?:at\s+)?(\d{1,2})[:.]?(\d{2}))?$/i.exec(q.trim());
  if (!m) return null;
  const at = m[3] === undefined ? null : Number(m[3]) * 60 + Number(m[4]);
  if (at !== null && (Number(m[3]) > 23 || Number(m[4]) > 59)) return null;
  return { from: m[1]!.trim(), to: m[2]!.trim(), at };
}

/** Station matches tried per side of "A to B"; at most this squared journey lookups. */
const CANDIDATES = 3;
/** How long a source's station list is reused to expand place names. */
const STATIONS_TTL = 60 * 60 * 1000;

const stationLists = new WeakMap<DataSource, { at: number; list: Promise<StationInfo[]> }>();

function stationList(src: DataSource, now: number): Promise<StationInfo[]> {
  const hit = stationLists.get(src);
  if (hit && now - hit.at < STATIONS_TTL) return hit.list;
  const list = src.stations().catch(() => {
    stationLists.delete(src);
    return [];
  });
  stationLists.set(src, { at: now, list });
  return list;
}

const lower = (s: string) => s.trim().toLowerCase();

/**
 * One side of "A to B": either a place, a single word that several stations'
 * names start with and no station is called ("London": every London terminal),
 * searched all at once; or the best few station matches, tried in rank order.
 */
async function side(src: DataSource, text: string, now: number): Promise<string[][]> {
  const found = (await src.search(text, now)).stations;
  const ranked = [...new Set(found.flatMap((s) => (s.crs ? [s.crs] : [])))].slice(0, CANDIDATES).map((c) => [c]);
  const word = lower(text);
  if (!/^\p{L}{2,}$/u.test(word)) return ranked;
  // the search results tell cheaply whether it can be a place; the full list says which stations
  const startsWith = (s: StationInfo) => lower(s.name).startsWith(`${word} `);
  if (found.some((s) => lower(s.name) === word) || found.filter(startsWith).length < 2) return ranked;
  const all = await stationList(src, now);
  if (all.some((s) => lower(s.name) === word)) return ranked;
  const place = [...new Set(all.filter(startsWith).sort((a, b) => a.name.localeCompare(b.name)).flatMap((s) => (s.crs ? [s.crs] : [])))];
  return place.length >= 2 ? [place.slice(0, MAX_PLACE_CRS)] : ranked;
}

export async function runSearch(src: DataSource, q: string, now: number) {
  const j = parseJourneyQuery(q);
  if (j) {
    // "waterloo" ranks Waterloo (Merseyside) above London Waterloo, so take the
    // top few stations per side and use the first pair, best ranks first, with trains.
    const [froms, tos] = await Promise.all([side(src, j.from, now), side(src, j.to, now)]);
    const pairs = froms
      .flatMap((from, a) => tos.map((to, b) => ({ from, to: to.filter((c) => !from.includes(c)), rank: a + b })))
      .filter((p) => p.to.length > 0)
      .sort((x, y) => x.rank - y.rank);
    const after = j.at === null ? null : londonToUtc(londonParts(now).date, j.at);
    for (const { from, to } of pairs) {
      const trains = from.length === 1 && to.length === 1 ? await src.journeys(from[0]!, to[0]!, after, now) : await src.journeysAny(from, to, after, now);
      if (trains.length > 0) return { stations: [], trains };
    }
  }
  return src.search(q, now);
}
