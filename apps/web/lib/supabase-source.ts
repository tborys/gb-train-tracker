/**
 * Supabase data source (DATA_MODE=supabase): calls the read RPCs from
 * supabase/migrations/*_read_api.sql through PostgREST with the anon key.
 * The web app never opens a Postgres connection (design §5.4).
 */
import { isPaused, MIN, trackSegment, type RtTrain, type Place, type PositionMethod, type ServiceStatus, type Snapshot, type StationInfo, type TrainView } from '@gbtt/shared';
import type { DepartureRow, TrainSearchHit } from '@gbtt/shared/mock';
import { journeysByPair, type DataSource } from './source.ts';
import { toCallViews, toCard, toTrainView } from './shape.ts';

/** Calls one RPC by name with named arguments and returns its JSON result. */
export type RpcCaller = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

export function httpRpc(url: string, anonKey: string, fetchImpl: typeof fetch = fetch): RpcCaller {
  const base = url.replace(/\/+$/, '');
  return async (fn, args) => {
    const r = await fetchImpl(`${base}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: anonKey, authorization: `Bearer ${anonKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      cache: 'no-store',
    });
    if (!r.ok) throw new Error(`Supabase RPC ${fn} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  };
}

export function supabaseSourceFromEnv(env: Record<string, string | undefined>): DataSource {
  const url = env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('DATA_MODE=supabase needs SUPABASE_URL and SUPABASE_ANON_KEY (or the NEXT_PUBLIC_ versions)');
  return supabaseSource(httpRpc(url, key));
}

type J = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
const cutShort = (t: J) => (str(t.cut_short_at) ? { cutShortAt: str(t.cut_short_at) } : {});
const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
/** RPC timestamps are ISO strings. */
const ms = (v: unknown) => (v === null || v === undefined ? undefined : Date.parse(String(v)));
const list = (v: unknown) => (Array.isArray(v) ? (v as J[]) : []);

/** snapshot()'s `seg` has the Realtime shape; same rules as the local source (both ends, 30 s floor) */
function snapshotSegment(v: unknown) {
  const seg = v && typeof v === 'object' ? (v as Partial<NonNullable<RtTrain['seg']>>) : undefined;
  return trackSegment(str(seg?.f), str(seg?.t), num(seg?.r));
}

function trainFromRpc(t: J, now: number): TrainView | null {
  return toTrainView(
    {
      serviceId: String(t.id),
      headcode: str(t.hc),
      operator: str(t.op),
      origin: { tiploc: String(t.o ?? ''), name: str(t.on) ?? String(t.o ?? '?'), crs: str(t.oc) },
      destination: { tiploc: String(t.d ?? ''), name: str(t.dn) ?? String(t.d ?? '?'), crs: str(t.dc) },
      lat: Number(t.lat),
      lon: Number(t.lon),
      bearing: Number(t.brg),
      method: String(t.m) as PositionMethod,
      observedAt: ms(t.obs)!,
      positionText: String(t.pt),
      delayMin: num(t.dl),
      status: String(t.st) as ServiceStatus,
      segment: snapshotSegment(t.seg),
      powerType: str(t.pw),
      plannedClass: str(t.pc),
    },
    now,
  );
}

const station = (s: J): StationInfo => ({ tiploc: String(s.tiploc), name: String(s.name), crs: str(s.crs), lat: Number(s.lat), lon: Number(s.lon) });

export function supabaseSource(rpc: RpcCaller): DataSource {
  return {
    mode: 'supabase',
    async snapshot(now, tiles) {
      const r = (await rpc('snapshot', tiles ? { tiles } : {})) as J;
      const hb = (r.heartbeat ?? null) as J | null;
      const heartbeatAt = ms(hb?.last_seen) ?? null;
      const feedAt = ms(hb?.last_feed_at);
      const trains = list(r.trains)
        .map((t) => trainFromRpc(t, now))
        .filter((t): t is TrainView => t !== null);
      // Paused when the newest heartbeat or feed message is over 2 min old (design §3.4).
      const paused = isPaused(heartbeatAt, now) || (feedAt !== undefined && isPaused(feedAt, now));
      const snap: Snapshot = { mode: 'supabase', demo: hb?.mode === 'mock', generatedAt: now, heartbeatAt, paused, trains };
      return snap;
    },
    async stations() {
      return list(await rpc('stations', {})).map(station);
    },
    async card(serviceId, now) {
      const r = (await rpc('service_card', { service_id: serviceId })) as J | null;
      if (!r) return null;
      const s = r.service as J;
      const places = (r.places ?? {}) as Record<string, J>;
      const place = (tiploc: unknown): Place => {
        const p = places[String(tiploc ?? '')];
        return { tiploc: String(tiploc ?? ''), name: str(p?.name) ?? String(tiploc ?? '?'), crs: str(p?.crs) };
      };
      const delay = num(s.delay_min) ?? null;
      const calls = toCallViews(
        list(r.calls).map((c) => ({
          tiploc: String(c.tiploc),
          name: str(c.name),
          crs: str(c.crs),
          // `platform` is the one passengers see; `plat_booked` is set when Darwin moved the train
          platform: str(c.plat_booked) ?? str(c.platform),
          platformShown: str(c.platform),
          isPublic: c.public === true,
          arrSched: ms(c.arr_sched),
          depSched: ms(c.dep_sched),
          arrActual: ms(c.arr_actual),
          depActual: ms(c.dep_actual),
          arrExpected: ms(c.arr_exp),
          depExpected: ms(c.dep_exp),
          delayed: c.delayed === true,
          cancelled: c.cancelled === true,
        })),
        delay,
      );
      const origin = place(s.origin_tiploc);
      const destination = place(s.destination_tiploc);
      const p = (r.position ?? null) as J | null;
      const status = String(s.status) as ServiceStatus;
      const position = p
        ? toTrainView(
            {
              serviceId,
              headcode: str(s.headcode),
              operator: str(s.operator_name) ?? str(s.atoc_code),
              origin,
              destination,
              lat: Number(p.lat),
              lon: Number(p.lon),
              bearing: Number(p.bearing),
              method: String(p.method) as PositionMethod,
              observedAt: ms(p.observed_at)!,
              positionText: String(p.position_text),
              delayMin: num(p.delay_min),
              status,
              segment: trackSegment(str(p.from_tiploc), str(p.to_tiploc), num(p.run_ms)),
              powerType: str(r.powerType),
              plannedClass: str(r.plannedClass),
            },
            now,
          )
        : null;
      return toCard(
        {
          serviceId,
          headcode: str(s.headcode),
          operator: str(s.operator_name) ?? str(s.atoc_code),
          category: str(s.train_category),
          powerType: str(r.powerType),
          plannedClass: str(r.plannedClass),
          origin,
          destination,
          status,
          delayMin: delay,
          destArr: ms(s.dest_arr),
          endedAt: ms(s.ended_at),
          cancelledAt: s.cancelled_at_tiploc ? place(s.cancelled_at_tiploc) : undefined,
          darwin: r.darwin === true,
          cancelReason: str(r.cancelReason),
          lateReason: str(r.lateReason),
        },
        calls,
        position,
        now,
      );
    },
    async search(q) {
      const query = q.trim();
      if (query.length < 2) return { stations: [], trains: [] };
      const [stations, trains] = await Promise.all([
        rpc('search_stations', { q: query }),
        /^\d[a-z]\d{0,2}$/i.test(query) ? rpc('search_trains', { q: query }) : Promise.resolve([]),
      ]);
      return {
        stations: list(stations).map(station),
        trains: list(trains).map(
          (t): TrainSearchHit => ({
            serviceId: String(t.service_id),
            headcode: str(t.headcode) ?? '',
            operator: str(t.operator) ?? '',
            origin: str(t.origin) ?? '',
            destination: str(t.destination) ?? '',
            departs: ms(t.origin_dep) ?? 0,
            status: String(t.status),
            ...cutShort(t),
          }),
        ),
      };
    },
    async departures(crs) {
      return list(await rpc('departures', { crs })).map(
        (d): DepartureRow => ({
          serviceId: String(d.service_id),
          headcode: str(d.headcode) ?? '',
          operator: str(d.operator) ?? '',
          destination: str(d.destination) ?? '',
          schedDep: ms(d.dep_sched)!,
          // Darwin's forecast, else scheduled + delay (older databases send no dep_exp)
          expDep: ms(d.dep_exp) ?? ms(d.dep_sched)! + (num(d.delay_min) ?? 0) * MIN,
          platform: str(d.platform),
          cancelled: d.cancelled === true,
          ...(d.delayed === true ? { delayed: true } : {}),
          ...(str(d.plat_booked) ? { bookedPlatform: str(d.plat_booked) } : {}),
          ...(d.darwin === true ? { darwin: true } : {}),
          ...(str(d.reason) ? { reason: str(d.reason) } : {}),
        }),
      );
    },
    async journeys(fromCrs, toCrs, departAfter) {
      const args: J = { from_crs: fromCrs, to_crs: toCrs };
      if (departAfter !== null) args.depart_after = new Date(departAfter).toISOString();
      return list(await rpc('search_journeys', args)).map(journeyHit);
    },
    async journeysAny(fromCrs, toCrs, departAfter, now) {
      const args: J = { from_crs: fromCrs, to_crs: toCrs };
      if (departAfter !== null) args.depart_after = new Date(departAfter).toISOString();
      try {
        return list(await rpc('search_journeys_any', args)).map(journeyHit);
      } catch (e) {
        // the web app can deploy before 20261122100000_search_journeys_any.sql is applied
        if (!missingFunction(e)) throw e;
        return journeysByPair(this, fromCrs, toCrs, departAfter, now);
      }
    },
    async highlights() {
      return [];
    },
  };
}

/** PostgREST answers 404 (PGRST202) for a function the database does not have. */
function missingFunction(e: unknown): boolean {
  return e instanceof Error && /\b404\b|PGRST202|could not find the function/i.test(e.message);
}

function journeyHit(t: J): TrainSearchHit {
  return {
    serviceId: String(t.service_id),
    headcode: str(t.headcode) ?? '',
    operator: str(t.operator) ?? '',
    origin: str(t.origin) ?? '',
    destination: str(t.destination) ?? '',
    departs: ms(t.dep_sched) ?? 0,
    status: t.cancelled === true ? 'cancelled' : String(t.status),
    ...cutShort(t),
  };
}
