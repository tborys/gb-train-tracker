/**
 * VSTP_ALL messages: same-day schedules in the "VSTPCIFMsgV1" JSON shape.
 * Times are HHMMSS; converted to the CIF "HHMM"/"HHMMH" form.
 */
import type { ScheduleLocation, ScheduleRecord, Stp } from './types.ts';

const s = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

export function vstpTime(v: unknown): string | undefined {
  const t = s(v);
  if (!t || !/^\d{6}$/.test(t)) return undefined;
  return t.slice(0, 4) + (t.slice(4) >= '30' ? 'H' : '');
}

export type VstpResult = { kind: 'create'; rec: ScheduleRecord } | { kind: 'delete'; uid: string; startDate: string; stp: Stp } | null;

export function parseVstp(body: string): VstpResult {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  const sched = (o.VSTPCIFMsgV1 as Record<string, unknown> | undefined)?.schedule as Record<string, unknown> | undefined;
  if (!sched) return null;
  const uid = s(sched.CIF_train_uid);
  const stp = s(sched.CIF_stp_indicator) as Stp | undefined;
  const startDate = s(sched.schedule_start_date);
  if (!uid || !stp || !['P', 'O', 'N', 'C'].includes(stp) || !startDate) return null;
  if (s(sched.transaction_type) === 'Delete') return { kind: 'delete', uid, startDate, stp };
  const segs = Array.isArray(sched.schedule_segment) ? (sched.schedule_segment as Record<string, unknown>[]) : [];
  const seg = segs[0];
  if (!seg) return null;
  const locs = Array.isArray(seg.schedule_location) ? (seg.schedule_location as Record<string, unknown>[]) : [];
  const locations: ScheduleLocation[] = [];
  for (const l of locs) {
    const tiploc = s(((l.location as Record<string, unknown> | undefined)?.tiploc as Record<string, unknown> | undefined)?.tiploc_id);
    if (!tiploc) return null;
    const loc: ScheduleLocation = { tiploc };
    const arr = vstpTime(l.scheduled_arrival_time), dep = vstpTime(l.scheduled_departure_time), pass = vstpTime(l.scheduled_pass_time);
    const parr = vstpTime(l.public_arrival_time), pdep = vstpTime(l.public_departure_time);
    if (arr) loc.arr = arr;
    if (dep) loc.dep = dep;
    if (pass) loc.pass = pass;
    if (parr && parr !== '0000') loc.publicArr = parr;
    if (pdep && pdep !== '0000') loc.publicDep = pdep;
    const plat = s(l.CIF_platform);
    if (plat) loc.platform = plat;
    locations.push(loc);
  }
  const days = s(sched.schedule_days_runs) ?? '';
  if (!/^[01]{7}$/.test(days) || locations.length < 2) return null;
  return {
    kind: 'create',
    rec: {
      uid,
      stp,
      startDate,
      endDate: s(sched.schedule_end_date) ?? startDate,
      daysRuns: days,
      bankHoliday: s(sched.CIF_bank_holiday_running),
      trainStatus: s(sched.train_status),
      category: s(seg.CIF_train_category),
      headcode: s(seg.signalling_id),
      atoc: s(seg.atoc_code),
      powerType: s(seg.CIF_power_type),
      timingLoad: s(seg.CIF_timing_load),
      locations,
    },
  };
}
