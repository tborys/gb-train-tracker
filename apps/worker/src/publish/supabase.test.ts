/**
 * Supabase publisher (milestone 2, M2-AC21) against a throwaway Supabase
 * Postgres in Docker: a mock-mode pipeline run is mirrored, a cancel and a
 * reinstate converge, an arrival ends a share, an outage recovers without
 * losing changes, a restart sends nothing twice, and the worker holds one
 * connection.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { addDays, HOUR, londonParts, MIN, plannedClass, tileKey } from '@gbtt/shared';
import { asRole, dbTestsUnavailable, startTestDb, type TestDb } from '../../../../tests/support/test-db.ts';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import { MockFeed } from '../mock/feed.ts';
import { memoryLogger } from '../log/logger.ts';
import { createRedactor } from '../log/redact.ts';
import type { LiveService } from '../engine/state.ts';
import type { PositionRow } from '../engine/positions.ts';
import { ScheduleStore } from '../schedule/store.ts';
import { materialiseWindow } from '../engine/scheduled-window.ts';
import { APP_NAME, SupabasePublisher } from './supabase.ts';
import { removedByRetention } from './retention.ts';

const skip = dbTestsUnavailable() ?? undefined;

/** A TCP proxy in front of the test database that can black-hole the connection (Supabase unreachable). */
function blackHoleProxy(port: number): Promise<{ url: (u: string) => string; block(): void; unblock(): void; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  let blocked = false;
  const server: Server = createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    if (blocked) return; // accept and never answer
    const upstream = connect(port, '127.0.0.1');
    sockets.add(upstream);
    upstream.on('close', () => (sockets.delete(upstream), client.destroy()));
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  const destroyAll = () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
  };
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const p = (server.address() as { port: number }).port;
      resolve({
        url: (u) => u.replace(/:(\d+)\/postgres$/, `:${p}/postgres`),
        block: () => ((blocked = true), destroyAll()),
        unblock: () => ((blocked = false), destroyAll()),
        close: () => new Promise<void>((r) => (destroyAll(), server.close(() => r()))),
      });
    }),
  );
}

/**
 * The mirror check runs on a fixed clock. The mock backfill reaches 8 h back
 * (plus trains already running then), so before about 08:00 London it holds
 * services from yesterday's run date that Supabase retention deletes (from
 * midnight to about 08:00 London) and the publisher therefore never sends. A check against every local service passed
 * in the evening and failed in the morning.
 */
describe('Supabase publisher mirrors a mock-mode run at a fixed clock', { skip }, () => {
  let tdb: TestDb;
  before(async () => {
    tdb = await startTestDb();
  }, { timeout: 120_000 });
  after(async () => {
    await tdb?.stop();
  });

  // UTC instants; London is GMT in November and BST (UTC+1) in July
  const clocks: Array<[string, string, { retired: boolean }]> = [
    ['2026-11-19T11:30:00Z', '11:30, the morning the old check failed', { retired: true }],
    ['2026-11-18T20:00:00Z', '20:00, the evening it passed', { retired: false }],
    ['2026-11-18T23:55:00Z', '23:55, just before midnight', { retired: false }],
    ['2026-11-19T00:05:00Z', '00:05, just after midnight: most of yesterday is retired at once', { retired: true }],
    ['2026-11-19T04:00:00Z', '04:00, small hours', { retired: true }],
    ['2026-07-01T23:20:00Z', '00:20 BST, just after midnight in summer time', { retired: true }],
  ];

  for (const [iso, label, expect] of clocks) {
    it(`mirrors locations, services, public calls, positions with tiles and heartbeat at ${label}`, async () => {
      const now = Date.parse(iso);
      const { sql } = tdb;
      await sql`truncate public.service, public.location, public.train_position, public.worker_heartbeat cascade`;
      const local = openDb(':memory:');
      const feed = new MockFeed();
      feed.seedReference(local);
      const pipeline = new Pipeline(local);
      for (const m of feed.messagesBetween(now - 8 * 60 * MIN, now, true)) pipeline.handle(m.topic, m.body, m.at);
      const rows = pipeline.tick(now).rows;
      const log = memoryLogger(createRedactor([]));
      const pub = new SupabasePublisher({
        url: tdb.url,
        db: local,
        logger: log.logger,
        mode: 'mock',
        positions: () => ({ rows, at: now }),
        heartbeat: () => ({ stats: { trains: rows.length } }),
        stepTimeoutMs: 5000,
        connectTimeoutS: 2,
      });
      try {
        assert.equal(await pub.tick(now, { force: true }), true, log.lines.slice(-3).join('\n'));
      } finally {
        await pub.stop();
      }
      const n = (q: string) => Number((local.prepare(q).get() as { n: number }).n);
      const all = local.prepare('SELECT service_id, run_date, origin_dep, dest_arr, ended_at FROM service').all() as Array<{
        service_id: string;
        run_date: string;
        origin_dep: number | null;
        dest_arr: number | null;
        ended_at: number | null;
      }>;
      const kept = all.filter((s) => !removedByRetention(s, now)).map((s) => s.service_id).sort();
      assert.ok(kept.length > 0, 'mock services to publish');
      assert.equal(pub.counters.retiredSkipped, all.length - kept.length);
      assert.equal(pub.counters.retiredSkipped > 0, expect.retired, `retired ${pub.counters.retiredSkipped} of ${all.length}`);
      const remote = (await sql<Array<{ service_id: string }>>`select service_id from service order by service_id`).map((r) => r.service_id);
      assert.deepEqual(remote, kept);
      const [r] = await sql`select (select count(*) from location)::int l, (select count(*) from service_call)::int c, (select count(*) from train_position)::int p`;
      assert.equal(r!.l, n('SELECT count(*) n FROM location'));
      const publicCalls = local
        .prepare(
          `SELECT count(*) n FROM service_call c WHERE c.service_id IN (SELECT value FROM json_each(?))
             AND (is_public = 1 OR seq = 0 OR seq = (SELECT max(seq) FROM service_call m WHERE m.service_id = c.service_id))`,
        )
        .get(JSON.stringify(kept)) as { n: number };
      assert.equal(r!.c, Number(publicCalls.n));
      assert.ok(r!.p > 0 && r!.p === rows.length, `positions ${r!.p} of ${rows.length}`);
      const p = rows[0]!;
      const [tile] = await sql`select tile from train_position where service_id = ${p.serviceId}`;
      assert.equal(tile!.tile, tileKey(p.lat, p.lon));
      const interp = rows.find((x) => x.runMs !== undefined);
      assert.ok(interp, 'an interpolating mock train');
      const [seg] = await sql`select from_tiploc, to_tiploc, run_ms from train_position where service_id = ${interp.serviceId}`;
      assert.deepEqual({ ...seg }, { from_tiploc: interp.fromTiploc, to_tiploc: interp.toTiploc, run_ms: interp.runMs });
      const [hb] = await sql`select mode, stats from worker_heartbeat where component = 'feed-worker'`;
      assert.equal(hb!.mode, 'mock');
      assert.ok(Number((hb!.stats as Record<string, number>)['supabase.rows_sent']) > 0);
    });
  }
});

describe('Supabase publisher', { skip }, () => {
  let tdb: TestDb;
  let proxy: Awaited<ReturnType<typeof blackHoleProxy>>;
  const local = openDb(':memory:');
  const feed = new MockFeed();
  feed.seedReference(local);
  const pipeline = new Pipeline(local);
  const now = Date.now();
  for (const m of feed.messagesBetween(now - 8 * 60 * MIN, now, true)) pipeline.handle(m.topic, m.body, m.at);
  let rows: PositionRow[] = [];
  const log = memoryLogger(createRedactor([]));
  const publisher = (url: string) =>
    new SupabasePublisher({
      url,
      db: local,
      logger: log.logger,
      mode: 'mock',
      positions: () => ({ rows, at: now }),
      heartbeat: () => ({ stats: { trains: rows.length } }),
      stepTimeoutMs: 1500,
      connectTimeoutS: 1,
    });
  let pub: SupabasePublisher;
  const sync = async (p = pub) => {
    rows = pipeline.tick(Date.now()).rows;
    assert.equal(await p.tick(Date.now(), { force: true }), true, log.lines.slice(-3).join('\n'));
  };
  const running = (exclude: string[] = []): LiveService => {
    const s = [...pipeline.state.byId.values()].find(
      (x) => (x.status === 'running' || x.status === 'activated') && !exclude.includes(x.serviceId) && (x.calls.at(-1)!.schedArr ?? 0) > Date.now() + 10 * MIN,
    );
    assert.ok(s, 'a running mock service');
    return s;
  };
  const remoteService = async (id: string) => (await tdb.sql`select status, cancelled_at_tiploc, ended_at from service where service_id = ${id}`)[0];

  before(async () => {
    tdb = await startTestDb();
    proxy = await blackHoleProxy(Number(new URL(tdb.url).port));
    pub = publisher(proxy.url(tdb.url));
  }, { timeout: 120_000 });
  after(async () => {
    await pub?.stop();
    await proxy?.close();
    await tdb?.stop();
  });

  it('carries the planned stock from the mock VSTP schedules to the service card RPC', async () => {
    await sync();
    const localStock = new Map(
      (local.prepare('SELECT service_id, power_type, timing_load FROM service').all() as Array<{ service_id: string; power_type: string | null; timing_load: string | null }>).map((r) => [
        r.service_id,
        [r.power_type, r.timing_load],
      ]),
    );
    const remote = await tdb.sql<Array<{ service_id: string; power_type: string | null; timing_load: string | null }>>`select service_id, power_type, timing_load from service`;
    assert.ok(remote.length > 0 && remote.every((r) => r.power_type !== null), 'every mock service has a power type');
    for (const r of remote) assert.deepEqual([r.power_type, r.timing_load], localStock.get(r.service_id), r.service_id);
    const s = running();
    const [row] = await asRole(tdb.sql, 'anon', (tx) => tx<[{ c: Record<string, unknown> }]>`select public.service_card(${s.serviceId}) as c`);
    const [pt, tl] = localStock.get(s.serviceId)!;
    assert.deepEqual([row!.c.powerType, row!.c.plannedClass], [pt, plannedClass(pt, tl)]);
  });

  it('a cancel and a reinstate converge, by updates', async () => {
    const s = running();
    const stanox = s.calls[0]!.stanox!;
    pipeline.trust.handle({ type: 'cancellation', trainId: s.trainId, stanox, at: Date.now(), msgTime: Date.now() }, Date.now());
    await sync();
    assert.equal((await remoteService(s.serviceId))!.status, 'cancelled');
    const [c1] = await tdb.sql`select bool_and(cancelled) all_cancelled from service_call where service_id = ${s.serviceId}`;
    assert.equal(c1!.all_cancelled, true);
    pipeline.trust.handle({ type: 'reinstatement', trainId: s.trainId, stanox, at: Date.now(), msgTime: Date.now() }, Date.now());
    await sync();
    const back = await remoteService(s.serviceId);
    assert.ok(back!.status === 'running' || back!.status === 'activated');
    assert.equal(back!.ended_at, null);
    const [c2] = await tdb.sql`select bool_or(cancelled) any_cancelled from service_call where service_id = ${s.serviceId}`;
    assert.equal(c2!.any_cancelled, false);
  });

  it('a published arrival at the destination sets share.ended_at', async () => {
    const s = running();
    // committed (asRole rolls back), as the browser's RPC call would be
    await tdb.sql.begin(async (tx) => {
      await tx.unsafe('set local role anon');
      await tx`select create_share(${s.serviceId}::text, null)`;
    });
    const last = s.calls.at(-1)!;
    const at = Date.now();
    pipeline.trust.handle(
      { type: 'movement', trainId: s.trainId, eventType: 'ARRIVAL', stanox: last.stanox!, actual: at, planned: last.schedArr, terminated: true, offRoute: false, correction: false, msgTime: at },
      at,
    );
    await sync();
    const [sh] = await tdb.sql`select ended_at, ended_reason from share where service_id = ${s.serviceId}`;
    assert.equal(sh!.ended_reason, 'arrived');
    assert.equal(Math.round(new Date(sh!.ended_at as string).getTime() / 1000), Math.round(at / 1000));
  });

  it('an outage keeps the pending changes and converges once Supabase is back, on one connection', async () => {
    const s = running();
    proxy.block();
    pipeline.trust.handle({ type: 'cancellation', trainId: s.trainId, stanox: s.calls[0]!.stanox!, at: Date.now(), msgTime: Date.now() }, Date.now());
    rows = pipeline.tick(Date.now()).rows;
    assert.equal(await pub.tick(Date.now(), { force: true }), false);
    assert.equal(pub.stats()['supabase.ok'], 0);
    assert.ok(log.lines.some((l) => l.includes('supabase publish failed')));
    proxy.unblock();
    // the first retry may still meet the dropped socket; the worker retries on its own timer
    rows = pipeline.tick(Date.now()).rows;
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) ok = await pub.tick(Date.now(), { force: true });
    assert.ok(ok, log.lines.slice(-2).join('\n'));
    assert.equal((await remoteService(s.serviceId))!.status, 'cancelled');
    assert.equal(pub.stats()['supabase.ok'], 1);
    const [a] = await tdb.sql`select count(*)::int n from pg_stat_activity where application_name = ${APP_NAME}`;
    assert.equal(a!.n, 1);
  });

  it('a restart re-sends no service or call that Supabase already has', async () => {
    await sync();
    const again = publisher(proxy.url(tdb.url));
    try {
      // no pipeline tick in between: a mock service changing state in that instant would rightly be sent again
      assert.equal(await again.tick(Date.now(), { force: true }), true, log.lines.slice(-3).join('\n'));
      // positions are re-sent once (their content is not stored remotely in a comparable form), plus one heartbeat
      assert.ok(again.counters.rowsSent <= rows.length + 1, `sent ${again.counters.rowsSent}\n${log.lines.slice(-4).join("\n")}`);
      const [a] = await tdb.sql`select count(*)::int n from pg_stat_activity where application_name = ${APP_NAME}`;
      assert.equal(a!.n, 2, 'one per publisher instance');
    } finally {
      await again.stop();
    }
  });

  it('services past Supabase retention are not sent again, after a late local update or a restart', async () => {
    const yesterday = addDays(londonParts(Date.now()).date, -1);
    const ids = (local.prepare("SELECT service_id FROM service WHERE status <> 'scheduled' LIMIT 6").all() as Array<{ service_id: string }>).map((r) => r.service_id);
    assert.equal(ids.length, 6);
    // yesterday's copies of six services, still running, as they were when first published
    const t = Date.now();
    for (const id of ids) {
      const y = `Y${id}`;
      local.prepare(`INSERT INTO service SELECT ?, train_uid, ?, headcode, NULL, atoc_code, operator_name, train_category, origin_tiploc, destination_tiploc,
        ?, ?, 'running', delay_min, last_report_at, cancelled_at_tiploc, NULL, ?, power_type, timing_load FROM service WHERE service_id = ?`).run(y, yesterday, t - 3 * HOUR, t + HOUR, t, id);
      local.prepare(`INSERT INTO service_call (service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched, arr_actual, dep_actual, cancelled)
        SELECT ?, seq, tiploc, platform, is_public, arr_sched, dep_sched, arr_actual, dep_actual, cancelled FROM service_call WHERE service_id = ?`).run(y, id);
    }
    const copies = ids.map((id) => `Y${id}`);
    await sync();
    const remoteCount = async () => Number((await tdb.sql`select count(*)::int n from service where service_id in ${tdb.sql(copies)}`)[0]!.n);
    assert.equal(await remoteCount(), 6);
    // five of them end two hours ago; the sixth runs on past midnight and stays
    const ended = copies.slice(0, 5);
    // (their arrival was published while it was fresh; the clock cannot be moved, so write that state directly)
    for (const y of ended) local.prepare("UPDATE service SET status = 'terminated', ended_at = ?, updated_at = ? WHERE service_id = ?").run(t - 2 * HOUR, t + 1, y);
    await tdb.sql`update service set status = 'terminated', ended_at = to_timestamp(${t - 2 * HOUR}::float8 / 1000) where service_id in ${tdb.sql(ended)}`;
    await tdb.sql`select gbtt_retention()`;
    assert.equal(await remoteCount(), 1, 'the cleanup removed the five ended ones');
    // a late local update (a TRUST correction) is not sent: it would only re-create rows the cleanup deletes
    for (const y of ended) local.prepare('UPDATE service SET delay_min = 7, updated_at = ? WHERE service_id = ?').run(t + 2, y);
    await sync();
    assert.equal(await remoteCount(), 1);
    assert.equal(pub.counters.retiredSkipped >= 5, true);
    const again = publisher(proxy.url(tdb.url));
    try {
      await sync(again);
      assert.equal(await remoteCount(), 1, 'a restart sends none of them');
      assert.ok(again.counters.rowsSent <= rows.length + 1, `sent ${again.counters.rowsSent}`);
      const [c] = await tdb.sql`select count(*)::int n from service_call where service_id in ${tdb.sql(ended)}`;
      assert.equal(c!.n, 0);
    } finally {
      await again.stop();
    }
  });

  it('not-yet-activated services are published as scheduled and never overwrite an activated row', async () => {
    const r = await materialiseWindow(local, pipeline.trust, Date.now());
    assert.ok(r.added > 0, `window added ${r.added} of ${r.candidates}`);
    await sync();
    const [sched] = await tdb.sql`select service_id from service where status = 'scheduled' limit 1`;
    assert.ok(sched);
    const id = String(sched.service_id);
    // the row went live elsewhere (an activation the local store has not seen): a stale publisher must not undo it
    await tdb.sql`update service set status = 'activated', updated_at = now() - interval '1 day' where service_id = ${id}`;
    const fresh = publisher(proxy.url(tdb.url));
    try {
      await sync(fresh);
    } finally {
      await fresh.stop();
    }
    assert.equal((await remoteService(id))!.status, 'activated');
  });
});

describe('scheduled window (local store)', () => {
  it('finds services departing after midnight in the next run day, and skips freight and existing rows', async () => {
    const db = openDb(':memory:');
    const loc = db.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
    loc.run('WATRLMN', '87701', 'WAT', 'London Waterloo', 51.5031, -0.1132);
    loc.run('YORK', '86101', 'YRK', 'York', 51.3185, -0.557);
    const store = new ScheduleStore(db);
    const sched = (uid: string, dep: string, arr: string, extra = {}) =>
      store.upsert({
        uid, stp: 'P', startDate: '2026-11-01', endDate: '2026-12-01', daysRuns: '1111111', trainStatus: 'P', category: 'OO', headcode: '2D10', atoc: 'SW',
        locations: [{ tiploc: 'WATRLMN', dep, publicDep: dep }, { tiploc: 'YORK', arr, publicArr: arr }],
        ...extra,
      });
    sched('A00001', '2330', '2359');
    sched('B00001', '0030', '0100');
    sched('C00001', '0400', '0430');
    sched('F00001', '0035', '0105', { category: 'JJ', trainStatus: 'F' });
    const p = new Pipeline(db);
    const t = Date.UTC(2026, 10, 16, 23, 0); // 23:00 London (GMT)
    const r = await materialiseWindow(db, p.trust, t);
    const ids = (db.prepare("SELECT service_id FROM service WHERE status = 'scheduled' ORDER BY 1").all() as Array<{ service_id: string }>).map((x) => x.service_id);
    assert.deepEqual(ids, ['A00001:2026-11-16', 'B00001:2026-11-17']);
    assert.equal(r.added, 2);
    assert.equal((await materialiseWindow(db, p.trust, t)).added, 0, 'existing rows are left alone');
    assert.equal(p.trust.restore('2026-11-17'), 0, 'scheduled rows are not live state');
  });
});
