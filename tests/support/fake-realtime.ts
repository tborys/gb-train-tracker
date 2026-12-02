/**
 * An in-process fake Supabase Realtime server (Phoenix protocol 2.0.0 over a
 * fake WebSocket) for tests of the worker publisher and the browser client.
 * It answers joins, keeps presence from `track()` calls and from {@link track},
 * records every broadcast and relays it to the other sockets on that topic.
 * Private and public joins of one name are separate topics, as on the real
 * server. {@link FakeWatchApi} stands in for the `watch_live` and
 * `live_watched` RPCs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { watchList } from '@gbtt/shared';

type Frame = [string | null, string | null, string, string, unknown];

const PRESENCE_LIMIT = 5;
const PRESENCE_WINDOW_MS = 30_000;

interface FakeSocketLike {
  deliver(frame: Frame): void;
  serverClose(): void;
}

export interface FakeSocketCtor {
  new (url: string | URL): FakeSocketLike;
}

export class FakeRealtimeServer {
  sockets = new Set<FakeSocketLike>();
  joined = new Map<string, Set<FakeSocketLike>>();
  presence = new Map<string, Record<string, unknown>>();
  /** each track gets a new phx_ref, as on the real server, so a re-track is not read as a leave */
  private readonly refs = new Map<string, string>();
  private refSeq = 0;
  broadcasts: Array<{ topic: string; private: boolean; event: string; payload: unknown; at: number }> = [];
  /** socket -> topic -> joined as private */
  private readonly privacy = new Map<FakeSocketLike, Map<string, boolean>>();
  urls: string[] = [];
  connections = 0;
  /** every presence call (track or untrack) each socket made on its current `viewers` join, by time */
  private readonly presenceCalls = new Map<FakeSocketLike, number[]>();
  /** `viewers` joins closed for going over the presence limit */
  presenceLimitCloses = 0;
  private readonly viewersJoinRef = new Map<FakeSocketLike, string | null>();
  /** presence calls received in total */
  presenceCallCount = 0;
  /** presence key of each socket's `viewers` join */
  private readonly keys = new Map<FakeSocketLike, string>();
  /** pass as supabase-js `realtime.transport` */
  readonly WebSocket: FakeSocketCtor;

  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const srv = this;
    this.WebSocket = class extends FakeSocket {
      constructor(url: string | URL) {
        super(url, srv);
      }
    };
  }

  handle(sock: FakeSocketLike, data: unknown): void {
    if (typeof data !== 'string') return this.handleBinary(sock, data as ArrayBuffer);
    const [joinRef, ref, topic, event, payload] = JSON.parse(data) as Frame;
    const reply = (response: unknown = {}) => sock.deliver([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]);
    if (event === 'phx_join') {
      const isPrivate = (payload as { config?: { private?: boolean } })?.config?.private === true;
      let mine = this.privacy.get(sock);
      if (!mine) this.privacy.set(sock, (mine = new Map()));
      mine.set(topic, isPrivate);
      const room = this.room(topic, isPrivate);
      let set = this.joined.get(room);
      if (!set) this.joined.set(room, (set = new Set()));
      set.add(sock);
      reply({ postgres_changes: [] });
      if (topic === 'realtime:viewers') {
        const key = (payload as { config?: { presence?: { key?: string } } })?.config?.presence?.key;
        if (key) this.keys.set(sock, key);
        this.presenceCalls.set(sock, []);
        this.viewersJoinRef.set(sock, joinRef);
        sock.deliver([joinRef, null, topic, 'presence_state', this.presenceState()]);
      }
    } else if (event === 'phx_leave') {
      this.joined.get(this.room(topic, this.privacy.get(sock)?.get(topic) ?? false))?.delete(sock);
      reply();
    } else if (event === 'presence' && topic === 'realtime:viewers') {
      const p = payload as { event?: string; payload?: Record<string, unknown> };
      const key = this.keys.get(sock) ?? 'anon';
      // Realtime's per client limit: 5 presence calls per 30 s, then the channel is closed
      const now = performance.now();
      const calls = (this.presenceCalls.get(sock) ?? []).filter((t) => now - t < PRESENCE_WINDOW_MS);
      calls.push(now);
      this.presenceCalls.set(sock, calls);
      this.presenceCallCount++;
      if (calls.length > PRESENCE_LIMIT) return this.closeViewers(sock, joinRef, 'Client presence rate limit exceeded');
      this.track(key, p.event === 'track' ? (p.payload ?? {}) : null);
      reply();
    } else if (event === 'broadcast') {
      const p = payload as { event: string; payload: unknown };
      this.relay(sock, topic, p.event, p.payload);
      reply();
    } else reply();
  }

  private handleBinary(sock: FakeSocketLike, buf: ArrayBuffer | ArrayBufferView): void {
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const [kind, jl, rl, tl, el, ml, enc] = bytes;
    assert.equal(kind, 3, 'user broadcast push');
    const dec = new TextDecoder();
    let o = 7 + jl! + rl!;
    const topic = dec.decode(bytes.slice(o, (o += tl!)));
    const event = dec.decode(bytes.slice(o, (o += el!)));
    o += ml!;
    assert.equal(enc, 1, 'JSON payload');
    this.relay(sock, topic, event, JSON.parse(dec.decode(bytes.slice(o))));
  }

  /** the key of a topic in {@link joined}: private joins live apart from public ones */
  room(topic: string, isPrivate: boolean): string {
    return isPrivate ? `private|${topic}` : topic;
  }

  private relay(from: FakeSocketLike, topic: string, event: string, payload: unknown): void {
    const isPrivate = this.privacy.get(from)?.get(topic) ?? false;
    this.broadcasts.push({ topic, private: isPrivate, event, payload, at: performance.now() });
    for (const s of this.joined.get(this.room(topic, isPrivate)) ?? []) if (s !== from) s.deliver([null, null, topic, 'broadcast', { type: 'broadcast', event, payload }]);
  }

  private presenceState(): Record<string, { metas: unknown[] }> {
    return Object.fromEntries([...this.presence].map(([k, meta]) => [k, { metas: [{ phx_ref: this.refs.get(k), ...meta }] }]));
  }

  /** A viewer tracks or untracks; joined `viewers` sockets get a presence_diff. */
  track(key: string, meta: Record<string, unknown> | null): void {
    const prev = this.presence.get(key);
    const prevRef = this.refs.get(key);
    const ref = `r-${key}-${++this.refSeq}`;
    if (meta) {
      this.presence.set(key, meta);
      this.refs.set(key, ref);
    } else {
      this.presence.delete(key);
      this.refs.delete(key);
    }
    const joins = meta ? { [key]: { metas: [{ phx_ref: ref, ...meta }] } } : {};
    const leaves = prev ? { [key]: { metas: [{ phx_ref: prevRef, ...prev }] } } : {};
    for (const s of this.joined.get('realtime:viewers') ?? []) s.deliver([null, null, 'realtime:viewers', 'presence_diff', { joins, leaves }]);
  }

  /** The server closes a socket's `viewers` join, as Realtime does on a presence limit breach. */
  closeViewers(sock: FakeSocketLike, joinRef: string | null, message: string): void {
    const topic = 'realtime:viewers';
    if (message.includes('rate limit')) this.presenceLimitCloses++;
    sock.deliver([joinRef, null, topic, 'system', { message, status: 'error', extension: 'system', channel: 'viewers' }]);
    sock.deliver([joinRef, joinRef, topic, 'phx_close', {}]);
    this.joined.get(topic)?.delete(sock);
    this.presenceCalls.delete(sock);
    const key = this.keys.get(sock);
    if (key && this.presence.has(key)) this.track(key, null);
  }

  /** Close the `viewers` join of the tab with this presence key. */
  closeViewersOf(key: string, message = 'server closed the channel'): void {
    for (const [sock, k] of this.keys) if (k === key) this.closeViewers(sock, this.viewersJoinRef.get(sock) ?? null, message);
  }

  /** A socket went away: its presence goes with it, as on the real server. */
  dropped(sock: FakeSocketLike): void {
    this.sockets.delete(sock);
    for (const set of this.joined.values()) set.delete(sock);
    const key = this.keys.get(sock);
    this.keys.delete(sock);
    if (key && this.presence.has(key)) this.track(key, null);
  }

  dropAll(): void {
    for (const s of [...this.sockets]) s.serverClose();
    this.joined.clear();
  }
}

class FakeSocket implements FakeSocketLike {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  readonly protocol = '';
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly url: string;
  private readonly srv: FakeRealtimeServer;

  constructor(url: string | URL, srv: FakeRealtimeServer) {
    this.url = String(url);
    this.srv = srv;
    srv.urls.push(this.url);
    srv.connections++;
    srv.sockets.add(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 1);
  }
  send(data: unknown): void {
    if (this.readyState !== 1) return;
    this.srv.handle(this, data);
  }
  deliver(frame: Frame): void {
    if (this.readyState !== 1) return;
    const data = JSON.stringify(frame);
    setTimeout(() => this.readyState === 1 && this.onmessage?.({ data }), 0);
  }
  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.srv.dropped(this);
    setTimeout(() => this.onclose?.({ code, reason, wasClean: true }), 0);
  }
  serverClose(): void {
    this.close(1006, 'server gone');
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

/**
 * The `watch_live` and `live_watched` RPCs of
 * supabase/migrations/20261120100000_private_realtime.sql over a fake fetch:
 * one row per tab with a 150 s time to live, at most 6 tiles and 1 service
 * each, `watch_live` answering 0 unless `live_watched` ran in the last 30 s.
 */
export class FakeWatchApi {
  readonly rows = new Map<string, { channels: string[]; expires: number }>();
  readAt = -Infinity;
  calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  /** answer every call with this HTTP status instead (e.g. 404 before the migration) */
  failWith: number | null = null;
  now = () => Date.now();

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/(\w+)/.exec(url)?.[1];
    const args = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    this.calls.push({ fn: fn ?? url, args });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (this.failWith) return json({ message: 'failed' }, this.failWith);
    if (fn === 'watch_live') return json(this.watchLive(String(args.viewer), (args.channels as unknown[]) ?? []));
    if (fn === 'live_watched') return json(this.liveWatched((args.since as string | null) ?? null));
    return json({ message: 'not found' }, 404);
  };

  calledWith(fn: string): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.fn === fn).map((c) => c.args);
  }

  watchLive(viewer: string, channels: unknown[]): number {
    const now = this.now();
    for (const [k, r] of this.rows) if (r.expires < now) this.rows.delete(k);
    const clean = watchList(channels);
    if (!clean.length) {
      this.rows.delete(viewer);
      return 150;
    }
    if (!this.rows.has(viewer) && this.rows.size >= 1000) return 0;
    this.rows.set(viewer, { channels: clean, expires: now + 150_000 });
    return now - this.readAt < 30_000 ? 150 : 0;
  }

  liveWatched(since: string | null): { v: string; viewers: number; channels?: string[] } {
    const now = this.now();
    this.readAt = now;
    const live = [...this.rows.values()].filter((r) => r.expires >= now);
    const list = [...new Set(live.flatMap((r) => r.channels))].sort();
    const v = createHash('md5').update(list.join(',')).digest('hex');
    return v === since ? { v, viewers: live.length } : { v, viewers: live.length, channels: list };
  }

  /** the channels of one tab's live announcement */
  of(viewer: string): string[] | undefined {
    const r = this.rows.get(viewer);
    return r && r.expires >= this.now() ? r.channels : undefined;
  }
}

export const waitFor = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
