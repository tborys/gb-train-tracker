/**
 * Position engine (design §4.2). Pure function: given a service's calls with
 * scheduled and REPORTED actual times, Darwin's forecasts when known, the
 * latest matched TD berth step and "now", decide where the marker goes, how it is labelled and what it says.
 *
 * Used by the worker (live and mock replay) and by the stateless mock API.
 */
import { alongPolyline, type LatLon } from './geo.ts';
import { labelFor, TD_LIVE_MAX_AGE } from './staleness.ts';
import { MIN } from './time.ts';
import type { PositionMethod, ServiceStatus, TrackSegment } from './types.ts';

export const INTERP_CLAMP = 0.9;
export const HOLD_AFTER_OVERDUE = 3 * MIN;
/**
 * A Darwin forecast is used only when the run time it implies is within these
 * multiples of the scheduled one. Outside them it contradicts the TRUST report
 * it should follow (an estimate from before the departure, a different call),
 * and TRUST interpolation is safer.
 */
export const DARWIN_SCALE_MIN = 0.5;
export const DARWIN_SCALE_MAX = 4;

export interface EngineCall extends LatLon {
  tiploc: string;
  name: string;
  crs?: string;
  isPublic: boolean;
  /** scheduled times, ms epoch; a passing point has schedArr === schedDep */
  schedArr?: number;
  schedDep?: number;
  /** reported actual times (TRUST), ms epoch */
  actArr?: number;
  actDep?: number;
  cancelled?: boolean;
  platform?: string;
  /** Darwin (National Rail) arrival at this call, ms epoch: actual if Darwin has one, else its forecast (milestone 3) */
  darwinArr?: number;
  /** Darwin departure, actual or forecast */
  darwinDep?: number;
  /** Darwin says "Delayed": late, with no usable estimate */
  darwinDelayed?: boolean;
}

export interface TdFix {
  /** time of the berth step */
  at: number;
  /** train is between calls[callIndex] and calls[callIndex+1] ... */
  callIndex: number;
  /** ... at this fraction of the way (0 = at the call) */
  fraction: number;
  /** berth is a platform berth at calls[callIndex] */
  atStation?: boolean;
}

export interface EngineInput {
  calls: readonly EngineCall[];
  status: ServiceStatus;
  now: number;
  td?: TdFix | null;
  /** optional geometry between consecutive calls (index i = path from call i to i+1) */
  paths?: ReadonlyArray<readonly LatLon[] | undefined>;
}

export interface Placement {
  lat: number;
  lon: number;
  bearing: number;
  method: PositionMethod;
  label: 'live' | 'estimated';
  observedAt: number;
  positionText: string;
  fromIndex: number;
  toIndex: number;
  held: boolean;
  /** delay in minutes at the last report, if known */
  delayMin: number | null;
  /** trust_interp and darwin_interp: the run time from calls[fromIndex] to calls[toIndex] the interpolation uses */
  runMs?: number;
}

/** The segment a train is on, or undefined without both ends; a run time is floored at 30 s like the engine's. */
export function trackSegment(from: string | null | undefined, to: string | null | undefined, runMs?: number | null): TrackSegment | undefined {
  if (!from || !to) return undefined;
  return runMs == null || !Number.isFinite(runMs) ? { from, to } : { from, to, runMs: Math.max(MIN / 2, runMs) };
}

interface LastEvent {
  index: number;
  kind: 'arr' | 'dep';
  at: number;
}

export function lastReported(calls: readonly EngineCall[]): LastEvent | null {
  let best: LastEvent | null = null;
  for (let index = 0; index < calls.length; index++) {
    const c = calls[index]!;
    if (c.actArr !== undefined && (!best || c.actArr >= best.at)) best = { index, kind: 'arr', at: c.actArr };
    if (c.actDep !== undefined && (!best || c.actDep >= best.at)) best = { index, kind: 'dep', at: c.actDep };
  }
  return best;
}

export function delayAt(c: EngineCall, kind: 'arr' | 'dep'): number | null {
  if (kind === 'dep' && c.actDep !== undefined && c.schedDep !== undefined) return (c.actDep - c.schedDep) / MIN;
  if (kind === 'arr' && c.actArr !== undefined && (c.schedArr ?? c.schedDep) !== undefined)
    return (c.actArr - (c.schedArr ?? c.schedDep)!) / MIN;
  return null;
}

/** Current delay in whole minutes from the latest report (negative = early). */
export function currentDelayMin(calls: readonly EngineCall[]): number | null {
  const ev = lastReported(calls);
  if (!ev) return null;
  const d = delayAt(calls[ev.index]!, ev.kind);
  return d === null ? null : Math.round(d);
}

function prevPublic(calls: readonly EngineCall[], i: number): EngineCall | undefined {
  for (let k = i; k >= 0; k--) if (calls[k]!.isPublic) return calls[k];
  return calls[0];
}
function nextPublic(calls: readonly EngineCall[], i: number): EngineCall | undefined {
  for (let k = i; k < calls.length; k++) if (calls[k]!.isPublic) return calls[k];
  return calls[calls.length - 1];
}

export function betweenText(calls: readonly EngineCall[], from: number, to: number): string {
  const a = prevPublic(calls, from);
  const b = nextPublic(calls, to);
  if (!a || !b || a === b) return `Near ${(a ?? b)?.name ?? 'unknown location'}`;
  return `Between ${a.name} and ${b.name}`;
}

function segmentPoint(input: EngineInput, i: number, f: number) {
  const a = input.calls[i]!;
  const b = input.calls[Math.min(i + 1, input.calls.length - 1)]!;
  const path = input.paths?.[i];
  const pts = path && path.length >= 2 ? path : [a, b];
  return alongPolyline(pts, f);
}

/** Bearing at a station: direction towards the next call (or from the previous). */
function stationBearing(calls: readonly EngineCall[], i: number): number {
  const j = i + 1 < calls.length ? i : i - 1;
  if (j < 0) return 0;
  return alongPolyline([calls[j]!, calls[j + 1]!], 0).bearing;
}

/**
 * How much faster or slower than booked Darwin expects the train to run from
 * calls[i] (departed at `departedAt`) to its next public call: Darwin's time
 * there minus the departure, over the scheduled time between the two. The next
 * public call is the first public call (or call with Darwin data) after i;
 * Darwin keeps public calls only, so passing points in between have none.
 * Null without a usable forecast: no Darwin time, "Delayed", cancelled, or a
 * run time outside DARWIN_SCALE_MIN..DARWIN_SCALE_MAX of the booked one.
 */
export function darwinRunScale(calls: readonly EngineCall[], i: number, departedAt: number): number | null {
  const a = calls[i]!;
  const schedA = a.schedDep ?? a.schedArr;
  if (schedA === undefined) return null;
  for (let k = i + 1; k < calls.length; k++) {
    const c = calls[k]!;
    if (!c.isPublic && c.darwinArr === undefined && c.darwinDep === undefined) continue;
    if (c.cancelled || c.darwinDelayed) return null;
    // pair Darwin's time with the scheduled time of the same event
    const [t, s] = c.darwinArr !== undefined ? [c.darwinArr, c.schedArr ?? c.schedDep] : [c.darwinDep, c.schedDep ?? c.schedArr];
    if (t === undefined || s === undefined || s - schedA <= 0) return null;
    const scale = (t - departedAt) / (s - schedA);
    return scale >= DARWIN_SCALE_MIN && scale <= DARWIN_SCALE_MAX ? scale : null;
  }
  return null;
}

/**
 * Returns null when the train should not be on the map at all: not yet
 * departed, terminated, cancelled or no reports.
 */
export function computePlacement(input: EngineInput): Placement | null {
  const { calls, now, status } = input;
  if (calls.length < 2) return null;
  if (status === 'terminated' || status === 'cancelled' || status === 'scheduled') return null;
  const ev = lastReported(calls);
  const delay = ev ? delayAt(calls[ev.index]!, ev.kind) : null;
  const delayMin = delay === null ? null : Math.round(delay);
  const td = input.td;

  // 1. TD berth (live), if the latest matched step is fresh.
  if (td && now - td.at < TD_LIVE_MAX_AGE && td.callIndex < calls.length) {
    const observedAt = Math.max(td.at, ev?.at ?? 0);
    if (td.atStation || td.fraction <= 0 || td.callIndex === calls.length - 1) {
      const c = calls[td.callIndex]!;
      return {
        lat: c.lat,
        lon: c.lon,
        bearing: stationBearing(calls, td.callIndex),
        method: 'td_berth',
        label: labelFor('td_berth'),
        observedAt,
        positionText: td.atStation && c.isPublic ? `At ${c.name}` : betweenText(calls, td.callIndex, td.callIndex + 1),
        fromIndex: td.callIndex,
        toIndex: td.callIndex,
        held: false,
        delayMin,
      };
    }
    const p = segmentPoint(input, td.callIndex, td.fraction);
    return {
      lat: p.lat,
      lon: p.lon,
      bearing: p.bearing,
      method: 'td_berth',
      label: 'live',
      observedAt,
      positionText: betweenText(calls, td.callIndex, td.callIndex + 1),
      fromIndex: td.callIndex,
      toIndex: td.callIndex + 1,
      held: false,
      delayMin,
    };
  }

  if (!ev) return null;
  const last = calls.length - 1;

  // 2a. Standing at a station: arrival reported, departure not yet.
  if (ev.kind === 'arr') {
    if (ev.index === last) return null; // arrived at destination = terminated
    const c = calls[ev.index]!;
    return {
      lat: c.lat,
      lon: c.lon,
      bearing: stationBearing(calls, ev.index),
      method: 'trust_at',
      label: 'estimated',
      observedAt: ev.at,
      positionText: c.isPublic ? `At ${c.name}` : `Near ${c.name}`,
      fromIndex: ev.index,
      toIndex: ev.index,
      held: false,
      delayMin,
    };
  }

  // 2b. Departed from A: interpolate towards the next timing point B.
  const i = ev.index;
  if (i >= last) return null;
  const a = calls[i]!;
  const b = calls[i + 1]!;
  const schedA = a.schedDep ?? a.schedArr;
  const schedB = b.schedArr ?? b.schedDep;
  if (schedA === undefined || schedB === undefined) {
    // 4. Fallback: no run time known, place at the last reported location.
    return {
      lat: a.lat,
      lon: a.lon,
      bearing: stationBearing(calls, i),
      method: 'trust_at',
      label: 'estimated',
      observedAt: ev.at,
      positionText: `At ${a.name}`,
      fromIndex: i,
      toIndex: i,
      held: false,
      delayMin,
    };
  }
  // 3. Darwin forecast, when it has one for the next public call: the same
  // interpolation, with the booked run time scaled to Darwin's expected arrival.
  // Otherwise 2: expected B = scheduled B + current delay.
  const dw = darwinRunScale(calls, i, ev.at);
  const runTime = Math.max(MIN / 2, (schedB - schedA) * (dw ?? 1));
  const expectedB = ev.at + runTime;
  const raw = (now - ev.at) / runTime;
  const f = Math.max(0, Math.min(INTERP_CLAMP, raw));
  const held = now > expectedB + HOLD_AFTER_OVERDUE;
  const p = segmentPoint(input, i, f);
  const nb = nextPublic(calls, i + 1);
  return {
    lat: p.lat,
    lon: p.lon,
    bearing: p.bearing,
    method: dw === null ? 'trust_interp' : 'darwin_interp',
    label: 'estimated',
    observedAt: ev.at,
    positionText: held && nb ? `Approaching ${nb.name}, delayed` : betweenText(calls, i, i + 1),
    fromIndex: i,
    toIndex: i + 1,
    held,
    delayMin,
    runMs: runTime,
  };
}
