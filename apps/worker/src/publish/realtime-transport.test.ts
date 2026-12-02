/**
 * The real supabase-js transport against an in-process fake Realtime server
 * (Phoenix protocol 2.0.0 over a fake WebSocket) and a fake `live_watched`
 * RPC: the worker joins its private `worker` channel, reads what browsers
 * announced, sends broadcasts on private channels over the one socket, never
 * falls back to the REST broadcast endpoint, and rejoins after the socket
 * drops (server in tests/support/fake-realtime.ts). With the legacy switch it
 * also follows public `viewers` presence. Then the whole worker loop: a
 * publisher sends only while a viewer has announced a channel.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { viewerPresence, tileChannel, tileKey, type PosPayload } from '@gbtt/shared';
import { memoryLogger } from '../log/logger.ts';
import { createRedactor } from '../log/redact.ts';
import { openDb } from '../db.ts';
import type { PositionRow } from '../engine/positions.ts';
import { RealtimePublisher, supabaseTransport, type TransportStatus } from './realtime.ts';
import { FakeRealtimeServer, FakeWatchApi, waitFor } from '../../../../tests/support/fake-realtime.ts';

let server: FakeRealtimeServer;

const KEY = ['sb_', 'secret_', 'testOnlyNotReal0000'].join('');
const URL_ = 'https://fakeref.supabase.co';

describe('supabase-js Realtime transport (fake server)', () => {
  const live: Array<{ stop(): Promise<void> }> = [];
  afterEach(async () => {
    for (const t of live.splice(0)) await t.stop().catch(() => {});
  });

  it('reads announcements, broadcasts on private channels over the one socket, only REST for the RPC, rejoins after a drop', async () => {
    server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    const log = memoryLogger(createRedactor([KEY]));
    const t = await supabaseTransport(URL_, KEY, log.logger, { webSocket: server.WebSocket as never, fetch: api.fetch });
    live.push(t);
    const statuses: TransportStatus[] = [];
    t.start({ status: (s) => statuses.push(s) });
    await waitFor(() => statuses.at(-1) === 'connected');
    assert.equal(server.connections, 1);
    assert.match(server.urls[0]!, /^wss:\/\/fakeref\.supabase\.co\/realtime\/v1\/websocket\?/);
    assert.ok(server.urls[0]!.includes('vsn=2.0.0'));
    assert.equal(server.joined.get('private|realtime:worker')?.size, 1, 'the worker channel is private');
    assert.equal(server.joined.get('realtime:viewers'), undefined, 'no Presence without the legacy switch');

    const tile = tileChannel('z8/127/85');
    api.readAt = Date.now();
    assert.equal(api.watchLive('tab-1', [tile]), 150);
    const first = await t.watched(null);
    assert.deepEqual(first, { v: first!.v, viewers: 1, channels: [tile] });
    assert.deepEqual(await t.watched(first!.v), { v: first!.v, viewers: 1, channels: undefined });

    // sending before joining does nothing (no REST fallback)
    assert.equal(await t.send(tile, true, 'pos', { t: 1, trains: [], gone: [] }), false);
    assert.equal(await t.join(tile, true), true);
    assert.equal(await t.send(tile, true, 'pos', { t: 2, trains: [], gone: ['X'] }), true);
    await waitFor(() => server.broadcasts.length === 1);
    assert.deepEqual(server.broadcasts[0], { topic: `realtime:${tile}`, private: true, event: 'pos', payload: { t: 2, trains: [], gone: ['X'] }, at: server.broadcasts[0]!.at });
    assert.equal(server.connections, 1, 'still one socket');

    // the socket drops: not connected, sends refused, then supabase-js reconnects and rejoins
    server.dropAll();
    await waitFor(() => statuses.at(-1) === 'disconnected');
    assert.equal(await t.send(tile, true, 'pos', { t: 3, trains: [], gone: [] }), false);
    await waitFor(() => statuses.at(-1) === 'connected', 15_000);
    await waitFor(() => server.joined.get(`private|realtime:${tile}`)?.size === 1, 15_000);
    assert.equal(server.sockets.size, 1);
    assert.equal(await t.send(tile, true, 'pos', { t: 4, trains: [], gone: [] }), true);

    // a failed read is null, not a throw
    api.failWith = 500;
    assert.equal(await t.watched(null), null);

    await t.leave(tile, true);
    await t.stop();
    assert.deepEqual([...new Set(api.calls.map((c) => c.fn))], ['live_watched'], 'the only REST calls are the RPC');
    assert.ok(!log.lines.join('\n').includes(KEY));
  });

  it('legacy: follows public viewers presence and sends on the public channel, apart from the private one', async () => {
    server = new FakeRealtimeServer();
    const log = memoryLogger(createRedactor([KEY]));
    const t = await supabaseTransport(URL_, KEY, log.logger, { webSocket: server.WebSocket as never, fetch: new FakeWatchApi().fetch });
    live.push(t);
    let state: Record<string, unknown> = {};
    const statuses: TransportStatus[] = [];
    t.start({ status: (s) => statuses.push(s), presence: (s) => (state = s) });
    await waitFor(() => statuses.at(-1) === 'connected' && server.joined.get('realtime:viewers')?.size === 1);
    // the worker watches but is not itself a viewer
    assert.deepEqual(state, {});
    const tile = tileChannel('z8/127/85');
    server.track('phone', viewerPresence(['z8/127/85']) as unknown as Record<string, unknown>);
    await waitFor(() => Object.keys(state).length === 1);
    assert.deepEqual((state.phone as Array<{ channels: string[] }>)[0]!.channels, [tile]);

    assert.equal(await t.join(tile, false), true);
    assert.equal(await t.join(tile, true), true);
    assert.equal(await t.send(tile, false, 'pos', { t: 1, trains: [], gone: [] }), true);
    await waitFor(() => server.broadcasts.length === 1);
    assert.equal(server.broadcasts[0]!.private, false);
    assert.equal(server.joined.get(`realtime:${tile}`)?.size, 1);
    assert.equal(server.joined.get(`private|realtime:${tile}`)?.size, 1);
    assert.equal(server.connections, 2, 'the legacy public channels have their own socket');

    // the legacy channel closing (public access turned off) does not take the worker down
    server.closeViewersOf('gbtt-worker', 'PublicChannelsDisabled');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(statuses.at(-1), 'connected');
    assert.deepEqual(state, {});
  });

  it('end to end: a publisher on the real transport sends only while a viewer has announced, under 1 s from a changed position', async () => {
    server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    const db = openDb(':memory:');
    const log = memoryLogger(createRedactor([KEY]));
    const at = { lat: 51.3186, lon: -0.5569 };
    let rows: PositionRow[] = [{ serviceId: 'A:1', ...at, bearing: 10, method: 'td_berth', observedAt: 1, positionText: '', delayMin: 0 }];
    const transport = await supabaseTransport(URL_, KEY, log.logger, { webSocket: server.WebSocket as never, fetch: api.fetch });
    let clock = Date.now();
    const pub = new RealtimePublisher({ transport, db, logger: log.logger, positions: () => ({ rows, at: clock }), now: () => clock, watchPollMs: 0 });
    live.push(pub);
    pub.start();
    await waitFor(() => pub.stats()['realtime.connected'] === 1);

    for (let i = 0; i < 6; i++) {
      rows = rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 }));
      clock += 5000;
      await pub.refresh();
      await pub.onPositions();
    }
    assert.equal(server.broadcasts.length, 0, 'nobody watching, nothing sent');

    const tile = tileKey(at.lat, at.lon);
    assert.equal(api.watchLive('phone', [tileChannel(tile)]), 150, 'the worker has been reading, so the tab is told it is live');
    await pub.refresh();
    await waitFor(() => server.broadcasts.length === 1);
    assert.equal((server.broadcasts[0]!.payload as PosPayload).trains[0]!.id, 'A:1');
    assert.equal(server.broadcasts[0]!.private, true);

    rows = rows.map((r) => ({ ...r, lat: r.lat + 0.001, observedAt: 99 }));
    clock += 5000;
    const t0 = performance.now();
    await pub.onPositions();
    await waitFor(() => server.broadcasts.length === 2);
    const ms = server.broadcasts[1]!.at - t0;
    assert.ok(ms < 1000, `changed position to socket took ${ms} ms`);

    api.watchLive('phone', []);
    await pub.refresh();
    assert.equal(pub.stats()['realtime.watched_tiles'], 0);
    for (let i = 0; i < 6; i++) {
      rows = rows.map((r) => ({ ...r, observedAt: r.observedAt + 1 }));
      clock += 5000;
      await pub.onPositions();
    }
    assert.equal(server.broadcasts.length, 2);
    assert.equal(pub.stats()['realtime.msgs_month'], 2);
    await pub.stop();
  });
});
