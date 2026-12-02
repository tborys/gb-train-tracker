/** Freshness rules (design §4.5), shared by worker, API and UI. */
import { MIN } from './time.ts';
import type { DisplayState, PositionMethod, ServiceStatus } from './types.ts';

export const TD_LIVE_MAX_AGE = 3 * MIN;
export const FADE_AFTER = 10 * MIN;
export const REMOVE_AFTER = 30 * MIN;
export const HEARTBEAT_PAUSED_AFTER = 2 * MIN;

export function displayState(observedAt: number, status: ServiceStatus, now: number): DisplayState {
  if (status === 'terminated' || status === 'cancelled') return 'removed';
  const age = now - observedAt;
  if (age > REMOVE_AFTER) return 'removed';
  if (age > FADE_AFTER) return 'faded';
  return 'normal';
}

export function labelFor(method: PositionMethod): 'live' | 'estimated' {
  return method === 'td_berth' ? 'live' : 'estimated';
}

export function isPaused(heartbeatAt: number | null, now: number): boolean {
  return heartbeatAt === null || now - heartbeatAt > HEARTBEAT_PAUSED_AFTER;
}

export function ageText(observedAt: number, now: number): string {
  const m = Math.max(0, Math.floor((now - observedAt) / MIN));
  if (m === 0) return 'last report just now';
  return `last report ${m} min ago`;
}
