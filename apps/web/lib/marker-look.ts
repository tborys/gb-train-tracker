/**
 * What a train marker looks like, from its evidence (design §4.5) and the zoom.
 *
 * Evidence is carried by shape and line, not colour alone: live is a filled
 * mark with a glow, estimated a hollow mark with a dotted trail, and a train
 * with no report for 10+ minutes a dashed grey mark with no trail.
 *
 * The zoom picks the form, cross-faded so nothing pops while zooming:
 * national, a dot with a heading tick; zoom 9 to 12, the dot with a short
 * trail along the track it has just run; from 12, a short train bending with
 * the track, with its headcode.
 */
import type { TrainView } from '@gbtt/shared';

export type MarkerKind = 'live' | 'estimated' | 'stale';

export function markerKind(t: Pick<TrainView, 'label' | 'state'>): MarkerKind {
  if (t.state === 'faded') return 'stale';
  return t.label;
}

/** draw order: higher is on top, so the freshest evidence stays visible */
export const LAYER: Record<MarkerKind, number> = { stale: 0, estimated: 1, live: 2 };

export const INK = '#0b1120';

export interface KindStyle {
  /** main colour of the mark */
  colour: string;
  /** inside of the mark: solid colour for live, the basemap ink for hollow marks */
  fill: string;
  /** outline dash pattern in CSS px; empty for a solid line */
  dash: number[];
  trail: 'solid' | 'dotted' | 'none';
  glow: boolean;
  opacity: number;
}

export const KIND_STYLE: Record<MarkerKind, KindStyle> = {
  live: { colour: '#46e8a6', fill: '#46e8a6', dash: [], trail: 'solid', glow: true, opacity: 1 },
  estimated: { colour: '#ffb547', fill: INK, dash: [], trail: 'dotted', glow: false, opacity: 1 },
  stale: { colour: '#7c8699', fill: INK, dash: [1.6, 1.6], trail: 'none', glow: false, opacity: 0.7 },
};

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export interface LevelWeights {
  dot: number;
  tick: number;
  trail: number;
  train: number;
  label: number;
  /** live glow: off nationally, where 1,000 glows would merge into blobs */
  glow: number;
}

/** How much of each form to draw at this zoom; each pair of neighbours cross-fades over one zoom level. */
export function levelWeights(zoom: number): LevelWeights {
  const toTrail = smooth(8.5, 9.5, zoom);
  const toTrain = smooth(11.5, 12.5, zoom);
  return { dot: 1 - toTrain, tick: 1 - toTrail, trail: toTrail * (1 - toTrain), train: toTrain, label: smooth(12, 12.8, zoom), glow: smooth(7.5, 9.5, zoom) };
}

const ramp = (stops: Array<[number, number]>, z: number) => {
  if (z <= stops[0]![0]) return stops[0]![1];
  for (let i = 1; i < stops.length; i++) {
    const [z1, v1] = stops[i]!;
    const [z0, v0] = stops[i - 1]!;
    if (z <= z1) return v0 + ((z - z0) / (z1 - z0)) * (v1 - v0);
  }
  return stops.at(-1)![1];
};

/** dot radius in CSS px */
export const dotRadius = (z: number) => ramp([[5, 2.2], [8, 3], [11, 4.2]], z);
/** trail length in CSS px */
export const trailLength = (z: number) => ramp([[9, 30], [12, 54]], z);

export const CARS = 4;
const CAR_M = 20;
/** car length in CSS px: true to scale once that is legible, never shorter than 10 px */
export const carLength = (metresPerPx: number) => Math.min(24, Math.max(10, CAR_M / metresPerPx));

export const PULSE_MS = 900;

/** The ring a live train sends out when a new report arrives; null once done or under reduced motion. */
export function pulseRing(msSinceReport: number, baseRadius: number, reduceMotion: boolean): { radius: number; alpha: number } | null {
  if (reduceMotion || msSinceReport < 0 || msSinceReport >= PULSE_MS) return null;
  const k = msSinceReport / PULSE_MS;
  const eased = 1 - (1 - k) ** 3;
  return { radius: baseRadius + 2 + 10 * eased, alpha: 0.55 * (1 - k) };
}
