/** Schedule rules: run dates, STP precedence, call times, passenger filter. */
import { londonParts, londonToUtc } from '@gbtt/shared';
import type { ScheduleLocation, ScheduleRecord } from './types.ts';

export function weekday(date: string): number {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return (d + 6) % 7; // 0 = Monday
}

/** Does this schedule variant apply on `date` (YYYY-MM-DD)? Bank holidays are not modelled in M1. */
export function runsOn(rec: Pick<ScheduleRecord, 'startDate' | 'endDate' | 'daysRuns'>, date: string): boolean {
  return rec.startDate <= date && date <= rec.endDate && rec.daysRuns[weekday(date)] === '1';
}

const RANK: Record<string, number> = { C: 0, N: 1, O: 1, P: 2 };

/**
 * STP precedence for one UID on one run date: cancellation > new/overlay >
 * permanent (design §4.1). Returns null when no variant applies.
 */
export function pickVariant<T extends Pick<ScheduleRecord, 'stp' | 'startDate' | 'endDate' | 'daysRuns'>>(
  variants: readonly T[],
  date: string,
): { rec: T; cancelled: boolean } | null {
  const applicable = variants.filter((v) => runsOn(v, date)).sort((a, b) => RANK[a.stp]! - RANK[b.stp]!);
  const best = applicable[0];
  if (!best) return null;
  if (best.stp === 'C') return { rec: best, cancelled: true };
  return { rec: best, cancelled: false };
}

/** The run date of a service is the UK date of its origin departure (not the schedule start date). */
export function runDateFromOriginDep(originDepUtcMs: number): string {
  return londonParts(originDepUtcMs).date;
}

/** "HHMM" / "HHMMH" -> minutes after midnight (H = +30 s). */
export function cifMinutes(t: string | undefined): number | undefined {
  if (!t || !/^\d{4}H?$/.test(t)) return undefined;
  return Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4)) + (t.endsWith('H') ? 0.5 : 0);
}

export interface CallTimes {
  tiploc: string;
  arr?: number;
  dep?: number;
  isPass: boolean;
  isPublic: boolean;
  platform?: string;
}

/** Absolute UTC times for each location on a run date, rolling over midnight. */
export function callTimes(rec: Pick<ScheduleRecord, 'locations'>, runDate: string): CallTimes[] {
  let dayOffset = 0;
  let last = -1;
  const at = (m: number | undefined) => {
    if (m === undefined) return undefined;
    if (m + dayOffset < last - 1) dayOffset += 1440;
    last = m + dayOffset;
    return londonToUtc(runDate, m + dayOffset);
  };
  return rec.locations.map((l: ScheduleLocation, i) => {
    const pass = cifMinutes(l.pass);
    if (pass !== undefined) {
      const t = at(pass);
      return { tiploc: l.tiploc, arr: t, dep: t, isPass: true, isPublic: false, platform: l.platform };
    }
    const arr = at(cifMinutes(l.arr));
    const dep = at(cifMinutes(l.dep));
    const isPublic = Boolean(l.publicArr || l.publicDep) || ((i === 0 || i === rec.locations.length - 1) && !l.pass);
    return { tiploc: l.tiploc, arr, dep, isPass: false, isPublic, platform: l.platform };
  });
}

export type FilterReason = 'freight' | 'ecs' | 'light_loco' | 'bus' | 'ship' | 'non_passenger_category' | 'trip';

const PASSENGER_CATEGORIES = new Set(['OO', 'OL', 'OU', 'XX', 'XC', 'XZ', 'XD', 'XI']);

/** Passenger filter (design §3.3, M1-AC11). */
export function passengerFilter(rec: Pick<ScheduleRecord, 'category' | 'trainStatus' | 'headcode'>): { ok: true } | { ok: false; reason: FilterReason } {
  const status = rec.trainStatus ?? '';
  if (status === 'B' || status === '5') return { ok: false, reason: 'bus' };
  if (status === 'S' || status === '4') return { ok: false, reason: 'ship' };
  if (status === 'F' || status === '2') return { ok: false, reason: 'freight' };
  if (status === 'T' || status === '3') return { ok: false, reason: 'trip' };
  const cat = rec.category ?? '';
  if (cat === 'BR' || cat === 'BS') return { ok: false, reason: 'bus' };
  if (cat === 'SS') return { ok: false, reason: 'ship' };
  if (cat === 'EE' || cat === 'EL' || cat === 'ES') return { ok: false, reason: 'ecs' };
  if (cat === 'ZZ' || cat === 'ZX' || cat === 'ZY' || cat === 'ZB') return { ok: false, reason: 'light_loco' };
  const cls = rec.headcode?.[0];
  if (cls === '5') return { ok: false, reason: 'ecs' };
  if (cls === '0') return { ok: false, reason: 'light_loco' };
  if (!PASSENGER_CATEGORIES.has(cat)) return { ok: false, reason: /^[4-9]/.test(cls ?? '') || /^[ABEHJMP]/.test(cat) ? 'freight' : 'non_passenger_category' };
  return { ok: true };
}
