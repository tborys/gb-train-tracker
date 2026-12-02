/**
 * The end to end data set: seven stations and six services in one z8 tile
 * around York, with times relative to the moment it is written, so it is
 * always "now" when a spec runs. Every spec file reseeds in `beforeAll`.
 *
 *  - LIVE  1A23 running, on time, train describer position (a live marker)
 *  - LATE  2B45 running, 12 min late, interpolated 4 min ago (an estimated marker)
 *  - CANC  1C67 cancelled at its origin; it has a position row the map must not show
 *  - DUP1  2D89 terminated this morning; also has a position row the map must not show
 *  - DUP2  2D89 the same headcode, not started yet: the duplicate-headcode case
 *  - GLD1  1E01 not started yet and expected 3 min late by TRUST, Guildford to Waterloo via York.
 *          Darwin knows it (milestone 3): 5 min late at York, moved from platform 1 to 4 there,
 *          "Delayed" into Waterloo, with a late running reason
 *  - CANC also has a Darwin cancellation reason
 *
 * York and Guildford have departures in the next 90 minutes.
 */
import postgres from 'postgres';
import { londonParts, MIN, tileKey } from '@gbtt/shared';

export const STATIONS = {
  YORK: { crs: 'YRK', name: 'York', lat: 51.3185, lon: -0.5569 },
  GUILDFD: { crs: 'GLD', name: 'Guildford', lat: 51.237, lon: -0.5804 },
  WATRLMN: { crs: 'WAT', name: 'London Waterloo', lat: 51.5031, lon: -0.1132 },
  BSNGSTK: { crs: 'BSK', name: 'Basingstoke', lat: 51.2681, lon: -1.0874 },
  CLPHMJN: { crs: 'CLJ', name: 'Clapham Junction', lat: 51.4643, lon: -0.1704 },
  BYFLENH: { crs: 'BFN', name: 'Byfleet & New Haw', lat: 51.3497, lon: -0.4812 },
  SURBITN: { crs: 'SUR', name: 'Surbiton', lat: 51.3925, lon: -0.3041 },
} as const;

/** No trains call here. "Waterloo" ranks it above London Waterloo, as the real station list does. */
export const DECOY_STATION = { tiploc: 'WLOO', crs: 'WLO', name: 'Waterloo (Merseyside)', lat: 53.4751, lon: -3.0251 } as const;
/**
 * No trains call at these either. "London" ranks them above London Waterloo, as
 * the real list ranks Blackfriars, London Bridge and Cannon Street first. Placed
 * far off the test map so they never count as dots in view.
 */
export const LONDON_DECOYS = [
  { tiploc: 'BLFR', crs: 'BFR', name: 'London Blackfriars', lat: 58.5, lon: -3.1 },
  { tiploc: 'LNDNBDE', crs: 'LBG', name: 'London Bridge', lat: 58.5, lon: -3.2 },
  { tiploc: 'CANONST', crs: 'CST', name: 'London Cannon Street', lat: 58.5, lon: -3.3 },
] as const;

export const SERVICES = {
  LIVE: { id: 'E2E:LIVE', headcode: '1A23' },
  LATE: { id: 'E2E:LATE', headcode: '2B45' },
  CANC: { id: 'E2E:CANC', headcode: '1C67' },
  DUP1: { id: 'E2E:DUP1', headcode: '2D89' },
  DUP2: { id: 'E2E:DUP2', headcode: '2D89' },
  GLD1: { id: 'E2E:GLD1', headcode: '1E01' },
} as const;

/** Where the positioned trains are; LIVE and LATE are the only ones the map shows. */
export const POSITIONS = {
  LIVE: { lat: 51.37, lon: -0.39, bearing: 60, method: 'td_berth', ageMs: 30_000, text: 'between Byfleet & New Haw and Surbiton', delay: 0 },
  LATE: { lat: 51.42, lon: -0.25, bearing: 70, method: 'trust_interp', ageMs: 4 * MIN, text: 'approaching Clapham Junction', delay: 12 },
  CANC: { lat: 51.2681, lon: -1.0874, bearing: 80, method: 'trust_at', ageMs: MIN, text: 'at Basingstoke', delay: null },
  DUP1: { lat: 51.237, lon: -0.5804, bearing: 190, method: 'trust_at', ageMs: MIN, text: 'at Guildford', delay: 0 },
} as const;

export const TILE = tileKey(STATIONS.YORK.lat, STATIONS.YORK.lon);

type Tiploc = keyof typeof STATIONS;
/** One calling point. Times are minutes from now; `actual` means it was reported, `late` minutes after the schedule. */
type Call = {
  t: Tiploc; arr?: number; dep?: number; plat?: string; actual?: boolean; late?: number; cancelled?: boolean;
  /** Darwin: forecast minutes late, the live platform, "Delayed" */
  exp?: number; platLive?: string; delayed?: boolean;
};

/** Darwin reason texts as `npm run darwin:reasons` loads them (made-up wording for the tests). */
export const REASONS = {
  late: { code: 101, text: 'This train has been delayed by a late running train being in front of this one' },
  cancel: { code: 200, text: 'This train has been cancelled because of a shortage of train crew' },
} as const;

interface ServiceSeed {
  key: keyof typeof SERVICES;
  status: 'scheduled' | 'activated' | 'running' | 'terminated' | 'cancelled';
  delay: number | null;
  calls: Call[];
  cancelledAt?: Tiploc;
  endedMin?: number;
  darwin?: { rid: string; lateReason?: number; cancelReason?: number };
}

const SEED: ServiceSeed[] = [
  {
    key: 'LIVE',
    status: 'running',
    delay: 0,
    calls: [
      { t: 'YORK', dep: -20, plat: '2', actual: true },
      { t: 'BYFLENH', arr: -15, dep: -14, actual: true },
      { t: 'SURBITN', arr: 2, dep: 3, plat: '1' },
      { t: 'CLPHMJN', arr: 12, dep: 13, plat: '10' },
      { t: 'WATRLMN', arr: 20, plat: '7' },
    ],
  },
  {
    key: 'LATE',
    status: 'running',
    delay: 12,
    calls: [
      { t: 'GUILDFD', dep: -40, plat: '6', actual: true, late: 12 },
      { t: 'YORK', arr: -30, dep: -29, plat: '4', actual: true, late: 12 },
      { t: 'SURBITN', arr: -14, dep: -13, actual: true, late: 12 },
      { t: 'CLPHMJN', arr: -4, dep: -3, plat: '9' },
      { t: 'WATRLMN', arr: 5, plat: '12' },
    ],
  },
  {
    key: 'CANC',
    status: 'cancelled',
    delay: null,
    cancelledAt: 'BSNGSTK',
    endedMin: -5,
    darwin: { rid: '202611180000003', cancelReason: REASONS.cancel.code },
    calls: [
      { t: 'BSNGSTK', dep: 25, plat: '1', cancelled: true },
      { t: 'YORK', arr: 44, dep: 45, plat: '2', cancelled: true },
      { t: 'WATRLMN', arr: 75, cancelled: true },
    ],
  },
  {
    key: 'DUP1',
    status: 'terminated',
    delay: 0,
    endedMin: -108,
    calls: [
      { t: 'YORK', dep: -120, plat: '3', actual: true },
      { t: 'GUILDFD', arr: -108, plat: '2', actual: true },
    ],
  },
  {
    key: 'DUP2',
    status: 'activated',
    delay: 0,
    calls: [
      { t: 'YORK', dep: 15, plat: '3' },
      { t: 'GUILDFD', arr: 27, plat: '2' },
    ],
  },
  {
    key: 'GLD1',
    status: 'activated',
    delay: 3,
    darwin: { rid: '202611180000001', lateReason: REASONS.late.code },
    calls: [
      { t: 'GUILDFD', dep: 10, plat: '5', exp: 4, platLive: '5' },
      { t: 'YORK', arr: 17, dep: 18, plat: '1', exp: 5, platLive: '4' },
      { t: 'SURBITN', arr: 32, dep: 33, plat: '2', exp: 4 },
      { t: 'WATRLMN', arr: 50, plat: '8', delayed: true },
    ],
  },
];

const at = (now: number, min: number | undefined) => (min === undefined ? null : new Date(now + min * MIN));

/** Replace everything the web app reads with the data set above. Connects as `postgres`, as the worker does. */
export async function seed(dbUrl: string, now = Date.now()): Promise<void> {
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      await tx`truncate public.share, public.share_created, public.train_position, public.service_call, public.service, public.location, public.worker_heartbeat, public.darwin_reason`;
      for (const [kind, r] of Object.entries(REASONS)) await tx`insert into public.darwin_reason (kind, code, text) values (${kind}, ${r.code}, ${r.text})`;
      for (const [tiploc, s] of Object.entries(STATIONS))
        await tx`insert into public.location (tiploc, stanox, crs, name, lat, lon, is_station) values (${tiploc}, ${'9' + s.crs}, ${s.crs}, ${s.name}, ${s.lat}, ${s.lon}, true)`;
      for (const d of [DECOY_STATION, ...LONDON_DECOYS])
        await tx`insert into public.location (tiploc, stanox, crs, name, lat, lon, is_station) values (${d.tiploc}, ${'9' + d.crs}, ${d.crs}, ${d.name}, ${d.lat}, ${d.lon}, true)`;
      const runDate = londonParts(now).date;
      for (const s of SEED) {
        const { id, headcode } = SERVICES[s.key];
        const first = s.calls[0]!, last = s.calls.at(-1)!;
        const reported = s.calls.filter((c) => c.actual).at(-1);
        await tx`insert into public.service (service_id, train_uid, run_date, headcode, atoc_code, operator_name, train_category, origin_tiploc, destination_tiploc,
            origin_dep, dest_arr, status, delay_min, last_report_at, cancelled_at_tiploc, ended_at, darwin_rid, late_reason, cancel_reason)
          values (${id}, ${'E' + s.key}, ${runDate}, ${headcode}, 'SW', 'South Western Railway', 'OO', ${first.t}, ${last.t},
            ${at(now, first.dep)}, ${at(now, last.arr)}, ${s.status}, ${s.delay}, ${reported ? at(now, (reported.dep ?? reported.arr)! + (reported.late ?? 0)) : null},
            ${s.cancelledAt ?? null}, ${at(now, s.endedMin)}, ${s.darwin?.rid ?? null}, ${s.darwin?.lateReason ?? null}, ${s.darwin?.cancelReason ?? null})`;
        for (const [i, c] of s.calls.entries()) {
          const late = c.late ?? 0;
          const exp = (m: number | undefined) => (c.exp === undefined || m === undefined ? null : at(now, m + c.exp));
          await tx`insert into public.service_call (service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched, arr_actual, dep_actual, cancelled,
              arr_expected, dep_expected, delayed, platform_live)
            values (${id}, ${i + 1}, ${c.t}, ${c.plat ?? null}, true, ${at(now, c.arr)}, ${at(now, c.dep)},
              ${c.actual && c.arr !== undefined ? at(now, c.arr + late) : null}, ${c.actual && c.dep !== undefined ? at(now, c.dep + late) : null}, ${c.cancelled ?? false},
              ${exp(c.arr)}, ${exp(c.dep)}, ${c.delayed ?? false}, ${c.platLive ?? null})`;
        }
      }
      for (const [key, p] of Object.entries(POSITIONS)) await writePosition(tx, SERVICES[key as keyof typeof POSITIONS].id, { ...p, observedAt: now - p.ageMs }, now);
      await tx`insert into public.worker_heartbeat (component, last_seen, last_feed_at, mode) values ('feed-worker', ${new Date(now)}, ${new Date(now)}, 'live')`;
    });
  } finally {
    await sql.end();
  }
}

export interface PositionWrite {
  lat: number;
  lon: number;
  bearing: number;
  method: string;
  observedAt: number;
  text: string;
  delay: number | null;
}

/** Upsert one `train_position` row, as the worker's publisher does. */
export async function writePosition(sql: postgres.Sql | postgres.TransactionSql, serviceId: string, p: PositionWrite, now = Date.now()): Promise<void> {
  await sql`insert into public.train_position (service_id, lat, lon, bearing, method, observed_at, computed_at, tile, position_text, delay_min)
    values (${serviceId}, ${p.lat}, ${p.lon}, ${p.bearing}, ${p.method}, ${new Date(p.observedAt)}, ${new Date(now)}, ${tileKey(p.lat, p.lon)}, ${p.text}, ${p.delay})
    on conflict (service_id) do update set lat = excluded.lat, lon = excluded.lon, bearing = excluded.bearing, method = excluded.method,
      observed_at = excluded.observed_at, computed_at = excluded.computed_at, tile = excluded.tile, position_text = excluded.position_text, delay_min = excluded.delay_min`;
}

/** Keep the paused banner away during a long run: the heartbeat goes stale after 2 min. */
export async function beat(dbUrl: string): Promise<void> {
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  try {
    await sql`update public.worker_heartbeat set last_seen = now(), last_feed_at = now()`;
  } finally {
    await sql.end();
  }
}
