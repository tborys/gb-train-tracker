/**
 * Darwin (National Rail) call data merged onto our calls (milestone 3, M3-T3).
 *
 * The worker keeps Darwin's per-call state in SQLite `darwin_call`, keyed by
 * RID + TIPLOC + working time as Darwin sends it ("18:11:30"). Our calls
 * (`service_call`) carry the same timetable's working times as epoch ms, so a
 * Darwin call belongs to the call at the same TIPLOC whose working time of day
 * matches. Both the worker publisher (SQLite -> Supabase) and the web app's
 * local SQLite source use this, so the two read the same.
 *
 * Merge rules: Darwin's forecast is the expected time; an actual time from
 * TRUST wins over Darwin's; a cancellation from either source cancels the call;
 * Darwin's platform is the live one, and a platform Darwin hides is not shown.
 */
import { londonParts } from './time.ts';

export interface DarwinCall {
  tpl: string;
  /** working time as Darwin sent it, "HH:MM" or "HH:MM:SS" */
  wt: string;
  arrEt: number | null;
  arrAt: number | null;
  depEt: number | null;
  depAt: number | null;
  /** "Delayed": Darwin has no usable estimate */
  delayed: boolean;
  plat: string | null;
  platHidden: boolean;
  cancelled: boolean;
}

/** The Darwin values one of our calls takes. */
export interface DarwinFields {
  arrExpected: number | null;
  depExpected: number | null;
  arrActual: number | null;
  depActual: number | null;
  delayed: boolean;
  platformLive: string | null;
  platformHidden: boolean;
  cancelled: boolean;
}

/** a working time this far from ours (minutes) is a different call, not a retimed one */
export const DARWIN_MATCH_MIN = 30;

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** A `darwin_call` row as SQLite returns it. */
export function darwinCallFromRow(r: Row): DarwinCall {
  return {
    tpl: String(r.tpl),
    wt: String(r.wt),
    arrEt: n(r.arr_et),
    arrAt: n(r.arr_at),
    depEt: n(r.dep_et),
    depAt: n(r.dep_at),
    delayed: Number(r.delayed) === 1,
    plat: r.plat == null ? null : String(r.plat),
    platHidden: Number(r.plat_hidden) === 1,
    cancelled: Number(r.cancelled) === 1,
  };
}

/** "HH:MM[:SS]" -> minutes after midnight, or null */
export function wtMinutes(wt: string): number | null {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(wt);
  return m ? Number(m[1]) * 60 + Number(m[2]) + Number(m[3] ?? 0) / 60 : null;
}

/** London minutes after midnight of an instant, seconds included */
function londonMinutes(ms: number): number {
  const p = londonParts(ms);
  return p.hour * 60 + p.minute + p.second / 60;
}

const circular = (a: number, b: number) => {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
};

/**
 * Pair each of our calls with its Darwin call: same TIPLOC, nearest working
 * time (within 30 min). A call's working time is its departure, or its arrival
 * at the destination, which is what Darwin keys on (wtd, else wta).
 * Each Darwin call is used once, so a train calling twice at a station keeps both.
 */
export function matchDarwinCalls(
  calls: ReadonlyArray<{ tiploc: string; arrSched?: number | null; depSched?: number | null }>,
  darwin: readonly DarwinCall[],
): Array<DarwinCall | undefined> {
  const byTpl = new Map<string, Array<{ d: DarwinCall; min: number | null; used: boolean }>>();
  for (const d of darwin) {
    let l = byTpl.get(d.tpl);
    if (!l) byTpl.set(d.tpl, (l = []));
    l.push({ d, min: wtMinutes(d.wt), used: false });
  }
  return calls.map((c) => {
    const cands = byTpl.get(c.tiploc);
    const t = c.depSched ?? c.arrSched;
    if (!cands || t == null) return undefined;
    const ours = londonMinutes(t);
    let best: (typeof cands)[number] | undefined;
    let bestD = Infinity;
    for (const x of cands) {
      if (x.used || x.min === null) continue;
      const d = circular(ours, x.min);
      if (d < bestD) [best, bestD] = [x, d];
    }
    if (!best || bestD > DARWIN_MATCH_MIN) return undefined;
    best.used = true;
    return best.d;
  });
}

/** The fields a matched Darwin call gives our call; `null` when there is none. */
export function darwinFields(d: DarwinCall | undefined): DarwinFields | null {
  if (!d) return null;
  return {
    arrExpected: d.arrEt,
    depExpected: d.depEt,
    arrActual: d.arrAt,
    depActual: d.depAt,
    delayed: d.delayed,
    platformLive: d.platHidden ? null : d.plat,
    platformHidden: d.platHidden,
    cancelled: d.cancelled,
  };
}

/** Keep the newest RID per service (a service rarely has two); rows carry `service_id`, `rid` and `updated_at`. */
export function latestRid<T extends { service_id: unknown; rid: unknown; updated_at: unknown }>(rows: readonly T[]): Map<string, string> {
  const best = new Map<string, { rid: string; at: number }>();
  for (const r of rows) {
    const id = String(r.service_id);
    const at = Number(r.updated_at);
    const cur = best.get(id);
    if (!cur || at > cur.at) best.set(id, { rid: String(r.rid), at });
  }
  return new Map([...best].map(([k, v]) => [k, v.rid]));
}
