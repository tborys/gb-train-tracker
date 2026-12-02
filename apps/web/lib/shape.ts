/**
 * Turns database rows (SQLite or Supabase RPC JSON, already decoded to ms
 * epochs) into the shapes the UI reads, so both real sources agree.
 */
import { darwinFields, displayState, labelFor, matchDarwinCalls, MIN, type CallView, type DarwinCall, type Place, type PositionMethod, type ServiceCard, type ServiceStatus, type TrackSegment, type TrainView } from '@gbtt/shared';

export interface RawTrain {
  serviceId: string;
  headcode?: string;
  operator?: string;
  origin: Place;
  destination: Place;
  lat: number;
  lon: number;
  bearing: number;
  method: PositionMethod;
  observedAt: number;
  positionText: string;
  delayMin?: number;
  status: ServiceStatus;
  segment?: TrackSegment;
  powerType?: string;
  plannedClass?: string;
}

/** Null when the §4.5 rules take the train off the map. */
export function toTrainView(r: RawTrain, now: number): TrainView | null {
  const state = displayState(r.observedAt, r.status, now);
  if (state === 'removed') return null;
  return {
    serviceId: r.serviceId,
    headcode: r.headcode ?? '????',
    operator: r.operator ?? 'Unknown operator',
    origin: r.origin,
    destination: r.destination,
    lat: r.lat,
    lon: r.lon,
    bearing: r.bearing,
    method: r.method,
    label: labelFor(r.method),
    observedAt: r.observedAt,
    positionText: r.positionText,
    delayMin: r.delayMin ?? null,
    status: r.status,
    state,
    ...(r.segment ? { segment: r.segment } : {}),
    ...(r.powerType ? { powerType: r.powerType } : {}),
    ...(r.plannedClass ? { plannedClass: r.plannedClass } : {}),
  };
}

export interface RawCall {
  tiploc: string;
  name?: string;
  crs?: string;
  platform?: string;
  isPublic: boolean;
  arrSched?: number;
  depSched?: number;
  arrActual?: number;
  depActual?: number;
  cancelled: boolean;
  /** Darwin's forecasts (milestone 3) */
  arrExpected?: number;
  depExpected?: number;
  delayed?: boolean;
  /** the platform passengers see (Darwin's, else booked); never a hidden one */
  platformShown?: string;
}

/**
 * Darwin's call state merged onto raw calls (local SQLite source; Supabase rows
 * come merged by the worker): forecasts, actuals TRUST missed, cancellations
 * and platforms. Returns the rows unchanged when Darwin has nothing.
 */
export function withDarwin(rows: readonly RawCall[], darwin: readonly DarwinCall[]): RawCall[] {
  if (!darwin.length) return [...rows];
  const matched = matchDarwinCalls(rows, darwin);
  return rows.map((r, i) => {
    const f = darwinFields(matched[i]);
    if (!f) return r;
    const booked = r.platform;
    return {
      ...r,
      arrExpected: f.arrExpected ?? undefined,
      depExpected: f.depExpected ?? undefined,
      arrActual: r.arrActual ?? f.arrActual ?? undefined,
      depActual: r.depActual ?? f.depActual ?? undefined,
      cancelled: r.cancelled || f.cancelled,
      delayed: f.delayed,
      platformShown: f.platformHidden ? undefined : (f.platformLive ?? booked),
      platform: f.platformHidden ? undefined : booked,
    };
  });
}

/**
 * Public calls plus origin and destination. Expected = Darwin's forecast when
 * it has one, else scheduled + the service's TRUST delay.
 */
export function toCallViews(rows: readonly RawCall[], delayMin: number | null): CallView[] {
  const d = (delayMin ?? 0) * MIN;
  return rows
    .filter((r, i) => r.isPublic || i === 0 || i === rows.length - 1)
    .map((r) => {
      const shown = 'platformShown' in r ? r.platformShown : r.platform;
      const v: CallView = {
        tiploc: r.tiploc,
        name: r.name ?? r.tiploc,
        crs: r.crs,
        platform: shown,
        isPublic: r.isPublic,
        schedArr: r.arrSched,
        schedDep: r.depSched,
        actArr: r.arrActual,
        actDep: r.depActual,
        expArr: r.cancelled || r.arrActual !== undefined || r.arrSched === undefined ? undefined : (r.arrExpected ?? r.arrSched + d),
        expDep: r.cancelled || r.depActual !== undefined || r.depSched === undefined ? undefined : (r.depExpected ?? r.depSched + d),
        cancelled: r.cancelled,
        passed: r.depActual !== undefined,
      };
      if (r.delayed && !r.cancelled && r.arrActual === undefined && r.depActual === undefined) v.delayed = true;
      if (shown && r.platform && shown !== r.platform) v.bookedPlatform = r.platform;
      return v;
    });
}

export interface RawService {
  serviceId: string;
  headcode?: string;
  operator?: string;
  category?: string;
  powerType?: string;
  plannedClass?: string;
  origin: Place;
  destination: Place;
  status: ServiceStatus;
  delayMin: number | null;
  destArr?: number;
  endedAt?: number;
  cancelledAt?: Place;
  darwin?: boolean;
  cancelReason?: string;
  lateReason?: string;
}

export function toCard(s: RawService, calls: CallView[], position: TrainView | null, now: number): ServiceCard {
  const card: ServiceCard = {
    serviceId: s.serviceId,
    headcode: s.headcode ?? '????',
    operator: s.operator ?? 'Unknown operator',
    origin: s.origin,
    destination: s.destination,
    status: s.status,
    delayMin: s.delayMin,
    calls,
    position,
    destSchedArr: s.destArr ?? now,
    demo: false,
  };
  if (s.category) card.category = s.category;
  if (s.powerType) card.powerType = s.powerType;
  if (s.plannedClass) card.plannedClass = s.plannedClass;
  if (s.darwin) card.darwin = true;
  if (s.cancelReason) card.cancelReason = s.cancelReason;
  if (s.lateReason) card.lateReason = s.lateReason;
  // a part cancelled train carries its cut short stop while it still runs there
  if (s.cancelledAt) card.cancelledAt = s.cancelledAt;
  if (s.status === 'cancelled') {
    card.endedReason = 'cancelled';
    card.endedAt = s.endedAt;
  } else if (s.status === 'terminated') {
    card.endedReason = s.cancelledAt && s.cancelledAt.tiploc !== s.origin.tiploc ? 'terminated' : 'arrived';
    card.endedAt = s.endedAt;
  }
  return card;
}
