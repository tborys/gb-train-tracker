import { hhmm, MIN, type TrainView } from '@gbtt/shared';

export const fmtTime = (ms?: number) => (ms === undefined ? '' : hhmm(ms));

export function delayText(d: number | null | undefined): string {
  if (d === null || d === undefined) return '';
  if (d <= 0) return d < -1 ? `${-d} min early` : 'On time';
  return `${d} min late`;
}

export function ageMin(observedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - observedAt) / MIN));
}

export function labelText(t: Pick<TrainView, 'label'>): string {
  return t.label === 'live' ? 'Live' : 'Estimated';
}

/** Where a position comes from, in words (the card badge's tooltip). */
export function methodText(method: TrainView['method']): string {
  switch (method) {
    case 'td_berth':
      return 'Live: from a train describer berth in the last 3 minutes';
    case 'darwin_interp':
      return 'Estimated from the last report and the National Rail forecast for the next stop';
    case 'trust_interp':
      return 'Estimated from the last report and the timetable';
    case 'trust_at':
      return 'At the last reported location';
  }
}
