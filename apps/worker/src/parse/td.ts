/**
 * Train Describer C-class messages (TD_ALL_SIG_AREA). A STOMP message body is
 * a JSON array of objects like {"CA_MSG": {...}}. S-class (signalling) messages
 * are ignored. Malformed entries are counted and skipped, never thrown.
 */
export type TdEvent =
  | { type: 'CA'; area: string; from: string; to: string; descr: string; time: number }
  | { type: 'CB'; area: string; from: string; descr: string; time: number }
  | { type: 'CC'; area: string; to: string; descr: string; time: number }
  | { type: 'CT'; area: string; reportTime: string; time: number };

export interface TdParseResult {
  events: TdEvent[];
  malformed: number;
  ignored: number;
}

const AREA = /^[A-Z0-9]{2}$/;
const BERTH = /^[A-Z0-9*#:]{4}$/i;
const DESCR = /^[A-Z0-9*#:\- ]{4}$/i;

function time(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 1e12 ? n : null;
}
const s = (v: unknown) => (typeof v === 'string' ? v : null);

export function parseTdItem(item: unknown): TdEvent | 'ignored' | null {
  if (!item || typeof item !== 'object') return null;
  const [key, raw] = Object.entries(item as Record<string, unknown>)[0] ?? [];
  if (!key || !raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (/^S[FGH]_MSG$/.test(key)) return 'ignored';
  const area = s(m.area_id);
  const t = time(m.time);
  if (!area || !AREA.test(area) || t === null) return null;
  switch (key) {
    case 'CA_MSG': {
      const from = s(m.from), to = s(m.to), descr = s(m.descr);
      if (!from || !to || !descr || !BERTH.test(from) || !BERTH.test(to) || !DESCR.test(descr)) return null;
      return { type: 'CA', area, from, to, descr, time: t };
    }
    case 'CB_MSG': {
      const from = s(m.from), descr = s(m.descr);
      if (!from || !descr || !BERTH.test(from) || !DESCR.test(descr)) return null;
      return { type: 'CB', area, from, descr, time: t };
    }
    case 'CC_MSG': {
      const to = s(m.to), descr = s(m.descr);
      if (!to || !descr || !BERTH.test(to) || !DESCR.test(descr)) return null;
      return { type: 'CC', area, to, descr, time: t };
    }
    case 'CT_MSG': {
      const rt = s(m.report_time);
      if (!rt || !/^\d{4}$/.test(rt)) return null;
      return { type: 'CT', area, reportTime: rt, time: t };
    }
    default:
      return 'ignored';
  }
}

export function parseTdBody(body: string): TdParseResult {
  const out: TdParseResult = { events: [], malformed: 0, ignored: 0 };
  let arr: unknown;
  try {
    arr = JSON.parse(body);
  } catch {
    out.malformed++;
    return out;
  }
  for (const item of Array.isArray(arr) ? arr : [arr]) {
    const e = parseTdItem(item);
    if (e === null) out.malformed++;
    else if (e === 'ignored') out.ignored++;
    else out.events.push(e);
  }
  return out;
}

/** A 4-character description that looks like a passenger/freight headcode. */
export function isHeadcode(descr: string): boolean {
  return /^\d[A-Z]\d{2}$/.test(descr) && descr !== '0000';
}
