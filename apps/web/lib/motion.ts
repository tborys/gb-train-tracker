/**
 * How a train marker moves between snapshots, as plain data plus pure functions.
 *
 * - live trains (and estimated ones standing at a timing point) glide along the
 *   track to each new report, then hold there: nothing is drawn ahead of the evidence;
 * - estimated trains between timing points are dead reckoned every frame with the
 *   position engine's own rule (fraction of the run time since departure, the
 *   scheduled one or Darwin's, clamped at INTERP_CLAMP), so the marker is where the engine would put it now;
 * - without a cached track path the marker slides in a straight line;
 * - under prefers-reduced-motion it jumps to each report.
 */
import { INTERP_CLAMP, type LatLon, type TrackSegment, type TrainView } from '@gbtt/shared';
import { pointOnTrack, prepareTrack, projectOnTrack, type Track } from './track.ts';

export interface Pose extends LatLon {
  bearing: number;
}

export type PathLookup = (from: string, to: string) => readonly LatLon[] | undefined;
/** every cached path that ends at a TIPLOC */
export type PathsInto = (to: string) => ReadonlyArray<readonly LatLon[]>;

/** a train is taken to have come in on a path whose last stretch points within this of its heading */
const APPROACH_MAX_DEG = 60;
/** the train's heading at a point is towards its next call, so compare with the path's last stretch, not its last vertex */
const APPROACH_CHORD_M = 500;

/**
 * The line a train standing at a timing point most likely came in on: the
 * cached path into it whose final direction best matches the train's heading.
 */
export function approachTrack(candidates: ReadonlyArray<readonly LatLon[]>, bearing: number): Track | null {
  let best: Track | null = null;
  let bestDiff = APPROACH_MAX_DEG;
  for (const pts of candidates) {
    const t = prepareTrack(pts);
    if (!t) continue;
    const a = pointOnTrack(t, t.length - APPROACH_CHORD_M), b = pointOnTrack(t, t.length);
    const chord = (Math.atan2((b.lon - a.lon) * Math.cos((b.lat * Math.PI) / 180), b.lat - a.lat) * 180) / Math.PI;
    const diff = Math.abs(((chord - bearing + 540) % 360) - 180);
    if (diff <= bestDiff) {
      best = t;
      bestDiff = diff;
    }
  }
  return best;
}

export type Motion =
  | { kind: 'hold'; pose: Pose }
  | { kind: 'line'; from: Pose; to: Pose; start: number }
  | { kind: 'glide'; track: Track; s0: number; s1: number; start: number }
  /** sA..sB is the segment being run; offset (m) eases out so the marker never jumps */
  | { kind: 'reckon'; track: Track; sA: number; sB: number; departedAt: number; runMs: number; offset: number; start: number };

export const GLIDE_MS = 2500;
export const CATCH_UP_MS = 1500;
/** a shown or reported point further than this from the path is not on it */
export const ON_TRACK_M = 200;
/** forward-only along the track, allowing for rounding in the engine's placement */
const BACKWARD_SLACK_M = 30;

const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2);
const progress = (start: number, ms: number, now: number) => Math.max(0, Math.min(1, (now - start) / ms));

/**
 * The path from where the train was to where it is now, chained from cached
 * TIPLOC-to-TIPLOC paths, and where its current segment starts on it.
 */
export function routeBetween(prev: TrackSegment | undefined, next: TrackSegment, paths: PathLookup): { track: Track; lastHopAt: number } | null {
  const stops: string[] = [];
  const sameSegment = prev?.from === next.from && prev.to === next.to;
  for (const t of sameSegment ? [next.from, next.to] : [prev?.from, prev?.to, next.from, next.to]) if (t && stops.at(-1) !== t) stops.push(t);
  if (stops.length < 2) return null;
  const pts: LatLon[] = [];
  let lastHopIndex = 0;
  for (let i = 1; i < stops.length; i++) {
    const p = paths(stops[i - 1]!, stops[i]!);
    if (!p || p.length < 2) return null;
    if (i === stops.length - 1) lastHopIndex = Math.max(0, pts.length - 1);
    pts.push(...(pts.length ? p.slice(1) : p));
  }
  const track = prepareTrack(pts);
  return track ? { track, lastHopAt: track.cum[lastHopIndex]! } : null;
}

const reckonFraction = (departedAt: number, runMs: number, now: number) => Math.max(0, Math.min(INTERP_CLAMP, (now - departedAt) / runMs));

/** True when nothing that moves the marker changed, so its motion carries on (Realtime redraws often). */
export function sameReport(a: TrainView, b: TrainView): boolean {
  return (
    a.lat === b.lat &&
    a.lon === b.lon &&
    a.observedAt === b.observedAt &&
    a.method === b.method &&
    a.segment?.from === b.segment?.from &&
    a.segment?.to === b.segment?.to &&
    a.segment?.runMs === b.segment?.runMs
  );
}

/** Plan the motion from the pose on screen to the new report. */
export function planMotion(shown: Pose | undefined, prev: TrainView | undefined, next: TrainView, paths: PathLookup, now: number, reduceMotion: boolean, into?: PathsInto): Motion {
  const target: Pose = { lat: next.lat, lon: next.lon, bearing: next.bearing };
  const route = next.segment ? routeBetween(shown ? prev?.segment : undefined, next.segment, paths) : null;
  if (reduceMotion || !shown) {
    // still on the track, so trails and cars can be drawn along it
    const seg = next.segment;
    const track = route?.track ?? (seg && seg.from === seg.to && into ? approachTrack(into(seg.from), next.bearing) : null);
    const at = track && projectOnTrack(track, target);
    return at && at.offTrackM <= ON_TRACK_M ? { kind: 'glide', track, s0: at.s, s1: at.s, start: now } : { kind: 'hold', pose: target };
  }
  const from = route && projectOnTrack(route.track, shown);
  const fromOnTrack = from !== null && from.offTrackM <= ON_TRACK_M;

  const seg = next.segment;
  if (route && (next.method === 'trust_interp' || next.method === 'darwin_interp') && seg?.runMs && seg.from !== seg.to) {
    const sA = route.lastHopAt, sB = route.track.length;
    const departedAt = next.observedAt;
    const sNow = sA + reckonFraction(departedAt, seg.runMs, now) * (sB - sA);
    return { kind: 'reckon', track: route.track, sA, sB, departedAt, runMs: seg.runMs, offset: fromOnTrack ? from.s - sNow : 0, start: now };
  }

  if (route && fromOnTrack) {
    const to = projectOnTrack(route.track, target);
    if (to.offTrackM <= ON_TRACK_M && to.s >= from.s - BACKWARD_SLACK_M) return { kind: 'glide', track: route.track, s0: from.s, s1: to.s, start: now };
  }
  if (shown.lat === target.lat && shown.lon === target.lon) return { kind: 'hold', pose: target };
  return { kind: 'line', from: shown, to: target, start: now };
}

/** The track under the marker and its distance along it, for drawing what lies behind; null off any known track. */
export function trackAt(m: Motion, now: number): { track: Track; s: number } | null {
  switch (m.kind) {
    case 'hold':
    case 'line':
      return null;
    case 'glide':
      return { track: m.track, s: m.s0 + (m.s1 - m.s0) * easeInOut(progress(m.start, GLIDE_MS, now)) };
    case 'reckon': {
      const s = m.sA + reckonFraction(m.departedAt, m.runMs, now) * (m.sB - m.sA);
      return { track: m.track, s: s + m.offset * (1 - easeInOut(progress(m.start, CATCH_UP_MS, now))) };
    }
  }
}

export function poseAt(m: Motion, now: number): Pose {
  if (m.kind === 'hold') return m.pose;
  if (m.kind === 'line') {
    const k = easeInOut(progress(m.start, GLIDE_MS, now));
    return { lat: m.from.lat + (m.to.lat - m.from.lat) * k, lon: m.from.lon + (m.to.lon - m.from.lon) * k, bearing: m.to.bearing };
  }
  const at = trackAt(m, now)!;
  return pointOnTrack(at.track, at.s);
}

/** How often the marker needs redrawing: every frame, at the slow dead-reckoning pace, or not at all. */
export function motionPace(m: Motion, now: number): 'frame' | 'slow' | 'still' {
  switch (m.kind) {
    case 'hold':
      return 'still';
    case 'line':
      return now - m.start < GLIDE_MS ? 'frame' : 'still';
    case 'glide':
      return m.s0 !== m.s1 && now - m.start < GLIDE_MS ? 'frame' : 'still';
    case 'reckon':
      if (m.offset !== 0 && now - m.start < CATCH_UP_MS) return 'frame';
      return reckonFraction(m.departedAt, m.runMs, now) < INTERP_CLAMP ? 'slow' : 'still';
  }
}

/** Fastest GB passenger running, for pacing redraws of dead-reckoned trains. */
const MAX_SPEED_MS = 56; // 125 mph

/**
 * Milliseconds between redraws so a dead-reckoned train at top speed moves at
 * most half a CSS pixel per redraw at this zoom (MapLibre's 512 px tiles).
 */
export function redrawIntervalMs(zoom: number, lat: number): number {
  const metresPerPx = (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
  return Math.min(1000, (0.5 * metresPerPx * 1000) / MAX_SPEED_MS);
}
