/**
 * Network Rail SCHEDULE extract in JSON (newline-delimited "JsonTimetableV1"
 * format): JsonScheduleV1, TiplocV1, JsonAssociationV1 and EOF records.
 */
import type { ScheduleLocation, ScheduleRecord, Stp } from './types.ts';

export type CifLine =
  | { kind: 'header'; type?: string; sequence?: number; timestamp?: number }
  | { kind: 'schedule'; rec: ScheduleRecord }
  | { kind: 'delete'; uid: string; startDate: string; stp: Stp }
  | { kind: 'tiploc'; tiploc: string; stanox?: string; crs?: string; name?: string }
  | { kind: 'other' }
  | { kind: 'eof' };

const s = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const STP = new Set(['P', 'O', 'N', 'C']);

function location(l: Record<string, unknown>): ScheduleLocation | null {
  const tiploc = s(l.tiploc_code);
  if (!tiploc) return null;
  const out: ScheduleLocation = { tiploc };
  const set = (k: keyof ScheduleLocation, v: unknown) => {
    const x = s(v);
    if (x !== undefined) (out as unknown as Record<string, string>)[k] = x;
  };
  set('arr', l.arrival);
  set('dep', l.departure);
  set('pass', l.pass);
  set('publicArr', l.public_arrival);
  set('publicDep', l.public_departure);
  set('platform', l.platform);
  // public times of "0000" mean "not a public call"
  if (out.publicArr === '0000') delete out.publicArr;
  if (out.publicDep === '0000') delete out.publicDep;
  return out;
}

/** Returns null for a malformed line. */
export function parseCifLine(line: string): CifLine | null {
  const t = line.trim();
  if (!t) return { kind: 'other' };
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
  if ('EOF' in o) return { kind: 'eof' };
  if ('JsonTimetableV1' in o) {
    const h = o.JsonTimetableV1 as { timestamp?: unknown; Metadata?: { type?: unknown; sequence?: unknown } } | undefined;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
    return { kind: 'header', type: typeof h?.Metadata?.type === 'string' ? h.Metadata.type : undefined, sequence: num(h?.Metadata?.sequence), timestamp: num(h?.timestamp) };
  }
  if ('TiplocV1' in o) {
    const x = o.TiplocV1 as Record<string, unknown>;
    const tiploc = s(x.tiploc_code);
    if (!tiploc) return null;
    return { kind: 'tiploc', tiploc, stanox: s(x.stanox), crs: s(x.crs_code), name: s(x.tps_description) ?? s(x.description) };
  }
  if ('JsonScheduleV1' in o) {
    const x = o.JsonScheduleV1 as Record<string, unknown>;
    const uid = s(x.CIF_train_uid);
    const stp = s(x.CIF_stp_indicator);
    const startDate = s(x.schedule_start_date);
    if (!uid || !stp || !STP.has(stp) || !startDate) return null;
    if (s(x.transaction_type) === 'Delete') return { kind: 'delete', uid, startDate, stp: stp as Stp };
    const seg = (x.schedule_segment ?? {}) as Record<string, unknown>;
    const locs = Array.isArray(seg.schedule_location) ? (seg.schedule_location as Record<string, unknown>[]) : [];
    const locations = locs.map(location);
    if (locations.some((l) => l === null)) return null;
    const daysRuns = s(x.schedule_days_runs) ?? '';
    if (!/^[01]{7}$/.test(daysRuns)) return null;
    return {
      kind: 'schedule',
      rec: {
        uid,
        stp: stp as Stp,
        startDate,
        endDate: s(x.schedule_end_date) ?? startDate,
        daysRuns,
        bankHoliday: s(x.CIF_bank_holiday_running),
        trainStatus: s(x.train_status),
        category: s(seg.CIF_train_category),
        headcode: s(seg.signalling_id),
        atoc: s(x.atoc_code),
        powerType: s(seg.CIF_power_type),
        timingLoad: s(seg.CIF_timing_load),
        locations: locations as ScheduleLocation[],
      },
    };
  }
  return { kind: 'other' };
}
