/**
 * Times the read RPCs (supabase/migrations/*_read_api.sql) on live volumes:
 * starts a throwaway Supabase Postgres in Docker, loads a COPY of the worker's
 * SQLite the way the publisher would (public calls plus origin and
 * destination), then runs each RPC as anon under EXPLAIN ANALYZE.
 *
 *   sqlite3 -readonly "file:data/gbtt.sqlite?mode=ro" ".backup /tmp/gbtt-copy.sqlite"
 *   node scripts/measure-read-api.ts /tmp/gbtt-copy.sqlite
 *
 * MEASURE_KEEP=1 keeps the loaded database running for ad hoc queries before timing.
 *
 * Never point it at the live file: it opens the copy read-only, but a copy keeps
 * the worker's WAL out of the way.
 */
import { DatabaseSync } from 'node:sqlite';
import { tileKey } from '@gbtt/shared';
import { startTestDb } from '../tests/support/test-db.ts';
import type postgres from 'postgres';

type Row = Record<string, string | number | null>;
const ts = (v: unknown) => (v === null || v === undefined ? null : new Date(Number(v)));

export async function loadSqlite(sql: postgres.Sql, file: string): Promise<Record<string, number>> {
  const db = new DatabaseSync(file, { readOnly: true });
  const counts: Record<string, number> = {};
  async function copy(table: string, rows: Iterable<Row>, map: (r: Row) => Record<string, unknown>) {
    let batch: Record<string, unknown>[] = [];
    let n = 0;
    const flush = async () => {
      if (batch.length) await sql`insert into ${sql(table)} ${sql(batch as never)}`;
      n += batch.length;
      batch = [];
    };
    for (const r of rows) {
      batch.push(map(r));
      if (batch.length === 4000) await flush();
    }
    await flush();
    counts[table] = n;
  }
  await copy('location', db.prepare('SELECT * FROM location').iterate() as Iterable<Row>, (r) => ({
    tiploc: r.tiploc, stanox: r.stanox, crs: r.crs, name: r.name, lat: r.lat, lon: r.lon, is_station: r.is_station === 1,
  }));
  await copy('service', db.prepare('SELECT * FROM service').iterate() as Iterable<Row>, (r) => ({
    service_id: r.service_id, train_uid: r.train_uid, run_date: r.run_date, headcode: r.headcode, atoc_code: r.atoc_code,
    operator_name: r.operator_name, train_category: r.train_category, origin_tiploc: r.origin_tiploc, destination_tiploc: r.destination_tiploc,
    origin_dep: ts(r.origin_dep), dest_arr: ts(r.dest_arr), status: r.status, delay_min: r.delay_min, last_report_at: ts(r.last_report_at),
    cancelled_at_tiploc: r.cancelled_at_tiploc, ended_at: ts(r.ended_at),
  }));
  const calls = db.prepare(
    `SELECT * FROM (SELECT c.*, row_number() OVER w AS rn, count(*) OVER (PARTITION BY service_id) AS n
       FROM service_call c WINDOW w AS (PARTITION BY service_id ORDER BY seq)) WHERE is_public = 1 OR rn = 1 OR rn = n`,
  );
  await copy('service_call', calls.iterate() as Iterable<Row>, (r) => ({
    service_id: r.service_id, seq: r.seq, tiploc: r.tiploc, platform: r.platform, is_public: r.is_public === 1,
    arr_sched: ts(r.arr_sched), dep_sched: ts(r.dep_sched), arr_actual: ts(r.arr_actual), dep_actual: ts(r.dep_actual), cancelled: r.cancelled === 1,
  }));
  await copy('train_position', db.prepare('SELECT * FROM train_position').iterate() as Iterable<Row>, (r) => ({
    service_id: r.service_id, lat: r.lat, lon: r.lon, bearing: r.bearing, method: r.method, observed_at: ts(r.observed_at),
    computed_at: ts(r.computed_at), tile: tileKey(Number(r.lat), Number(r.lon)), position_text: r.position_text,
    from_tiploc: r.from_tiploc, to_tiploc: r.to_tiploc, delay_min: r.delay_min,
  }));
  await copy('worker_heartbeat', db.prepare('SELECT * FROM worker_heartbeat').iterate() as Iterable<Row>, (r) => {
    const stats = JSON.parse(String(r.stats)) as Record<string, number>;
    return { component: r.component, last_seen: ts(r.last_seen), last_feed_at: ts(stats.last_feed_at), mode: r.mode, stats };
  });
  db.close();
  await sql`analyze`;
  return counts;
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('usage: node scripts/measure-read-api.ts <copy of gbtt.sqlite>');
  const t0 = Date.now();
  const db = await startTestDb();
  try {
    const counts = await loadSqlite(db.sql, file);
    console.log(`loaded in ${((Date.now() - t0) / 1000).toFixed(0)} s:`, counts);
    // The copy was taken a few minutes ago; shift every timestamp so "now" is the copy's newest report.
    const [{ lag }] = (await db.sql`select extract(epoch from now() - max(observed_at))::int as lag from train_position`) as unknown as [{ lag: number }];
    await db.sql.unsafe(`
      update service set origin_dep = origin_dep + interval '${lag} seconds', dest_arr = dest_arr + interval '${lag} seconds',
        last_report_at = last_report_at + interval '${lag} seconds', ended_at = ended_at + interval '${lag} seconds';
      update service_call set arr_sched = arr_sched + interval '${lag} seconds', dep_sched = dep_sched + interval '${lag} seconds',
        arr_actual = arr_actual + interval '${lag} seconds', dep_actual = dep_actual + interval '${lag} seconds';
      update train_position set observed_at = observed_at + interval '${lag} seconds', computed_at = computed_at + interval '${lag} seconds';
      update worker_heartbeat set last_seen = last_seen + interval '${lag} seconds', last_feed_at = last_feed_at + interval '${lag} seconds';`);
    await db.sql`vacuum analyze`;
    const [busy] = await db.sql`select tile, count(*)::int n from train_position group by tile order by n desc limit 1`;
    const [svc] = await db.sql`select service_id from service_call group by service_id order by count(*) desc limit 1`;
    const [hc] = await db.sql`select headcode from service where run_date = (now() at time zone 'Europe/London')::date group by headcode order by count(*) desc limit 1`;
    if (process.env.MEASURE_KEEP) {
      console.log(`kept running: ${db.url} (Ctrl-C to stop)`);
      await new Promise((r) => process.once('SIGINT', r));
    }
    const cases: [string, string][] = [
      ['snapshot (national)', 'select public.snapshot()'],
      [`snapshot (busiest tile ${busy!.tile})`, `select public.snapshot(array['${busy!.tile}'])`],
      [`service_card (${svc!.service_id}, longest)`, `select public.service_card('${svc!.service_id}')`],
      ['departures (CLJ)', "select public.departures('CLJ')"],
      ['departures (VIC)', "select public.departures('VIC')"],
      ['stations', 'select public.stations()'],
      ['departures (WAT)', "select public.departures('WAT')"],
      ['search_stations (YRK)', "select public.search_stations('YRK')"],
      ['search_stations (clapham)', "select public.search_stations('clapham')"],
      ['search_stations (Edinbrugh, typo)', "select public.search_stations('Edinbrugh')"],
      [`search_trains (${hc!.headcode}, most repeated)`, `select public.search_trains('${hc!.headcode}')`],
      ['search_trains (1A, prefix)', "select public.search_trains('1A')"],
      ['search_journeys (YRK to WAT)', "select public.search_journeys('YRK', 'WAT')"],
      ['search_journeys (EDB to KGX)', "select public.search_journeys('EDB', 'KGX')"],
      ['search_journeys (CLJ to VIC)', "select public.search_journeys('CLJ', 'VIC')"],
    ];
    for (const [label, q] of cases) {
      const times: number[] = [];
      let bytes = 0;
      for (let i = 0; i < 7; i++) {
        await db.sql.begin(async (tx) => {
          await tx.unsafe('set local role anon');
          const rows = await tx.unsafe(`explain (analyze, format json) ${q}`);
          const plan = (rows[0] as Record<string, [{ 'Execution Time': number }]>)['QUERY PLAN']![0];
          times.push(plan['Execution Time']);
          if (i === 0) {
            const [out] = await tx.unsafe(q);
            bytes = JSON.stringify(Object.values(out as object)[0]).length;
          }
        });
      }
      times.sort((a, b) => a - b);
      console.log(`${label.padEnd(48)} median ${times[3]!.toFixed(1)} ms, max ${times[6]!.toFixed(1)} ms, ${(bytes / 1024).toFixed(1)} KB`);
    }
  } finally {
    await db.stop();
  }
}

if (import.meta.main) await main();
