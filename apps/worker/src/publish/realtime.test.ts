/**
 * Realtime publisher (M2-AC12 gating, M2-AC13 budget and throttle, the server
 * half of M2-AC14) against a fake Realtime transport and a simulated clock.
 * Viewers announce channels through `watch_live`; the fake answers
 * `live_watched` from a presence-shaped map of tab -> announced lists.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, POS_EVENT, svcChannel, tileChannel, tileKey, viewerPresence, type PosPayload, type WatchedAnswer } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { memoryLogger } from '../log/logger.ts';
import { createRedactor } from '../log/redact.ts';
import type { PositionRow } from '../engine/positions.ts';
import { BATCH_MS, MonthlyCounter, RealtimePublisher, STOP_AT, THROTTLE_AT, THROTTLED_BATCH_MS, type RealtimeTransport, type ServiceInfo, type TransportHandlers, type TransportStatus } from './realtime.ts';

interface Sent {
  channel: string;
  isPrivate: boolean;
  event: string;
  payload: PosPayload;
  at: number;
}

class FakeTransport implements RealtimeTransport {
  sent: Sent[] = [];
  joins: string[] = [];
  leaves: string[] = [];
  failSends = 0;
  failWatched = false;
  /** what tabs announced: tab -> list of `{ channels }`, the shape of a presence state */
  announced: Record<string, unknown> = {};
  sinces: Array<string | null> = [];
  private h?: TransportHandlers;
  start(h: TransportHandlers): void {
    this.h = h;
  }
  status(s: TransportStatus): void {
    this.h!.status(s);
  }
  /** legacy public `viewers` presence */
  presence(state: Record<string, unknown>): void {
    assert.ok(this.h!.presence, 'legacy presence is on');
    this.h!.presence(state);
  }
  /** Tabs announce channels, then the publisher polls. */
  async watch(pub: RealtimePublisher, announced: Record<string, unknown>): Promise<void> {
    this.announced = announced;
    await pub.refresh();
  }
  async watched(since: string | null): Promise<WatchedAnswer | null> {
    this.sinces.push(since);
    if (this.failWatched) return null;
    const all = new Set<string>();
    for (const metas of Object.values(this.announced)) for (const m of metas as Array<{ channels?: unknown }>) for (const c of (m?.channels as string[]) ?? []) all.add(c);
    const channels = [...all].sort();
    const v = channels.join(',');
    const viewers = Object.keys(this.announced).length;
    return v === since ? { v, viewers } : { v, viewers, channels };
  }
  async join(c: string, isPrivate: boolean): Promise<boolean> {
    this.joins.push(isPrivate ? c : `public:${c}`);
    return true;
  }
  async leave(c: string, isPrivate: boolean): Promise<void> {
    this.leaves.push(isPrivate ? c : `public:${c}`);
  }
  async send(channel: string, isPrivate: boolean, event: string, payload: unknown): Promise<boolean> {
    if (this.failSends > 0) {
      this.failSends--;
      return false;
    }
    this.sent.push({ channel, isPrivate, event, payload: payload as PosPayload, at: performance.now() });
    return true;
  }
  async stop(): Promise<void> {}
}

// Two trains near Manchester (same z8 tile), one in York.
const MNCRPIC = { lat: 51.3186, lon: -0.5569 };
const YORK = { lat: 53.958, lon: -1.093 };
const MANCHESTER_TILE = tileKey(MNCRPIC.lat, MNCRPIC.lon);
const YORK_TILE = tileKey(YORK.lat, YORK.lon);

function row(id: string, at: { lat: number; lon: number }, observedAt = 1_000, delayMin: number | null = 0): PositionRow {
  return { serviceId: id, lat: at.lat, lon: at.lon, bearing: 90, method: 'td_berth', observedAt, positionText: 'near', delayMin };
}

function setup(opts: { start?: number; info?: Record<string, ServiceInfo>; legacyPublic?: boolean } = {}) {
  const db = openDb(':memory:');
  const transport = new FakeTransport();
  const log = memoryLogger(createRedactor([]));
  let now = opts.start ?? Date.UTC(2026, 10, 17, 12);
  let rows: PositionRow[] = [
    row('A:2026-11-17', MNCRPIC),
    row('B:2026-11-17', { lat: MNCRPIC.lat + 0.01, lon: MNCRPIC.lon }),
    row('C:2026-11-17', YORK),
  ];
  const info = opts.info ?? {};
  const make = () =>
    new RealtimePublisher({
      transport,
      db,
      logger: log.logger,
      positions: () => ({ rows, at: now }),
      serviceInfo: (id) => info[id] ?? null,
      now: () => now,
      legacyPublic: opts.legacyPublic,
      watchPollMs: 0,
    });
  const pub = make();
  pub.start();
  transport.status('connected');
  return {
    db,
    transport,
    log,
    pub,
    make,
    info,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    setRows(r: PositionRow[]) {
      rows = r;
    },
    get rows() {
      return rows;
    },
    /** one worker position cycle: positions computed, then the publisher is told */
    async cycle() {
      now += BATCH_MS;
      await pub.onPositions();
      await pub.idle();
    },
  };
}

describe('Realtime publisher: gating on announced channels (M2-AC12)', () => {
  it('sends nothing for a simulated 10 minutes with no viewers, even as trains move', async () => {
    const t = setup();
    await t.transport.watch(t.pub, {});
    for (let i = 0; i < (10 * MIN) / BATCH_MS; i++) {
      t.setRows(t.rows.map((r) => ({ ...r, lat: r.lat + 0.0001, observedAt: r.observedAt + BATCH_MS })));
      await t.pub.refresh();
      await t.cycle();
    }
    assert.equal(t.transport.sent.length, 0);
    assert.equal(t.transport.joins.length, 0);
    assert.equal(t.pub.stats()['realtime.msgs_month'], 0);
    assert.equal(t.pub.stats()['realtime.msgs_sent'], 0);
  });

  it('starts on the next poll when a viewer announces a tile, sends only that tile, and stops when it leaves', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    // the full current state on the poll, not after the next batch
    assert.equal(t.transport.sent.length, 1);
    const first = t.transport.sent[0]!;
    assert.equal(first.channel, tileChannel(MANCHESTER_TILE));
    assert.equal(first.event, POS_EVENT);
    assert.deepEqual(first.payload.trains.map((x) => x.id).sort(), ['A:2026-11-17', 'B:2026-11-17']);
    assert.deepEqual(first.payload.gone, []);
    assert.deepEqual(Object.keys(first.payload.trains[0]!).sort(), ['brg', 'd', 'id', 'lat', 'lon', 'm', 'obs']);

    // nothing changed: no message
    await t.cycle();
    assert.equal(t.transport.sent.length, 1);

    // A moves, B leaves the map: one message with A changed and B gone
    t.setRows([{ ...t.rows[0]!, lat: MNCRPIC.lat + 0.002, observedAt: 2_000 }, t.rows[2]!]);
    await t.cycle();
    assert.equal(t.transport.sent.length, 2);
    assert.deepEqual(t.transport.sent[1]!.payload.trains.map((x) => x.id), ['A:2026-11-17']);
    assert.deepEqual(t.transport.sent[1]!.payload.gone, ['B:2026-11-17']);

    // A moves into the York tile: Manchester's channel reports it gone
    t.setRows([{ ...t.rows[0]!, ...YORK }, t.rows[1]!]);
    await t.cycle();
    assert.deepEqual(t.transport.sent[2]!.payload.gone, ['A:2026-11-17']);

    // the viewer closes the tab
    await t.transport.watch(t.pub, {});
    assert.deepEqual(t.transport.leaves, [tileChannel(MANCHESTER_TILE)]);
    const before = t.transport.sent.length;
    for (let i = 0; i < 20; i++) {
      t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
      await t.cycle();
    }
    assert.equal(t.transport.sent.length, before);
    assert.equal(t.pub.stats()['realtime.msgs_month'], before);
    assert.ok(t.log.lines.some((l) => l.includes('realtime watched channels changed')));
  });

  it('sends the track segment, and sends again when only the segment changes', async () => {
    const t = setup();
    const a = { ...t.rows[0]!, method: 'trust_interp' as const, fromTiploc: 'MNCRPIC', toTiploc: 'BRKWD', runMs: 240_000 };
    t.setRows([a]);
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    assert.deepEqual(t.transport.sent[0]!.payload.trains[0]!.seg, { f: 'MNCRPIC', t: 'BRKWD', r: 240_000 });
    t.setRows([{ ...a, runMs: 300_000 }]);
    await t.cycle();
    assert.equal(t.transport.sent.length, 2);
    assert.deepEqual(t.transport.sent[1]!.payload.trains[0]!.seg, { f: 'MNCRPIC', t: 'BRKWD', r: 300_000 });
  });

  it('one message per watched channel per batch, shared by several viewers', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE, YORK_TILE])], v2: [viewerPresence([MANCHESTER_TILE])] });
    assert.deepEqual(t.transport.sent.map((s) => s.channel).sort(), [tileChannel(YORK_TILE), tileChannel(MANCHESTER_TILE)].sort());
    t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
    await t.cycle();
    assert.equal(t.transport.sent.length, 4);
    assert.equal(t.pub.stats()['realtime.viewers'], 2);
    assert.equal(t.pub.stats()['realtime.watched_tiles'], 2);
  });

  it('ignores invalid names in the answer (the per-tab caps are applied by watch_live)', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [{ channels: ['tile:everything', 'svc:', 'viewers', tileChannel(MANCHESTER_TILE), svcChannel('A:1')] }], v2: [{ nope: 1 }] });
    const s = t.pub.stats();
    assert.equal(s['realtime.watched_tiles'], 1);
    assert.equal(s['realtime.watched_svcs'], 1);
    assert.equal(s['realtime.viewers'], 2);
  });

  it('passes the last answer back, and an unchanged answer changes nothing', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    await t.pub.refresh();
    await t.pub.refresh();
    assert.deepEqual(t.transport.sinces.slice(-2), [tileChannel(MANCHESTER_TILE), tileChannel(MANCHESTER_TILE)]);
    assert.equal(t.transport.sent.length, 1);
    assert.equal(t.transport.joins.length, 1);
  });

  it('keeps the last list when the read fails, and does not read while disconnected', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    t.transport.failWatched = true;
    await t.pub.refresh();
    await t.pub.refresh();
    assert.equal(t.pub.stats()['realtime.watched_tiles'], 1);
    assert.equal(t.pub.stats()['realtime.watch_failures'], 2);
    assert.equal(t.log.lines.filter((l) => l.includes('could not read watched channels')).length, 1);
    t.transport.failWatched = false;
    t.transport.status('disconnected');
    const n = t.transport.sinces.length;
    await t.pub.refresh();
    assert.equal(t.transport.sinces.length, n, 'no read while the socket is down');
  });
});

describe('Realtime publisher: legacy public channels (GBTT_REALTIME_PUBLIC)', () => {
  it('serves old tabs on public channels from presence and new tabs on private ones, separately', async () => {
    const t = setup({ legacyPublic: true });
    t.transport.presence({ old: [viewerPresence([MANCHESTER_TILE])] });
    await t.pub.idle();
    await t.transport.watch(t.pub, { new: [viewerPresence([MANCHESTER_TILE])] });
    assert.deepEqual(t.transport.sent.map((s) => `${s.isPrivate ? 'private' : 'public'} ${s.channel}`).sort(), [`private ${tileChannel(MANCHESTER_TILE)}`, `public ${tileChannel(MANCHESTER_TILE)}`]);
    assert.equal(t.pub.stats()['realtime.viewers'], 2);
    assert.equal(t.pub.stats()['realtime.legacy_viewers'], 1);
    assert.equal(t.pub.stats()['realtime.watched_tiles'], 1);
    assert.equal(t.pub.stats()['realtime.public_channels'], 1);

    // one move: one message on each
    t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
    await t.cycle();
    assert.equal(t.transport.sent.length, 4);

    // the old tab goes: only the public channel is left
    t.transport.presence({});
    await t.pub.idle();
    assert.deepEqual(t.transport.leaves, [`public:${tileChannel(MANCHESTER_TILE)}`]);
  });

  it('without legacyPublic the worker never follows presence or sends on public channels', async () => {
    const t = setup();
    assert.throws(() => t.transport.presence({ old: [viewerPresence([MANCHESTER_TILE])] }));
    await t.transport.watch(t.pub, { new: [viewerPresence([MANCHESTER_TILE])] });
    assert.ok(t.transport.sent.every((s) => s.isPrivate));
  });
});

describe('Realtime publisher: svc channels', () => {
  it('carry status and delay, and a status change is sent even when the train has not moved', async () => {
    const id = 'A:2026-11-17';
    const t = setup({ info: { [id]: { status: 'running', delayMin: 3 } } });
    await t.transport.watch(t.pub, { v1: [viewerPresence([], id)] });
    assert.equal(t.transport.sent.length, 1);
    const first = t.transport.sent[0]!;
    assert.equal(first.channel, svcChannel(id));
    assert.equal(first.payload.status, 'running');
    assert.equal(first.payload.delay, 3);
    assert.deepEqual(first.payload.trains.map((x) => x.id), [id]);

    await t.cycle();
    assert.equal(t.transport.sent.length, 1);

    t.info[id] = { status: 'running', delayMin: 5 };
    await t.cycle();
    assert.equal(t.transport.sent.length, 2);
    assert.equal(t.transport.sent[1]!.payload.delay, 5);
    assert.deepEqual(t.transport.sent[1]!.payload.trains, []);

    // arrives: off the map, status terminated
    t.info[id] = { status: 'terminated', delayMin: 5 };
    t.setRows(t.rows.filter((r) => r.serviceId !== id));
    await t.cycle();
    const last = t.transport.sent[2]!.payload;
    assert.equal(last.status, 'terminated');
    assert.deepEqual(last.gone, [id]);
  });

  it('reads status and delay from the local service table by default', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO service (service_id, train_uid, run_date, status, delay_min) VALUES ('A:1', 'A', '2026-11-17', 'cancelled', 12)").run();
    const transport = new FakeTransport();
    const pub = new RealtimePublisher({ transport, db, logger: memoryLogger(createRedactor([])).logger, positions: () => ({ rows: [], at: 0 }), watchPollMs: 0 });
    pub.start();
    transport.status('connected');
    await transport.watch(pub, { v1: [viewerPresence([], 'A:1')] });
    assert.equal(transport.sent[0]!.payload.status, 'cancelled');
    assert.equal(transport.sent[0]!.payload.delay, 12);
  });
});

describe('Realtime publisher: budget and throttle (M2-AC13)', () => {
  it('throttles to 15 s batches above 60% of 2 M messages, and logs it once', async () => {
    const t = setup();
    t.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('realtime_msgs_month', JSON.stringify({ month: MonthlyCounter.monthOf(t.now), count: THROTTLE_AT - 1 }));
    const pub = t.make();
    pub.start();
    t.transport.status('connected');
    assert.equal(pub.batchMs(), BATCH_MS);
    await t.transport.watch(pub, { v1: [viewerPresence([MANCHESTER_TILE, YORK_TILE])] });
    assert.equal(pub.stats()['realtime.msgs_month'], THROTTLE_AT + 1);
    assert.equal(pub.batchMs(), THROTTLED_BATCH_MS);
    assert.equal(pub.stats()['realtime.throttled'], 1);

    const sends = () => t.transport.sent.length;
    const moveAll = () => t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
    const n0 = sends();
    let batches = 0;
    // 60 s of 5 s position cycles: a batch only every 15 s
    for (let i = 0; i < 12; i++) {
      moveAll();
      t.advance(BATCH_MS);
      const before = sends();
      await pub.onPositions();
      await pub.idle();
      if (sends() > before) batches++;
    }
    assert.equal(batches, 4);
    assert.equal(sends() - n0, 8);
    assert.equal(t.log.lines.filter((l) => l.includes('realtime throttle engaged')).length, 1);
  });

  it('stops publishing and reading announcements at 95% of the month, and starts again next month', async () => {
    const t = setup({ start: Date.UTC(2026, 10, 30, 23, 57, 0) });
    await t.pub.stop();
    t.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('realtime_msgs_month', JSON.stringify({ month: MonthlyCounter.monthOf(t.now), count: STOP_AT - 1 }));
    const pub = t.make();
    pub.start();
    t.transport.status('connected');
    await t.transport.watch(pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    await pub.idle();
    assert.equal(pub.stats()['realtime.month_stop'], 1);
    assert.equal(pub.stats()['realtime.watched_tiles'], 0);
    const sent = t.transport.sent.length;
    const reads = t.transport.sinces.length;
    for (let i = 0; i < 5; i++) {
      t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
      t.advance(THROTTLED_BATCH_MS);
      await pub.refresh();
      await pub.onPositions();
      await pub.idle();
    }
    assert.equal(t.transport.sent.length, sent, 'nothing sent');
    assert.equal(t.transport.sinces.length, reads, 'announcements not read, so browsers are told to poll');
    assert.equal(t.log.lines.filter((l) => l.includes('realtime stopped for the month')).length, 1);
    // December
    t.advance(2 * MIN);
    await pub.refresh();
    await pub.idle();
    assert.equal(pub.stats()['realtime.month_stop'], 0);
    assert.equal(pub.stats()['realtime.watched_tiles'], 1);
    assert.ok(t.transport.sent.length > sent);
  });

  it('5 s batches while under the threshold', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    const n0 = t.transport.sent.length;
    for (let i = 0; i < 12; i++) {
      t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
      await t.cycle();
    }
    assert.equal(t.transport.sent.length - n0, 12);
  });

  it('the counter survives a restart and resets at a new calendar month', async () => {
    const t = setup({ start: Date.UTC(2026, 10, 30, 23, 59, 50) });
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
    await t.cycle();
    assert.equal(t.pub.stats()['realtime.msgs_month'], 2);
    await t.pub.stop();

    const again = t.make();
    assert.equal(again.stats()['realtime.msgs_month'], 2);
    // midnight UTC into December
    t.advance(20_000);
    again.start();
    t.transport.status('connected');
    await t.transport.watch(again, { v1: [viewerPresence([MANCHESTER_TILE])] });
    assert.equal(again.stats()['realtime.msgs_month'], 1);
    const stored = t.db.prepare("SELECT value FROM meta WHERE key = 'realtime_msgs_month'").get() as { value: string };
    assert.deepEqual(JSON.parse(stored.value), { month: '2026-12', count: 1 });
  });
});

describe('Realtime publisher: latency and failures', () => {
  it('a changed position reaches channel.send in under 1 s (M2-AC14 server half)', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    // a national-scale batch: 1,600 trains, one of them in the watched tile changes
    const many = Array.from({ length: 1600 }, (_, i) => row(`X${i}:2026-11-17`, { lat: 50.5 + (i % 40) * 0.08, lon: -5 + Math.floor(i / 40) * 0.15 }));
    t.setRows([...t.rows, ...many]);
    await t.cycle();
    t.setRows(t.rows.map((r) => (r.serviceId === 'A:2026-11-17' ? { ...r, lat: r.lat + 0.001, observedAt: 9_999 } : r)));
    t.advance(BATCH_MS);
    const t0 = performance.now();
    await t.pub.onPositions();
    await t.pub.idle();
    const last = t.transport.sent.at(-1)!;
    assert.deepEqual(last.payload.trains.map((x) => x.id), ['A:2026-11-17']);
    const ms = last.at - t0;
    assert.ok(ms < 1000, `publish path took ${ms} ms`);
  });

  it('sends nothing while disconnected, then the full state again after reconnecting', async () => {
    const t = setup();
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    t.transport.status('disconnected');
    t.setRows(t.rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 })));
    await t.cycle();
    assert.equal(t.transport.sent.length, 1);
    t.transport.status('connected');
    await t.cycle();
    assert.equal(t.transport.sent.length, 2);
    assert.equal(t.transport.sent[1]!.payload.trains.length, 2);
    assert.ok(t.log.lines.some((l) => l.includes('realtime disconnected')));
  });

  it('a failed send is not counted and is retried on the next batch', async () => {
    const t = setup();
    t.transport.failSends = 1;
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    assert.equal(t.transport.sent.length, 0);
    assert.equal(t.pub.stats()['realtime.send_failures'], 1);
    assert.equal(t.pub.stats()['realtime.msgs_month'], 0);
    await t.cycle();
    assert.equal(t.transport.sent.length, 1);
    assert.equal(t.transport.sent[0]!.payload.trains.length, 2);
  });

  it('a transport that throws does not reach the caller', async () => {
    const t = setup();
    t.transport.send = async () => {
      throw new Error('socket gone');
    };
    await t.transport.watch(t.pub, { v1: [viewerPresence([MANCHESTER_TILE])] });
    await t.cycle();
    assert.equal(t.pub.stats()['realtime.msgs_month'], 0);
  });
});
