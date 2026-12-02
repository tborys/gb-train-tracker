/**
 * One Supabase Realtime socket per tab (design §6.4): joins the wanted
 * private `tile:` and `svc:` Broadcast channels, then announces what it has
 * joined with the `watch_live` RPC so the worker starts publishing to them.
 * Announcing only joined channels means the full state the worker sends to a
 * newly watched channel is never missed.
 *
 * The channels are private: the browser may receive on them but not send
 * (supabase/migrations/20261120100000_private_realtime.sql). An announcement
 * lasts 150 s and is renewed every {@link ANNOUNCE_EVERY_MS}. It costs no
 * Realtime messages, unlike the Presence channel it replaces, whose every
 * change went to every viewer.
 *
 * A channel counts as live only once an announcement covering it succeeded.
 * `watch_live` answers 0 when nothing will be pushed (the worker is not
 * reading, or too many tabs are announced); then the tab reports nothing
 * live, so the map keeps polling, and asks again after
 * {@link ANNOUNCE_RETRY_MS}. A failed call (for example before the migration
 * is applied) is treated the same way.
 *
 * supabase-js reconnects the socket and rejoins channels by itself; the join
 * callbacks re-announce.
 */
import { createClient, REALTIME_SUBSCRIBE_STATES, type WebSocketLikeConstructor } from '@supabase/supabase-js';
import { POS_EVENT, WATCH_RPC, parseChannel, watchList, type PosPayload } from '@gbtt/shared';

/** renew a live announcement this often; it lasts 150 s on the server */
export const ANNOUNCE_EVERY_MS = 60_000;
/** ask again this often while nothing is pushed */
export const ANNOUNCE_RETRY_MS = 20_000;
/** at most one announcement per this gap; the latest state wins */
export const ANNOUNCE_GAP_MS = 2_000;
/** joins of one channel change reply within this, so they share one announcement */
const SETTLE_MS = 250;

type Client = ReturnType<typeof createClient>;
type Channel = ReturnType<Client['channel']>;

export interface LiveStatus {
  /** the socket is up */
  connected: boolean;
  /** channels joined and announced: the worker publishes to them */
  joined: ReadonlySet<string>;
}

export interface LiveClientOptions {
  url: string;
  anonKey: string;
  onPos(channel: string, payload: PosPayload): void;
  onStatus(status: LiveStatus): void;
  /** tests: an in-process WebSocket and a fetch for the RPC */
  webSocket?: WebSocketLikeConstructor;
  fetch?: typeof fetch;
  /** a stable id for this tab's announcement */
  viewerId?: string;
  /** tests: shorter announcement timings */
  timing?: Partial<{ everyMs: number; retryMs: number; gapMs: number }>;
}

export class LiveClient {
  private readonly opts: LiveClientOptions;
  private readonly client: Client;
  private readonly viewerId: string;
  private readonly channels = new Map<string, Channel>();
  /** channels whose join succeeded */
  private readonly subscribed = new Set<string>();
  /** channels the last successful announcement made live */
  private live = new Set<string>();
  private closed = false;
  private settleQueued = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private again = false;
  /** what was last announced, whether it was live, and when */
  private lastKey = '[]';
  private lastLive = false;
  private lastAt = -Infinity;
  private lastStatus = '';
  private readonly every: number;
  private readonly retry: number;
  private readonly gap: number;

  constructor(opts: LiveClientOptions) {
    this.opts = opts;
    this.every = opts.timing?.everyMs ?? ANNOUNCE_EVERY_MS;
    this.retry = opts.timing?.retryMs ?? ANNOUNCE_RETRY_MS;
    this.gap = opts.timing?.gapMs ?? ANNOUNCE_GAP_MS;
    this.client = createClient(opts.url, opts.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: opts.fetch ? { fetch: opts.fetch } : undefined,
      realtime: { transport: opts.webSocket },
    });
    this.viewerId = opts.viewerId ?? globalThis.crypto.randomUUID();
  }

  /** Join what is new, leave what is gone. Names that are not tile or svc channels are ignored. */
  setChannels(names: readonly string[]): void {
    if (this.closed) return;
    const want = new Set(names.filter((n) => parseChannel(n)));
    for (const [name, ch] of this.channels) {
      if (want.has(name)) continue;
      this.channels.delete(name);
      this.subscribed.delete(name);
      void this.client.removeChannel(ch).catch(() => {});
    }
    for (const name of want) if (!this.channels.has(name)) this.join(name);
    this.queueAnnounce();
    this.emit();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    // best effort: stop the worker publishing to this tab now rather than in 150 s
    if (this.lastKey !== '[]') void this.watchLive([]).then(undefined, () => {});
    await this.client.removeAllChannels().catch(() => []);
    this.client.realtime.disconnect();
  }

  /** `watch_live(viewer, channels)`: the seconds the announcement lasts, 0 when nothing will be pushed */
  private watchLive(channels: string[]): PromiseLike<{ data: unknown; error: unknown }> {
    const rpc = this.client.rpc.bind(this.client) as unknown as (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
    return rpc(WATCH_RPC, { viewer: this.viewerId, channels });
  }

  private join(name: string): void {
    const ch = this.client.channel(name, { config: { private: true, broadcast: { self: false, ack: false } } });
    this.channels.set(name, ch);
    ch.on('broadcast', { event: POS_EVENT }, (msg: { payload?: unknown }) => {
      if (this.closed || this.channels.get(name) !== ch) return;
      this.opts.onPos(name, msg.payload as PosPayload);
    });
    ch.subscribe((status) => {
      if (this.closed || this.channels.get(name) !== ch) return;
      if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) this.subscribed.add(name);
      else this.subscribed.delete(name);
      this.queueAnnounce();
      this.emit();
    });
  }

  /** Announce once the joins of one change have landed. */
  private queueAnnounce(): void {
    if (this.settleQueued) return;
    this.settleQueued = true;
    setTimeout(() => {
      this.settleQueued = false;
      void this.announce();
    }, SETTLE_MS);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.announce();
    }, ms);
  }

  private async announce(): Promise<void> {
    if (this.closed) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    const list = watchList(this.subscribed);
    const key = JSON.stringify(list);
    const since = Date.now() - this.lastAt;
    if (key === this.lastKey) {
      if (!list.length) return;
      // unchanged: renew when due
      const due = (this.lastLive ? this.every : this.retry) - since;
      if (due > 0) return this.schedule(due);
    } else if (since < this.gap) {
      // the latest state goes out when the gap is up
      return this.schedule(this.gap - since);
    }
    this.inFlight = true;
    this.lastAt = Date.now();
    let ttl = 0;
    try {
      const { data, error } = await this.watchLive(list);
      if (!error && typeof data === 'number') ttl = data;
    } catch {
      /* network: treat as not live */
    }
    this.inFlight = false;
    if (this.closed) return;
    this.lastKey = key;
    this.lastLive = ttl > 0;
    this.live = this.lastLive ? new Set(list) : new Set();
    this.emit();
    if (this.again) {
      this.again = false;
      return this.announce();
    }
    if (list.length) this.schedule(this.lastLive ? this.every : this.retry);
  }

  private emit(): void {
    const connected = this.client.realtime.isConnected();
    const joined = new Set([...this.subscribed].filter((c) => this.live.has(c)));
    const key = `${connected}|${[...joined].sort().join(',')}`;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.opts.onStatus({ connected, joined });
  }
}
