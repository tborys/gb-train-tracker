/**
 * Darwin Push Port (JSON flavour) -> typed events (milestone 3).
 *
 * A Kafka message is an envelope whose `bytes` field holds the Push Port
 * message as JSON text: `{ ts, version, uR: { TS, schedule, deactivated, ... } }`
 * or a status `FailureResp`. Only what the train card and departure boards need
 * is kept:
 *  - schedule: rid, uid, ssd, trainId, toc, cancel reason, and the public calls
 *    (those with a public time) with their cancelled flag
 *  - TS (train status): per public call, forecast and actual arrival and
 *    departure, platform and whether it is hidden from passengers; the late reason
 *  - deactivated: the rid is no longer live
 *
 * The XML-to-JSON conversion leaves shapes that vary with the content: one
 * element is an object, several are an array; an element with attributes and
 * text keeps the text under the empty key "" (`plat: { "": "4", platsup: "true" }`,
 * while a bare platform is just `"4"`). Reason codes arrive as numeric strings,
 * with or without attributes. Times are London wall-clock `HH:MM` or `HH:MM:SS`
 * relative to the schedule start date (`ssd`); they are resolved to epoch ms here.
 */
import { addDays, londonToUtc } from '@gbtt/shared';

export interface DarwinCallSched {
  tpl: string;
  /** working time as sent, the call's key with rid + tpl (unique even on circular routes) */
  wt: string;
  pta: number | null;
  ptd: number | null;
  cancelled: boolean;
}

export interface DarwinSchedule {
  kind: 'schedule';
  rid: string;
  uid: string;
  ssd: string;
  trainId: string | null;
  toc: string | null;
  passenger: boolean;
  cancelReason: number | null;
  calls: DarwinCallSched[];
}

export interface DarwinCallStatus {
  tpl: string;
  wt: string;
  arrEt: number | null;
  arrAt: number | null;
  depEt: number | null;
  depAt: number | null;
  /** shown as "Delayed" (no usable estimate) */
  delayed: boolean;
  plat: string | null;
  /** platform not to be shown to passengers (platsup or cisPlatsup) */
  platHidden: boolean;
}

export interface DarwinStatus {
  kind: 'ts';
  rid: string;
  uid: string;
  ssd: string;
  lateReason: number | null;
  calls: DarwinCallStatus[];
}

export interface DarwinDeactivated {
  kind: 'deactivated';
  rid: string;
}

export type DarwinEvent = DarwinSchedule | DarwinStatus | DarwinDeactivated;

export interface DarwinParseResult {
  events: DarwinEvent[];
  /** the message could not be read at all, or an element we use was missing its keys */
  malformed: number;
  /** status responses (FailureResp, HBOK) and update types we do not use */
  ignored: number;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const truthy = (v: unknown): boolean => v === true || v === 'true';
/** text of an element that may carry attributes */
const text = (v: unknown): string | null => (isObj(v) ? str(v['']) : str(v));

export function reasonCode(v: unknown): number | null {
  const t = text(v);
  if (!t || !/^\d{1,4}$/.test(t)) return null;
  return Number(t);
}

/** "HH:MM" or "HH:MM:SS" -> minutes after midnight (fractional), or null */
export function minutesOf(t: unknown): number | null {
  if (typeof t !== 'string') return null;
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi + Number(m[3] ?? 0) / 60;
}

const DAY_MIN = 1440;

/** absolute ms of a time of day on ssd + whole days, picking the day whose instant is nearest `ref` (ms) */
function nearest(ssd: string, mins: number, ref: number, minDay = 0): number {
  let best = londonToUtc(ssd, mins + minDay * DAY_MIN);
  for (let d = minDay + 1; d <= 2; d++) {
    const t = londonToUtc(ssd, mins + d * DAY_MIN);
    if (Math.abs(t - ref) < Math.abs(best - ref)) best = t;
  }
  return best;
}

/** a time-of-day field resolved against a reference instant (within +-12 h) */
function near(v: unknown, ssd: string, ref: number): number | null {
  const m = minutesOf(v);
  return m === null ? null : nearest(addDays(ssd, -1), m, ref);
}

const wtOf = (l: Obj): string | null => str(l.wtd) ?? str(l.wta) ?? str(l.wtp);

/** every location of a schedule; the JSON groups them by type (OR, IP, PP, DT, ...), so order is rebuilt from times */
function scheduleLocations(s: Obj): Obj[] {
  const raw: Obj[] = [];
  for (const k of ['OR', 'OPOR', 'IP', 'OPIP', 'PP', 'DT', 'OPDT']) for (const l of list(s[k])) if (isObj(l)) raw.push(l);
  return raw;
}

function parseSchedule(s: unknown): DarwinSchedule | null {
  if (!isObj(s)) return null;
  const rid = str(s.rid);
  const uid = str(s.uid);
  const ssd = str(s.ssd);
  if (!rid || !uid || !ssd || !/^\d{4}-\d{2}-\d{2}$/.test(ssd)) return null;
  const locs = scheduleLocations(s);
  // the origin's working departure anchors the day; later calls before it in the day are after midnight
  const origin = [...list(s.OR), ...list(s.OPOR)].find(isObj);
  const anchor = minutesOf(origin?.wtd) ?? 0;
  const abs = (v: unknown): number | null => {
    const m = minutesOf(v);
    if (m === null) return null;
    // more than 6 h before the origin's time means the next day (Darwin's own rule for crossing midnight)
    return londonToUtc(ssd, m < anchor - 360 ? m + DAY_MIN : m);
  };
  const calls: DarwinCallSched[] = [];
  for (const l of locs) {
    const tpl = str(l.tpl);
    const wt = wtOf(l);
    if (!tpl || !wt) continue;
    const pta = abs(l.pta);
    const ptd = abs(l.ptd);
    if (pta === null && ptd === null) continue; // not a public call
    calls.push({ tpl, wt, pta, ptd, cancelled: truthy(l.can) });
  }
  calls.sort((a, b) => (a.ptd ?? a.pta ?? 0) - (b.ptd ?? b.pta ?? 0));
  return {
    kind: 'schedule',
    rid,
    uid,
    ssd,
    trainId: str(s.trainId),
    toc: str(s.toc),
    passenger: s.isPassengerSvc === undefined ? true : truthy(s.isPassengerSvc),
    cancelReason: reasonCode(s.cancelReason),
    calls,
  };
}

function parseStatus(ts: unknown, msgAt: number): DarwinStatus | null {
  if (!isObj(ts)) return null;
  const rid = str(ts.rid);
  const uid = str(ts.uid);
  const ssd = str(ts.ssd);
  if (!rid || !uid || !ssd || !/^\d{4}-\d{2}-\d{2}$/.test(ssd)) return null;
  const calls: DarwinCallStatus[] = [];
  for (const l of list(ts.Location)) {
    if (!isObj(l)) continue;
    const tpl = str(l.tpl);
    const wt = wtOf(l);
    // public calls only: passing points and operational stops are not on the card or boards
    if (!tpl || !wt || (!str(l.pta) && !str(l.ptd))) continue;
    // the scheduled time sits on ssd or the day after; the one nearest the message is the right day
    const wtMin = minutesOf(wt);
    if (wtMin === null) continue;
    const sched = nearest(ssd, wtMin, msgAt);
    const arr = isObj(l.arr) ? l.arr : {};
    const dep = isObj(l.dep) ? l.dep : {};
    const plat = l.plat;
    calls.push({
      tpl,
      wt,
      arrEt: near(arr.et, ssd, sched),
      arrAt: near(arr.at, ssd, sched),
      depEt: near(dep.et, ssd, sched),
      depAt: near(dep.at, ssd, sched),
      delayed: truthy(arr.delayed) || truthy(dep.delayed) || truthy(arr.etUnknown) || truthy(dep.etUnknown),
      plat: text(plat),
      platHidden: isObj(plat) && (truthy(plat.platsup) || truthy(plat.cisPlatsup)),
    });
  }
  return { kind: 'ts', rid, uid, ssd, lateReason: reasonCode(ts.LateReason), calls };
}

/** Parse the inner Push Port JSON. `fallbackAt` is used when the message has no usable `ts`. */
export function parsePushPort(inner: string, fallbackAt: number): DarwinParseResult {
  const out: DarwinParseResult = { events: [], malformed: 0, ignored: 0 };
  let o: unknown;
  try {
    o = JSON.parse(inner);
  } catch {
    out.malformed++;
    return out;
  }
  if (!isObj(o)) {
    out.malformed++;
    return out;
  }
  const ur = o.uR;
  if (!isObj(ur)) {
    out.ignored++; // FailureResp (status heartbeat) or snapshot types we do not use
    return out;
  }
  const at = typeof o.ts === 'string' ? Date.parse(o.ts) : NaN;
  const msgAt = Number.isFinite(at) ? at : fallbackAt;
  let used = false;
  for (const s of list(ur.schedule)) {
    used = true;
    const e = parseSchedule(s);
    if (e) out.events.push(e);
    else out.malformed++;
  }
  for (const t of list(ur.TS)) {
    used = true;
    const e = parseStatus(t, msgAt);
    if (e) out.events.push(e);
    else out.malformed++;
  }
  for (const d of list(ur.deactivated)) {
    used = true;
    const rid = isObj(d) ? str(d.rid) : null;
    if (rid) out.events.push({ kind: 'deactivated', rid });
    else out.malformed++;
  }
  if (!used) out.ignored++;
  return out;
}

/** Parse one Kafka message value (the JSON envelope). */
export function parseEnvelope(value: string, fallbackAt: number): DarwinParseResult {
  let env: unknown;
  try {
    env = JSON.parse(value);
  } catch {
    return { events: [], malformed: 1, ignored: 0 };
  }
  if (!isObj(env) || typeof env.bytes !== 'string') return { events: [], malformed: 1, ignored: 0 };
  return parsePushPort(env.bytes, fallbackAt);
}
