/** Compute map positions for all live services with the shared engine. */
import { computePlacement, displayState, type LatLon, type Placement } from '@gbtt/shared';
import type { LiveService, LiveState } from './state.ts';

export interface PathSource {
  get(from: string, to: string): LatLon[] | undefined;
}

export interface PositionRow {
  serviceId: string;
  lat: number;
  lon: number;
  bearing: number;
  method: Placement['method'];
  observedAt: number;
  positionText: string;
  fromTiploc?: string;
  toTiploc?: string;
  /** scheduled run time from fromTiploc to toTiploc, set while an estimated train interpolates between them */
  runMs?: number;
  delayMin: number | null;
}

export function positionFor(s: LiveService, now: number, paths?: PathSource): PositionRow | null {
  if (paths && !s.paths) s.paths = s.calls.slice(0, -1).map((c, i) => paths.get(c.tiploc, s.calls[i + 1]!.tiploc));
  const p = computePlacement({ calls: s.calls, status: s.status, now, td: s.td ?? null, paths: s.paths });
  if (!p) return null;
  if (displayState(p.observedAt, s.status, now) === 'removed') return null;
  return {
    serviceId: s.serviceId,
    lat: Math.round(p.lat * 1e5) / 1e5,
    lon: Math.round(p.lon * 1e5) / 1e5,
    bearing: p.bearing,
    method: p.method,
    observedAt: p.observedAt,
    positionText: p.positionText,
    fromTiploc: s.calls[p.fromIndex]?.tiploc,
    toTiploc: s.calls[p.toIndex]?.tiploc,
    ...(p.runMs !== undefined ? { runMs: p.runMs } : {}),
    delayMin: s.delayMin ?? p.delayMin,
  };
}

export function computePositions(state: LiveState, now: number, paths?: PathSource): PositionRow[] {
  const out: PositionRow[] = [];
  for (const s of state.byId.values()) {
    const r = positionFor(s, now, paths);
    if (r) out.push(r);
  }
  return out;
}
