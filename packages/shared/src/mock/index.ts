/** Demo data source: everything the web API needs, computed from (timetable, now). */
import { isPaused } from '../staleness.ts';
import { MIN } from '../time.ts';
import type { Snapshot, StationInfo } from '../types.ts';
import { MOCK_STATIONS } from './stations.ts';
import {
  activeInstances,
  instanceFromServiceId,
  instancesDepartingBetween,
  mockServiceCard,
  observe,
  trainView,
  type MockInstance,
} from './simulate.ts';

export * from './patterns.ts';
export * from './stations.ts';
export * from './simulate.ts';

export function mockSnapshot(now: number): Snapshot {
  const trains = activeInstances(now)
    .map((i) => trainView(i, now))
    .filter((t) => t !== null);
  const stats: Record<string, number> = { trains: trains.length };
  for (const t of trains) stats[t.method] = (stats[t.method] ?? 0) + 1;
  return { mode: 'mock', demo: true, generatedAt: now, heartbeatAt: now, paused: isPaused(now, now), trains, stats };
}

export function mockStations(): StationInfo[] {
  return [...MOCK_STATIONS.values()]
    .filter((s) => s.isStation)
    .map(({ tiploc, name, crs, lat, lon }) => ({ tiploc, name, crs, lat, lon }));
}

export function mockCard(serviceId: string, now: number) {
  const inst = instanceFromServiceId(serviceId);
  return inst ? mockServiceCard(inst, now) : null;
}

export interface TrainSearchHit {
  serviceId: string;
  headcode: string;
  operator: string;
  origin: string;
  destination: string;
  departs: number;
  status: string;
  /** the stop a part cancelled train was cut short at (absent when it runs, or never left, its origin) */
  cutShortAt?: string;
}

export interface DepartureRow {
  serviceId: string;
  headcode: string;
  operator: string;
  destination: string;
  schedDep: number;
  expDep?: number;
  platform?: string;
  cancelled: boolean;
  /** Darwin says "Delayed" with no estimate */
  delayed?: boolean;
  /** the booked platform, when Darwin moved the train to `platform` */
  bookedPlatform?: string;
  /** the expected time is Darwin's (National Rail) rather than scheduled + delay */
  darwin?: boolean;
  /** Darwin's cancellation reason text */
  reason?: string;
}

function hit(inst: MockInstance, now: number): TrainSearchHit {
  const status = observe(inst, now).status;
  const cutShort = inst.cancel && inst.cancel.atIndex > 0 && status === 'cancelled' ? inst.calls[inst.cancel.atIndex]!.st.name : undefined;
  return {
    serviceId: inst.serviceId,
    headcode: inst.headcode,
    operator: inst.pattern.operator,
    origin: inst.calls[0]!.st.name,
    destination: inst.calls[inst.calls.length - 1]!.st.name,
    departs: inst.departAt,
    status,
    ...(cutShort ? { cutShortAt: cutShort } : {}),
  };
}

/** Station by name or CRS, train by headcode (demo data). */
export function mockSearch(q: string, now: number): { stations: StationInfo[]; trains: TrainSearchHit[] } {
  const query = q.trim().toLowerCase();
  if (query.length < 2) return { stations: [], trains: [] };
  const stations = mockStations()
    .filter((s) => s.crs?.toLowerCase() === query || s.name.toLowerCase().includes(query))
    .sort((a, b) => Number(b.crs?.toLowerCase() === query) - Number(a.crs?.toLowerCase() === query) || a.name.localeCompare(b.name))
    .slice(0, 8);
  const trains = /^\d[a-z]\d{0,2}$/i.test(query)
    ? instancesDepartingBetween(now - 6 * 60 * MIN, now + 2 * 60 * MIN)
        .filter((i) => i.headcode.toLowerCase().startsWith(query))
        .sort((a, b) => Math.abs(a.departAt - now) - Math.abs(b.departAt - now))
        .slice(0, 10)
        .map((i) => hit(i, now))
    : [];
  return { stations, trains };
}

/** Next departures (public stops) from a station in the coming 90 minutes. */
export function mockDepartures(crs: string, now: number): DepartureRow[] {
  const rows: DepartureRow[] = [];
  const longest = 6 * 60 * MIN; // longest demo journey is 5 h
  for (const inst of instancesDepartingBetween(now - longest, now + 90 * MIN)) {
    const idx = inst.calls.findIndex((c) => c.st.crs === crs && c.isPublic);
    if (idx < 0 || idx === inst.calls.length - 1) continue;
    const c = inst.calls[idx]!;
    if (c.schedDep < now - 5 * MIN || c.schedDep > now + 90 * MIN) continue;
    const card = mockServiceCard(inst, now);
    const cv = card.calls.find((x) => x.tiploc === c.st.tiploc);
    if (cv?.actDep !== undefined) continue; // already gone
    rows.push({
      serviceId: inst.serviceId,
      headcode: inst.headcode,
      operator: inst.pattern.operator,
      destination: card.destination.name,
      schedDep: c.schedDep,
      expDep: cv?.expDep,
      platform: c.platform,
      cancelled: Boolean(cv?.cancelled) || card.status === 'cancelled',
    });
  }
  return rows.sort((a, b) => a.schedDep - b.schedDep).slice(0, 15);
}

export interface DemoHighlight {
  kind: 'live' | 'delayed' | 'stale' | 'cancelled' | 'estimated';
  serviceId: string;
  text: string;
}

/** A few interesting trains right now, for the "demo guide" panel. */
export function demoHighlights(now: number): DemoHighlight[] {
  const out: DemoHighlight[] = [];
  const views = activeInstances(now)
    .map((i) => ({ i, v: trainView(i, now) }))
    .filter((x) => x.v !== null);
  const live = views.find((x) => x.v!.label === 'live');
  if (live) out.push({ kind: 'live', serviceId: live.i.serviceId, text: `${live.v!.headcode} ${live.v!.origin.name} → ${live.v!.destination.name}: live TD position` });
  const est = views.find((x) => x.v!.label === 'estimated' && x.v!.state === 'normal' && x.i.pattern.atoc !== 'SW');
  if (est) out.push({ kind: 'estimated', serviceId: est.i.serviceId, text: `${est.v!.headcode} ${est.v!.origin.name} → ${est.v!.destination.name}: estimated between reports` });
  const delayed = [...views].sort((a, b) => (b.v!.delayMin ?? 0) - (a.v!.delayMin ?? 0))[0];
  if (delayed && (delayed.v!.delayMin ?? 0) >= 5)
    out.push({ kind: 'delayed', serviceId: delayed.i.serviceId, text: `${delayed.v!.headcode} running ${delayed.v!.delayMin} min late` });
  const stale = views.find((x) => x.v!.state === 'faded');
  if (stale) out.push({ kind: 'stale', serviceId: stale.i.serviceId, text: `${stale.v!.headcode} ${stale.v!.origin.name} → ${stale.v!.destination.name}: no reports, faded` });
  const cancelled = instancesDepartingBetween(now - 3 * 60 * MIN, now + 30 * MIN)
    .filter((i) => i.cancel && observe(i, now).status === 'cancelled')
    .sort((a, b) => b.departAt - a.departAt)[0];
  if (cancelled) {
    const at = cancelled.calls[cancelled.cancel!.atIndex]!.st.name;
    out.push({ kind: 'cancelled', serviceId: cancelled.serviceId, text: `${cancelled.headcode} ${cancelled.calls[0]!.st.name} → ${cancelled.calls[cancelled.calls.length - 1]!.st.name}: cancelled ${cancelled.cancel!.atIndex === 0 ? 'before departure' : `at ${at}`}` });
  }
  return out;
}
