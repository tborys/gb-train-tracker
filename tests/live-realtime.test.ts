/**
 * Worker to browser over Realtime (M2-AC14): the worker's publisher on its
 * real supabase-js transport and the browser's LiveClient share one fake
 * Realtime server and one fake `watch_live`/`live_watched` API. The browser's
 * announcement makes the worker publish on the private channels, a moved
 * train reaches the browser's merged train list well under 10 s, `gone`
 * removes it, and after a socket drop the browser re-announces and is
 * published to again.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, svcChannel, tileChannel, tileKey, type PosPayload, type ServiceCard, type TrainView } from '@gbtt/shared';
import { FakeRealtimeServer, FakeWatchApi, waitFor } from './support/fake-realtime.ts';
import { openDb } from '../apps/worker/src/db.ts';
import { memoryLogger } from '../apps/worker/src/log/logger.ts';
import { createRedactor } from '../apps/worker/src/log/redact.ts';
import type { PositionRow } from '../apps/worker/src/engine/positions.ts';
import { RealtimePublisher, supabaseTransport } from '../apps/worker/src/publish/realtime.ts';
import { LiveClient, type LiveStatus } from '../apps/web/lib/live-client.ts';
import { applyPos, applySnapshot, applySvc, emptyLive, LatencyLog, liveTrains } from '../apps/web/lib/live.ts';

const URL_ = 'https://fakeref.supabase.co';
const SECRET = ['sb_', 'secret_', 'testOnlyNotReal0000'].join('');
const ANON = 'anon-test-key';

describe('live layer end to end (worker publisher -> fake Realtime -> browser client)', () => {
  const live: Array<{ stop?(): Promise<void>; close?(): Promise<void> }> = [];
  afterEach(async () => {
    for (const x of live.splice(0)) await (x.stop ?? x.close)!.call(x).catch(() => {});
  });

  it('a published position reaches the browser state well under 10 s; gone removes; a dropped socket recovers', async () => {
    const server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    const db = openDb(':memory:');
    const log = memoryLogger(createRedactor([SECRET]));
    const at = { lat: 51.3186, lon: -0.5569 };
    const tile = tileKey(at.lat, at.lon);
    let rows: PositionRow[] = [{ serviceId: 'A:1', ...at, bearing: 10, method: 'td_berth', observedAt: Date.now(), positionText: '', delayMin: 0 }];
    let delay = 0;
    const transport = await supabaseTransport(URL_, SECRET, log.logger, { webSocket: server.WebSocket as never, fetch: api.fetch });
    let skew = 0;
    const pub = new RealtimePublisher({
      transport,
      db,
      logger: log.logger,
      positions: () => ({ rows, at: Date.now() }),
      serviceInfo: () => ({ status: 'running', delayMin: delay }),
      now: () => Date.now() + skew,
      watchPollMs: 100,
    });
    live.push(pub);
    pub.start();
    await waitFor(() => pub.stats()['realtime.connected'] === 1);

    // the browser: snapshot first, then Realtime merged on top
    const state = emptyLive();
    const base: TrainView = {
      serviceId: 'A:1', headcode: '1A23', operator: 'SW', origin: { tiploc: 'YORK', name: 'York' }, destination: { tiploc: 'WATRLMN', name: 'London Waterloo' },
      ...at, bearing: 0, method: 'trust_interp', label: 'estimated', observedAt: Date.now() - MIN, positionText: 'near York', delayMin: null, status: 'running', state: 'normal',
    };
    applySnapshot(state, { trains: [base], generatedAt: Date.now() - 5000 });
    let card: ServiceCard = { serviceId: 'A:1', headcode: '1A23', operator: 'SW', origin: base.origin, destination: base.destination, status: 'running', delayMin: null, calls: [], position: base, destSchedArr: Date.now() + 30 * MIN, demo: false };
    const latency = new LatencyLog();
    let status: LiveStatus = { connected: false, joined: new Set() };
    const client = new LiveClient({
      url: URL_,
      anonKey: ANON,
      webSocket: server.WebSocket as never,
      fetch: api.fetch,
      viewerId: 'tab-1',
      timing: { gapMs: 200, retryMs: 300 },
      onStatus: (s) => (status = s),
      onPos: (ch, p: PosPayload) => {
        latency.add(Date.now() - p.t);
        applyPos(state, ch, p);
        if (ch === svcChannel('A:1')) card = applySvc(card, p, Date.now());
      },
    });
    live.push(client);
    client.setChannels([tileChannel(tile), svcChannel('A:1')]);
    await waitFor(() => status.connected && status.joined.size === 2);
    assert.equal(server.connections, 2, 'one socket for the worker, one for the browser');
    // the joins of one change share one announcement, sent once they have all landed
    assert.deepEqual(api.of('tab-1'), [tileChannel(tile), svcChannel('A:1')]);
    assert.equal(api.calledWith('watch_live').length, 1);

    // the worker reads the announcement and sends the full state on its next poll
    await waitFor(() => pub.stats()['realtime.watched_tiles'] === 1 && pub.stats()['realtime.watched_svcs'] === 1);
    await waitFor(() => state.overlay.has('A:1') && card.delayMin === 0);
    assert.equal(liveTrains(state, Date.now())[0]!.label, 'live');
    assert.equal(liveTrains(state, Date.now())[0]!.headcode, '1A23');

    // a moved train, timed from the worker's batch to the browser's merged state
    const moved = at.lat + 0.004;
    rows = rows.map((r) => ({ ...r, lat: moved, observedAt: Date.now() }));
    delay = 2;
    const t0 = performance.now();
    await pub.onPositions();
    await waitFor(() => liveTrains(state, Date.now())[0]?.lat === moved && card.position?.lat === moved && card.delayMin === 2);
    const ms = performance.now() - t0;
    assert.ok(ms < 10_000, `publish to browser state took ${ms} ms`);
    assert.ok(ms < 1000, `in-process this should be near instant, took ${ms} ms`);
    const { p95 } = latency.stats();
    assert.ok(p95 !== null && p95 < 10_000);

    // the train leaves the map, in the next 5 s batch
    rows = [];
    skew += 5000;
    await pub.onPositions();
    await waitFor(() => liveTrains(state, Date.now()).length === 0 && card.position === null);

    // the browser socket drops: not live, then supabase-js reconnects, rejoins and re-announces
    const before = server.connections;
    server.dropAll();
    await waitFor(() => !status.connected);
    await waitFor(() => status.connected && status.joined.size === 2, 20_000);
    await waitFor(() => api.of('tab-1')?.length === 2, 5000);
    assert.ok(server.connections > before);
    assert.equal(server.broadcasts.filter((b) => !b.private).length, 0, 'everything went over private channels');

    // the view moves away: no tiles, card closed; the worker stops on its next poll
    client.setChannels([]);
    await waitFor(() => pub.stats()['realtime.watched_tiles'] === 0 && pub.stats()['realtime.watched_svcs'] === 0, 3000);
    console.log(`publish to browser state: ${ms.toFixed(1)} ms; payload latency p95 ${p95} ms (in-process)`);
  });
});
