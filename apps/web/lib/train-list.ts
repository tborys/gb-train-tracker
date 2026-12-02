/**
 * Text for the trains on the map (A11Y-1): the accessible list beside the
 * canvas and the search results say in words what markers and colours show.
 */
import type { TrainView } from '@gbtt/shared';
import type { TrainSearchHit } from '@gbtt/shared/mock';
import { delayText, labelText } from './format.ts';

export interface Bounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Trains whose reported position is inside the view, by headcode; all of them before the map reports a view. */
export function trainsInView(trains: readonly TrainView[], view: Bounds | null): TrainView[] {
  const inside = view
    ? trains.filter((t) => t.lat >= view.south && t.lat <= view.north && t.lon >= view.west && t.lon <= view.east)
    : [...trains];
  return inside.sort((a, b) => a.headcode.localeCompare(b.headcode) || a.destination.name.localeCompare(b.destination.name));
}

/** "Live, 3 min late" / "Estimated, on time, no report for 10+ minutes" / "Cancelled". */
export function trainStatusText(t: Pick<TrainView, 'label' | 'state' | 'status' | 'delayMin'>): string {
  if (t.status === 'cancelled') return 'Cancelled';
  const parts = [labelText(t)];
  const d = delayText(t.delayMin);
  if (d) parts.push(d === 'On time' ? 'on time' : d);
  if (t.state === 'faded') parts.push('no report for 10+ minutes');
  return parts.join(', ');
}

/** The status column of a train search result, matching the card's wording for a train cut short. */
export function searchHitStatus(h: Pick<TrainSearchHit, 'status' | 'cutShortAt'>): string {
  if (h.cutShortAt) {
    if (h.status === 'terminated') return `Terminated at ${h.cutShortAt}`;
    if (h.status === 'cancelled') return `Cancelled from ${h.cutShortAt}`;
    return `Runs only as far as ${h.cutShortAt}`;
  }
  if (h.status === 'cancelled') return 'Cancelled';
  if (h.status === 'terminated') return 'Arrived';
  return '';
}
