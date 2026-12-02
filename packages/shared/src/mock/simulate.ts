/**
 * Deterministic train simulation for demo mode.
 *
 * For each pattern instance we derive a "truth" (what the train really does:
 * scheduled time + a seeded delay profile) and then only reveal what the feeds
 * would have told us by `now`: TRUST reports arrive 20-80 s after the event,
 * TD berth steps are near-instant but only in TD-mapped areas, a reporting gap
 * hides later reports, and cancellations stop the service. The real position
 * engine then places the train from those observations, exactly as the worker
 * would.
 *
 * Same inputs (pattern, instance number, now) always give the same output, so
 * the stateless API on Vercel and tests agree without any stored state.
 */
import { distanceM } from '../geo.ts';
import { computePlacement, currentDelayMin, type EngineCall, type TdFix } from '../position.ts';
import { displayState } from '../staleness.ts';
import { plannedClass } from '../stock.ts';
import { londonParts, MIN } from '../time.ts';
import type { CallView, Place, ServiceCard, ServiceStatus, TrainView } from '../types.ts';
import { MOCK_PATTERNS, type CallSpec, type MockPattern } from './patterns.ts';
import { mockStation, type MockStation } from './stations.ts';

/** Seeded hash -> [0, 1). */
export function rand01(...parts: Array<string | number>): number {
  let h = 2166136261;
  const s = parts.join('|');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export interface MockCall {
  st: MockStation;
  pass: boolean;
  isPublic: boolean;
  schedArr: number;
  schedDep: number;
  truthArr: number;
  truthDep: number;
  /** TRUST report lag for this call, ms */
  lag: number;
  platform?: string;
}

export interface MockInstance {
  pattern: MockPattern;
  n: number;
  uid: string;
  serviceId: string;
  runDate: string;
  headcode: string;
  departAt: number;
  calls: MockCall[];
  cancel?: { atIndex: number; reportedAt: number };
  staleAfterIndex?: number;
}

export const ACTIVATION_LEAD = 30 * MIN;

function durationMin(p: MockPattern): number {
  const last = p.calls[p.calls.length - 1]!;
  return last.length === 3 ? last[2] : last[1];
}

/** Seeded delay profile: mostly on time, some a few minutes late, a few badly late. */
function delayProfile(p: MockPattern, n: number, count: number): number[] {
  const r = rand01(p.id, n, 'delay');
  const base = r < 0.55 ? 0 : r < 0.85 ? 1 + rand01(p.id, n, 'small') * 5 : 7 + rand01(p.id, n, 'big') * 14;
  const start = Math.floor(rand01(p.id, n, 'start') * Math.max(1, count - 1));
  return Array.from({ length: count }, (_, i) => {
    if (i < start || base === 0) return rand01(p.id, n, i, 'jitter') * 0.6;
    // delay builds up over a few timing points rather than in one jump
    return base * Math.min(1, (i - start + 1) / 4) + rand01(p.id, n, i, 'jitter') * 0.8;
  });
}

/**
 * Real TRUST has many automatic reporting points between stations. The demo
 * routes list only stations and a few junctions, so long gaps get synthetic
 * timing points (every ~6 min, on the straight line) so normal running does not
 * look stale.
 */
const TIMING_POINT_EVERY = 6;
const expandedCache = new Map<string, Array<{ spec: CallSpec; st: MockStation }>>();
export function expandedCalls(p: MockPattern): Array<{ spec: CallSpec; st: MockStation }> {
  const hit = expandedCache.get(p.id);
  if (hit) return hit;
  const out: Array<{ spec: CallSpec; st: MockStation }> = [];
  p.calls.forEach((spec, i) => {
    const st = mockStation(spec[0]);
    if (i > 0) {
      const prev = p.calls[i - 1]!;
      const t0 = prev.length === 3 ? prev[2] : prev[1];
      const t1 = spec[1];
      const k = Math.floor((t1 - t0) / TIMING_POINT_EVERY);
      const a = mockStation(prev[0]);
      for (let j = 1; j <= k && t1 - t0 > 8; j++) {
        const f = j / (k + 1);
        out.push({
          spec: [`${a.tiploc}-${st.tiploc}-${j}`, Math.round(t0 + f * (t1 - t0))],
          st: {
            tiploc: `${a.tiploc}-${st.tiploc}-${j}`,
            name: `timing point between ${a.name} and ${st.name}`,
            lat: a.lat + f * (st.lat - a.lat),
            lon: a.lon + f * (st.lon - a.lon),
            isStation: false,
          },
        });
      }
    }
    out.push({ spec, st });
  });
  expandedCache.set(p.id, out);
  return out;
}

export function buildInstance(p: MockPattern, n: number): MockInstance {
  const departAt = (n * p.headway + p.offset) * MIN;
  const expanded = expandedCalls(p);
  const delays = delayProfile(p, n, expanded.length);
  const calls: MockCall[] = expanded.map(({ spec, st }, i) => {
    const pass = spec.length === 2;
    const arrMin = spec[1];
    const depMin = spec.length === 3 ? spec[2] : spec[1];
    const schedArr = departAt + arrMin * MIN;
    const schedDep = departAt + depMin * MIN;
    const d = delays[i]! * MIN;
    const truthArr = schedArr + d;
    const truthDep = Math.max(schedDep + d, truthArr + (pass ? 0 : 0.5 * MIN));
    return {
      st,
      pass,
      isPublic: !pass && st.isStation,
      schedArr,
      schedDep,
      truthArr: i === 0 ? truthDep : truthArr,
      truthDep,
      lag: (20 + rand01(p.id, n, i, 'lag') * 60) * 1000,
      platform: pass ? undefined : String(1 + Math.floor(rand01(p.id, st.tiploc, 'plat') * 6)),
    };
  });
  const uid = `${p.uid}${String(((n % 10000) + 10000) % 10000).padStart(4, '0')}`;
  const runDate = londonParts(departAt).date;
  const inst: MockInstance = {
    pattern: p,
    n,
    uid,
    serviceId: `${uid}:${runDate}`,
    runDate,
    headcode: `${p.headcode}${String(10 + (((n % 80) + 80) % 80)).padStart(2, '0')}`,
    departAt,
    calls,
  };
  const expandedIndex = (patternIdx: number) => expanded.findIndex((e) => e.spec === p.calls[patternIdx]);
  if (p.cancel && ((n % p.cancel.every) + p.cancel.every) % p.cancel.every === 0) {
    const k = expandedIndex(p.cancel.atIndex);
    inst.cancel = { atIndex: k, reportedAt: k === 0 ? departAt - 20 * MIN : calls[k]!.truthArr + MIN };
  }
  if (p.staleAfterIndex !== undefined) inst.staleAfterIndex = expandedIndex(p.staleAfterIndex);
  return inst;
}

export interface Observation {
  calls: EngineCall[];
  status: ServiceStatus;
  td: TdFix | null;
}

/** What the feeds have told us about this instance by `now`. */
export function observe(inst: MockInstance, now: number): Observation {
  const lastIdx = inst.calls.length - 1;
  const cancelIdx = inst.cancel?.atIndex;
  const stopIdx = Math.min(inst.staleAfterIndex ?? lastIdx, cancelIdx ?? lastIdx);
  const calls: EngineCall[] = inst.calls.map((c, i) => {
    const e: EngineCall = {
      tiploc: c.st.tiploc,
      name: c.st.name,
      crs: c.st.crs,
      lat: c.st.lat,
      lon: c.st.lon,
      isPublic: c.isPublic,
      schedArr: i === 0 ? undefined : c.schedArr,
      schedDep: i === lastIdx ? undefined : c.schedDep,
      platform: c.platform,
      // cancelled from the origin: every call; en route at k: it still reaches k, later calls are cancelled
      cancelled: cancelIdx !== undefined && (cancelIdx === 0 || i > cancelIdx),
    };
    if (i > stopIdx) return e;
    const visible = (t: number) => t + c.lag <= now;
    if (i > 0 && visible(c.truthArr)) e.actArr = c.truthArr;
    const departs = i < lastIdx && !(cancelIdx !== undefined && i >= cancelIdx);
    if (departs && visible(c.truthDep)) e.actDep = c.truthDep;
    return e;
  });

  let status: ServiceStatus = 'scheduled';
  if (now >= inst.departAt - ACTIVATION_LEAD) status = 'activated';
  if (calls.some((c) => c.actDep !== undefined || c.actArr !== undefined)) status = 'running';
  if (calls[lastIdx]!.actArr !== undefined) status = 'terminated';
  if (inst.cancel && now >= inst.cancel.reportedAt) status = 'cancelled';

  return { calls, status, td: inst.pattern.tdLive && status === 'running' ? tdFix(inst, now) : null };
}

/** Latest TD berth step for a TD-covered train: its true position, quantised to ~1.2 km berths. */
function tdFix(inst: MockInstance, now: number): TdFix | null {
  if (inst.staleAfterIndex !== undefined) return null;
  const calls = inst.calls;
  const end = inst.cancel ? inst.cancel.atIndex : calls.length - 1;
  for (let i = 0; i <= end; i++) {
    const c = calls[i]!;
    if (now < c.truthArr) return null;
    if (now < c.truthDep || i === end) {
      if (i === end) return null; // arrived at destination / cancellation point
      return c.pass ? null : { at: c.truthArr, callIndex: i, fraction: 0, atStation: true };
    }
    const next = calls[i + 1]!;
    if (now < next.truthArr) {
      const seg = next.truthArr - c.truthDep;
      const f = seg <= 0 ? 0 : (now - c.truthDep) / seg;
      const berths = Math.max(1, Math.round(distanceM(c.st, next.st) / 1200));
      const k = Math.floor(f * berths);
      return { at: c.truthDep + (k / berths) * seg, callIndex: i, fraction: k / berths };
    }
  }
  return null;
}

function place(c: MockCall): Place {
  return { tiploc: c.st.tiploc, name: c.st.name, crs: c.st.crs };
}

export function trainView(inst: MockInstance, now: number): TrainView | null {
  const obs = observe(inst, now);
  const p = computePlacement({ calls: obs.calls, status: obs.status, now, td: obs.td });
  if (!p) return null;
  const state = displayState(p.observedAt, obs.status, now);
  if (state === 'removed') return null;
  return {
    serviceId: inst.serviceId,
    headcode: inst.headcode,
    operator: inst.pattern.operator,
    origin: place(inst.calls[0]!),
    destination: place(inst.calls[inst.calls.length - 1]!),
    lat: Math.round(p.lat * 1e5) / 1e5,
    lon: Math.round(p.lon * 1e5) / 1e5,
    bearing: p.bearing,
    method: p.method,
    label: p.label,
    observedAt: p.observedAt,
    positionText: p.positionText,
    delayMin: p.delayMin,
    status: obs.status,
    state,
    ...stockOf(inst),
  };
}

/** The pattern's planned stock as the card and the map carry it. */
function stockOf(inst: MockInstance): { powerType: string; plannedClass?: string } {
  const { powerType, timingLoad } = inst.pattern.stock;
  const cls = plannedClass(powerType, timingLoad);
  return cls ? { powerType, plannedClass: cls } : { powerType };
}

/** Instances whose departure lies in [from, to] (ms). */
export function instancesDepartingBetween(from: number, to: number, patterns = MOCK_PATTERNS): MockInstance[] {
  const out: MockInstance[] = [];
  for (const p of patterns) {
    const nFrom = Math.ceil((from / MIN - p.offset) / p.headway);
    const nTo = Math.floor((to / MIN - p.offset) / p.headway);
    for (let n = nFrom; n <= nTo; n++) out.push(buildInstance(p, n));
  }
  return out;
}

/** Instances that might be on the map at `now`. */
export function activeInstances(now: number, patterns = MOCK_PATTERNS): MockInstance[] {
  const out: MockInstance[] = [];
  for (const p of patterns) {
    const span = (durationMin(p) + 60) * MIN;
    out.push(...instancesDepartingBetween(now - span, now + ACTIVATION_LEAD, [p]));
  }
  return out;
}

export function mockTrains(now: number): TrainView[] {
  return activeInstances(now)
    .map((i) => trainView(i, now))
    .filter((t): t is TrainView => t !== null);
}

/** Rebuild an instance from its service id (stateless lookup). */
export function instanceFromServiceId(serviceId: string): MockInstance | null {
  const m = /^([A-Z]\d)(\d{4}):(\d{4}-\d{2}-\d{2})$/.exec(serviceId);
  if (!m) return null;
  const p = MOCK_PATTERNS.find((x) => x.uid === m[1]);
  if (!p) return null;
  const mod = Number(m[2]);
  const dayStart = Date.parse(`${m[3]}T00:00:00Z`) / MIN;
  const n0 = Math.round((dayStart - p.offset) / p.headway);
  for (let n = n0 - 200; n <= n0 + 200; n++) {
    if (((n % 10000) + 10000) % 10000 !== mod) continue;
    const inst = buildInstance(p, n);
    if (inst.runDate === m[3]) return inst;
  }
  return null;
}

export function mockServiceCard(inst: MockInstance, now: number): ServiceCard {
  const obs = observe(inst, now);
  const delay = currentDelayMin(obs.calls);
  const d = (delay ?? 0) * MIN;
  const lastIdx = inst.calls.length - 1;
  const calls: CallView[] = [];
  obs.calls.forEach((c, i) => {
    if (!c.isPublic && i !== 0 && i !== lastIdx) return;
    const passed = c.actDep !== undefined || (i === lastIdx && c.actArr !== undefined);
    calls.push({
      tiploc: c.tiploc,
      name: c.name,
      crs: c.crs,
      platform: c.platform,
      isPublic: c.isPublic,
      schedArr: c.schedArr,
      schedDep: c.schedDep,
      actArr: c.actArr,
      actDep: c.actDep,
      expArr: c.cancelled || c.actArr !== undefined || c.schedArr === undefined ? undefined : c.schedArr + d,
      expDep: c.cancelled || c.actDep !== undefined || c.schedDep === undefined ? undefined : c.schedDep + d,
      cancelled: Boolean(c.cancelled),
      passed,
    });
  });
  const dest = inst.calls[lastIdx]!;
  const card: ServiceCard = {
    serviceId: inst.serviceId,
    headcode: inst.headcode,
    operator: inst.pattern.operator,
    // as the mock feed's schedules (apps/worker/src/mock/feed.ts)
    category: inst.pattern.atoc === 'SW' || inst.pattern.atoc === 'SR' ? 'OO' : 'XX',
    ...stockOf(inst),
    origin: place(inst.calls[0]!),
    destination: place(dest),
    status: obs.status,
    delayMin: delay,
    calls,
    position: trainView(inst, now),
    destSchedArr: dest.schedArr,
    demo: true,
  };
  if (inst.cancel && obs.status === 'cancelled') {
    card.cancelledAt = place(inst.calls[inst.cancel.atIndex]!);
    card.endedAt = inst.cancel.reportedAt;
    card.endedReason = 'cancelled';
  } else if (obs.status === 'terminated') {
    card.endedAt = obs.calls[lastIdx]!.actArr;
    card.endedReason = 'arrived';
  }
  return card;
}
