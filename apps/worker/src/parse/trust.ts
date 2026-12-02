/**
 * TRUST train movement messages (TRAIN_MVT_ALL_TOC), types 0001-0008.
 * Body: JSON array of {"header": {"msg_type": "0003", ...}, "body": {...}}.
 * Timestamps are converted to real UTC (see trust-time.ts). Malformed entries
 * are counted and skipped, never thrown.
 */
import { trustToUtc } from './trust-time.ts';

export type TrustEvent =
  | {
      type: 'activation';
      trainId: string;
      trainUid: string;
      scheduleStartDate: string;
      scheduleEndDate?: string;
      scheduleType: string;
      scheduleSource: string;
      originStanox: string;
      originDep: number;
      tocId: string;
      serviceCode?: string;
      msgTime: number;
    }
  | { type: 'cancellation'; trainId: string; stanox: string; at: number; reasonCode?: string; canxType?: string; msgTime: number }
  | {
      type: 'movement';
      trainId: string;
      eventType: 'ARRIVAL' | 'DEPARTURE';
      stanox: string;
      actual: number;
      planned?: number;
      gbtt?: number;
      platform?: string;
      terminated: boolean;
      variationMin?: number;
      variationStatus?: string;
      nextReportStanox?: string;
      offRoute: boolean;
      correction: boolean;
      tocId?: string;
      msgTime: number;
    }
  | { type: 'reinstatement'; trainId: string; stanox: string; at: number; msgTime: number }
  | { type: 'change_of_origin'; trainId: string; stanox: string; at: number; msgTime: number }
  | { type: 'change_of_identity'; trainId: string; revisedTrainId: string; at: number; msgTime: number }
  | { type: 'change_of_location'; trainId: string; stanox: string; originalStanox?: string; at: number; msgTime: number };

export interface TrustParseResult {
  events: TrustEvent[];
  malformed: number;
  /** e.g. 0004 unidentified train, unknown types */
  ignored: number;
  byType: Record<string, number>;
}

const TRAIN_ID = /^[0-9A-Z]{10}$/;
const STANOX = /^\d{5}$/;
const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
function ts(v: unknown): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 1e12 ? trustToUtc(n) : undefined;
}

function need<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('missing');
  return v;
}

export function parseTrustItem(item: unknown): TrustEvent | 'ignored' | null {
  if (!item || typeof item !== 'object') return null;
  const { header, body } = item as { header?: Record<string, unknown>; body?: Record<string, unknown> };
  if (!header || !body || typeof body !== 'object') return null;
  const t = str(header.msg_type);
  const msgTime = ts(header.msg_queue_timestamp) ?? 0;
  try {
    const trainId = need(str(body.train_id));
    if (!TRAIN_ID.test(trainId)) return null;
    const stanoxOf = (v: unknown) => {
      const x = need(str(v));
      if (!STANOX.test(x)) throw new Error('stanox');
      return x;
    };
    switch (t) {
      case '0001': {
        const startDate = need(str(body.schedule_start_date));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null;
        const uid = need(str(body.train_uid));
        if (!/^[A-Z0-9 ]{5,6}$/.test(uid)) return null;
        return {
          type: 'activation',
          trainId,
          trainUid: uid.trim().padStart(6, ' ').trim(),
          scheduleStartDate: startDate,
          scheduleEndDate: str(body.schedule_end_date),
          scheduleType: str(body.schedule_type) ?? '',
          scheduleSource: str(body.schedule_source) ?? 'C',
          originStanox: stanoxOf(body.sched_origin_stanox ?? body.tp_origin_stanox),
          originDep: need(ts(body.origin_dep_timestamp)),
          tocId: str(body.toc_id) ?? '',
          serviceCode: str(body.train_service_code),
          msgTime,
        };
      }
      case '0002':
        return {
          type: 'cancellation',
          trainId,
          stanox: stanoxOf(body.loc_stanox),
          at: need(ts(body.canx_timestamp)),
          reasonCode: str(body.canx_reason_code),
          canxType: str(body.canx_type),
          msgTime,
        };
      case '0003': {
        const ev = str(body.event_type);
        if (ev !== 'ARRIVAL' && ev !== 'DEPARTURE') return null;
        const variation = str(body.timetable_variation);
        const status = str(body.variation_status);
        const v = variation !== undefined && /^\d+$/.test(variation) ? Number(variation) : undefined;
        return {
          type: 'movement',
          trainId,
          eventType: ev,
          stanox: stanoxOf(body.loc_stanox),
          actual: need(ts(body.actual_timestamp)),
          planned: ts(body.planned_timestamp),
          gbtt: ts(body.gbtt_timestamp),
          platform: str(body.platform),
          terminated: body.train_terminated === 'true' || body.train_terminated === true,
          variationMin: v === undefined ? undefined : status === 'EARLY' ? -v : v,
          variationStatus: status,
          nextReportStanox: str(body.next_report_stanox),
          offRoute: body.offroute_ind === 'true' || body.offroute_ind === true,
          correction: body.correction_ind === 'true' || body.correction_ind === true,
          tocId: str(body.toc_id),
          msgTime,
        };
      }
      case '0005':
        return { type: 'reinstatement', trainId, stanox: stanoxOf(body.loc_stanox), at: need(ts(body.reinstatement_timestamp)), msgTime };
      case '0006':
        return { type: 'change_of_origin', trainId, stanox: stanoxOf(body.loc_stanox), at: need(ts(body.coo_timestamp)), msgTime };
      case '0007': {
        const revised = need(str(body.revised_train_id));
        if (!TRAIN_ID.test(revised)) return null;
        return { type: 'change_of_identity', trainId, revisedTrainId: revised, at: ts(body.event_timestamp) ?? msgTime, msgTime };
      }
      case '0008':
        return {
          type: 'change_of_location',
          trainId,
          stanox: stanoxOf(body.loc_stanox),
          originalStanox: str(body.original_loc_stanox),
          at: ts(body.event_timestamp) ?? msgTime,
          msgTime,
        };
      default:
        return 'ignored';
    }
  } catch {
    return null;
  }
}

export function parseTrustBody(body: string): TrustParseResult {
  const out: TrustParseResult = { events: [], malformed: 0, ignored: 0, byType: {} };
  let arr: unknown;
  try {
    arr = JSON.parse(body);
  } catch {
    out.malformed++;
    return out;
  }
  for (const item of Array.isArray(arr) ? arr : [arr]) {
    const e = parseTrustItem(item);
    if (e === null) out.malformed++;
    else if (e === 'ignored') out.ignored++;
    else {
      out.events.push(e);
      out.byType[e.type] = (out.byType[e.type] ?? 0) + 1;
    }
  }
  return out;
}

/** Headcode (signalling id) embedded in a 10-character TRUST train id. */
export function headcodeFromTrainId(trainId: string): string {
  return trainId.slice(2, 6);
}
