/**
 * What the train card says about a service, worked out from the ServiceCard
 * alone so every data source (mock, SQLite, Supabase) reads the same way.
 */
import { hhmm, type CallView, type ServiceCard } from '@gbtt/shared';

/** CIF train categories that pass the passenger filter (design §3.6). */
const CATEGORY_TEXT: Record<string, string> = {
  OO: 'Ordinary passenger',
  OL: 'Metro service',
  OU: 'Unadvertised passenger',
  OS: 'Staff train',
  XX: 'Express passenger',
  XU: 'Unadvertised express',
  XC: 'Channel Tunnel service',
  XD: 'International sleeper',
  XI: 'International service',
  XR: 'Motorail',
  XZ: 'Sleeper',
};

/** Service type in words: the CIF category, else the headcode class (1 express, 2 stopping). */
export function serviceTypeText(category: string | undefined, headcode: string): string {
  const fromCategory = category ? CATEGORY_TEXT[category.toUpperCase()] : undefined;
  if (fromCategory) return fromCategory;
  if (headcode.startsWith('1')) return 'Express passenger';
  if (headcode.startsWith('2')) return 'Stopping passenger';
  return 'Passenger train';
}

export type CardStateKind = 'scheduled' | 'activated' | 'running' | 'arrived' | 'cancelled' | 'part-cancelled';

export interface CardState {
  kind: CardStateKind;
  /** badge text; never relies on colour */
  badge: string;
  /** a shape that carries the state without colour, for the badge */
  icon: string;
  /** one line explaining the state, when there is more to say */
  detail?: string;
}

/** Calls before the first one that still runs: a change of origin cancels them. */
function startsLate(calls: readonly CallView[]): CallView | undefined {
  if (!calls[0]?.cancelled) return undefined;
  return calls.find((c) => !c.cancelled);
}

/** The last call that still runs, when Darwin cancelled the calls after it (TRUST has not cut the train short). */
function endsEarly(calls: readonly CallView[]): CallView | undefined {
  if (!calls.at(-1)?.cancelled) return undefined;
  return calls.findLast((c) => !c.cancelled);
}

export function cardState(card: ServiceCard): CardState {
  const { status, calls } = card;
  const cutShortAt = card.cancelledAt && card.cancelledAt.tiploc !== card.origin.tiploc ? card.cancelledAt.name : undefined;
  if (cutShortAt) {
    const dest = card.destination.name;
    const detail =
      status === 'terminated'
        ? `Terminated at ${cutShortAt}. It did not run on to ${dest}.`
        : status === 'cancelled'
          ? `Cancelled from ${cutShortAt}. It does not run on to ${dest}.`
          : `Runs only as far as ${cutShortAt}. It does not run on to ${dest}.`;
    return { kind: 'part-cancelled', badge: 'Part cancelled', icon: '✕', detail };
  }
  // Darwin cancels calls before TRUST hears of it: every stop cancelled is a cancelled train
  const allCancelled = calls.length > 0 && calls.every((c) => c.cancelled);
  if (status === 'cancelled' || (allCancelled && status !== 'terminated')) {
    return { kind: 'cancelled', badge: 'Cancelled', icon: '✕', detail: 'This train does not run.' };
  }
  if (status === 'terminated') return { kind: 'arrived', badge: 'Arrived', icon: '■' };
  const firstRunning = startsLate(calls);
  if (firstRunning) {
    return {
      kind: 'part-cancelled',
      badge: 'Part cancelled',
      icon: '✕',
      detail: `Starts from ${firstRunning.name} instead of ${card.origin.name}.`,
    };
  }
  const lastRunning = endsEarly(calls);
  if (lastRunning) {
    return {
      kind: 'part-cancelled',
      badge: 'Part cancelled',
      icon: '✕',
      detail: `Runs only as far as ${lastRunning.name}. It does not run on to ${card.destination.name}.`,
    };
  }
  if (status === 'scheduled') {
    return {
      kind: 'scheduled',
      badge: 'Not yet running',
      icon: '○',
      detail: 'Not yet activated by Network Rail, so times are from the timetable.',
    };
  }
  if (status === 'activated') return { kind: 'activated', badge: 'Due to depart', icon: '◔' };
  return { kind: 'running', badge: 'Running', icon: '▶' };
}

export interface DelayBadge {
  text: string;
  icon: string;
  tone: 'ontime' | 'slight' | 'late';
}

/** A stop still to come that Darwin shows as "Delayed" (late, no estimate yet). */
export function delayedAhead(card: Pick<ServiceCard, 'calls'>): boolean {
  return (card.calls ?? []).some((c) => c.delayed && !c.passed && !c.cancelled);
}

/**
 * Delay badge for a train that is moving or has arrived; null when there is
 * nothing honest to say. "Delayed" without minutes when Darwin has no estimate
 * and TRUST has no delay to give.
 */
export function delayBadge(card: Pick<ServiceCard, 'status' | 'delayMin'> & Partial<Pick<ServiceCard, 'calls'>>): DelayBadge | null {
  const d = card.delayMin;
  const live = card.status === 'running' || card.status === 'activated';
  if ((d === null || d <= 0) && live && card.calls && delayedAhead({ calls: card.calls })) return { text: 'Delayed', icon: '▲', tone: 'late' };
  if (d === null || (card.status !== 'running' && card.status !== 'terminated')) return null;
  if (d <= 0) return { text: d < -1 ? `${-d} min early` : 'On time', icon: '✓', tone: 'ontime' };
  return { text: `${d} min late`, icon: '▲', tone: d >= 5 ? 'late' : 'slight' };
}

export interface Progress {
  /** stops the train has left (or passed) */
  done: number;
  /** stops it still calls at, cancelled ones left out */
  total: number;
  /** index in `calls` of the next stop, if it is on its way */
  nextIndex: number | null;
}

export function journeyProgress(card: ServiceCard): Progress {
  const running = card.calls.map((c, i) => ({ c, i })).filter(({ c }) => !c.cancelled);
  const done = running.filter(({ c }) => c.passed).length;
  const moving = card.status === 'running' || card.status === 'activated';
  const next = moving ? running.find(({ c }) => !c.passed) : undefined;
  return { done, total: running.length, nextIndex: next ? next.i : null };
}

/**
 * The Darwin reason to show, if any: the cancellation reason on a cancelled or
 * part cancelled train, the late running reason on a late or delayed one.
 * Reasons come only as text from Darwin's reference data, never as a bare code.
 */
export function reasonText(card: ServiceCard, state: CardState = cardState(card)): string | undefined {
  if (state.kind === 'cancelled' || state.kind === 'part-cancelled') return card.cancelReason;
  const late = (card.delayMin ?? 0) > 0 || delayedAhead(card);
  return late && state.kind !== 'scheduled' ? card.lateReason : undefined;
}

export interface AlightView {
  /** index of the stop in `card.calls` */
  index: number;
  call: CallView;
  /** e.g. "Getting off at Clapham Junction, expected 12:14. The train goes on to London Waterloo." */
  note: string;
}

/**
 * The stop a share's sender gets off at (design §7.2: it is the journey's
 * destination for the viewer). Null without one, or when it is not on the route.
 */
export function alightView(card: Pick<ServiceCard, 'calls' | 'destination'>, alightTiploc: string | null | undefined): AlightView | null {
  if (!alightTiploc) return null;
  const index = card.calls.findIndex((c, i) => i > 0 && c.tiploc === alightTiploc);
  if (index < 0) return null;
  const call = card.calls[index]!;
  const exp = call.expArr ?? call.expDep;
  const sched = call.schedArr ?? call.schedDep;
  const when = call.cancelled
    ? '. This stop is cancelled'
    : call.actArr !== undefined
      ? `, arrived ${hhmm(call.actArr)}`
      : call.delayed
        ? ', delayed'
        : exp !== undefined
          ? `, expected ${hhmm(exp)}`
          : sched !== undefined
            ? `, due ${hhmm(sched)}`
            : '';
  const onward = index < card.calls.length - 1 ? ` The train goes on to ${card.destination.name}.` : '';
  return { index, call, note: `Getting off at ${call.name}${when}.${onward}` };
}
