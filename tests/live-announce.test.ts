/**
 * The browser's announcement of what it watches (apps/web/lib/live-client.ts):
 * it joins private channels only, never broadcasts or tracks presence, sends
 * one `watch_live` call for a burst of channel changes with the latest state,
 * renews it, and reports a channel as live only while the server says pushes
 * will come. Before the migration (the RPC is missing) or with no worker
 * reading, nothing is live and the map keeps polling.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { svcChannel, tileChannel } from '@gbtt/shared';
import { FakeRealtimeServer, FakeWatchApi, waitFor } from './support/fake-realtime.ts';
import { LiveClient, type LiveStatus } from '../apps/web/lib/live-client.ts';

const URL_ = 'https://fakeref.supabase.co';
const tiles = ['z8/127/85', 'z8/128/85', 'z8/127/84', 'z8/128/84'].map(tileChannel);

describe('live client announcements', () => {
  const clients: LiveClient[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close();
  });

  function start(server: FakeRealtimeServer, api: FakeWatchApi, timing?: ConstructorParameters<typeof LiveClient>[0]['timing']) {
    let status: LiveStatus = { connected: false, joined: new Set() };
    const client = new LiveClient({ url: URL_, anonKey: 'anon', webSocket: server.WebSocket as never, fetch: api.fetch, viewerId: 'tab', onPos: () => {}, onStatus: (s) => (status = s), timing });
    clients.push(client);
    return { client, status: () => status };
  }

  it('joins private channels, announces a burst once with the latest state, and is live only once announced', async () => {
    const server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    api.readAt = Date.now();
    const { client, status } = start(server, api, { gapMs: 300 });
    // ten channel changes in about a second, like a pan, a zoom and a tap on a train
    for (let i = 0; i < 10; i++) {
      client.setChannels([tiles[i % tiles.length]!, ...(i >= 5 ? [svcChannel(`S:${i}`)] : [])]);
      await new Promise((r) => setTimeout(r, 100));
    }
    const last = [tiles[9 % tiles.length]!, svcChannel('S:9')];
    await waitFor(() => JSON.stringify(api.of('tab')) === JSON.stringify(last), 3000);
    await waitFor(() => status().connected && status().joined.size === 2);
    const calls = api.calledWith('watch_live').length;
    assert.ok(calls <= 5, `${calls} announcements for 10 changes in 1 s`);
    assert.ok([...server.joined.keys()].filter((k) => k.includes('tile:') || k.includes('svc:')).every((k) => k.startsWith('private|')), 'only private joins');
    assert.equal(server.joined.get('realtime:viewers'), undefined, 'no Presence channel');
    assert.equal(server.broadcasts.length, 0, 'the browser never sends');
    assert.equal(server.presenceCallCount, 0);
  });

  it('renews a live announcement, and closing removes it', async () => {
    const server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    api.readAt = Date.now();
    const { client, status } = start(server, api, { everyMs: 300, gapMs: 50 });
    client.setChannels([tiles[0]!]);
    await waitFor(() => status().joined.size === 1);
    const n = api.calledWith('watch_live').length;
    api.readAt = Date.now();
    await waitFor(() => api.calledWith('watch_live').length >= n + 2, 2000);
    await client.close();
    await waitFor(() => api.of('tab') === undefined);
  });

  it('nothing is live while no worker reads, and it becomes live once one does', async () => {
    const server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    const { client, status } = start(server, api, { retryMs: 200, gapMs: 50 });
    client.setChannels([tiles[0]!, svcChannel('S:1')]);
    await waitFor(() => api.of('tab')?.length === 2);
    await waitFor(() => status().connected);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(status().joined.size, 0, 'joined but nobody publishes: keep polling');
    // the worker starts reading
    const reader = setInterval(() => api.liveWatched(null), 50);
    try {
      await waitFor(() => status().joined.size === 2, 2000);
    } finally {
      clearInterval(reader);
    }
  });

  it('before the migration the RPC fails: nothing is live, and it keeps asking', async () => {
    const server = new FakeRealtimeServer();
    const api = new FakeWatchApi();
    api.failWith = 404;
    const { client, status } = start(server, api, { retryMs: 200, gapMs: 50 });
    client.setChannels([tiles[0]!]);
    await waitFor(() => status().connected && api.calledWith('watch_live').length >= 2, 3000);
    assert.equal(status().joined.size, 0);
    api.failWith = null;
    api.readAt = Date.now();
    await waitFor(() => status().joined.size === 1, 2000);
  });
});
