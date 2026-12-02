/**
 * Realtime publisher (milestone 2, design §6.4): pushes train movements to
 * browsers over Supabase Realtime Broadcast, only on channels a viewer is
 * watching.
 *
 * Browsers join private `tile:` and `svc:` channels and announce them with the
 * `watch_live` RPC (a row per tab with a 150 s time to live). Every 5 s the
 * worker reads the distinct channels with `live_watched` and sends one `pos`
 * message per watched channel per batch, carrying the trains that changed and
 * the ones that left. A newly watched channel gets its full current state on
 * the next poll. With no viewers nothing is sent at all (M2-AC12). Announcing
 * costs no Realtime messages, so the cost grows with viewers, not viewers
 * squared as it did with Presence.
 *
 * Only the service role can send on private channels; anon may only receive
 * (supabase/migrations/20261120100000_private_realtime.sql). While old tabs
 * are still open after the switch, `legacyPublic` also follows the old public
 * `viewers` Presence channel and publishes to the public channels those tabs
 * listen on. Private and public channels of the same name are separate topics.
 *
 * Every send is counted in a calendar-month counter kept in SQLite `meta`;
 * above 60% of the free 2 M messages a month the batch interval goes from 5 s
 * to 15 s (M2-AC13), and above 95% the worker stops publishing until the
 * month rolls over. It then stops reading announcements too, so `watch_live`
 * tells browsers to poll.
 *
 * Like the Postgres publisher, this never throws into the pipeline: a failed
 * send is retried on the next batch, and the transport reconnects with backoff.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  MIN,
  parseChannel,
  POS_EVENT,
  rtTrain,
  svcChannel,
  tileChannel,
  tileKey,
  VIEWERS_CHANNEL,
  WATCHED_RPC,
  watchedChannels,
  WORKER_CHANNEL,
  type ChannelName,
  type PosPayload,
  type RtTrain,
  type ServiceStatus,
  type WatchedAnswer,
} from '@gbtt/shared';
import type { WebSocketLikeConstructor } from '@supabase/supabase-js';
import type { Logger } from '../log/logger.ts';
import type { PublishedPositions } from './supabase.ts';
import { POSITION_INTERVAL_MS } from '../engine/writer.ts';

export const BATCH_MS = POSITION_INTERVAL_MS;
export const THROTTLED_BATCH_MS = 15_000;
/** how often the worker reads what browsers watch; `watch_live` treats a worker silent for 30 s as gone */
export const WATCH_POLL_MS = 5_000;
export const MONTHLY_QUOTA = 2_000_000;
export const THROTTLE_AT = 0.6 * MONTHLY_QUOTA;
/** past this the worker stops publishing and reading announcements until the month rolls over, so browsers poll */
export const STOP_AT = 0.95 * MONTHLY_QUOTA;
/** Supabase allows 100 channels per connection; keep room for `worker`, `viewers` and headroom */
export const MAX_JOINED_CHANNELS = 90;
const COUNTER_KEY = 'realtime_msgs_month';

export type TransportStatus = 'connected' | 'disconnected';

export interface TransportHandlers {
  /** follows the worker's own private channel: connected means sends can go out */
  status(s: TransportStatus): void;
  /** legacy: when given, also follow the public `viewers` Presence channel; gets the full state on every sync */
  presence?(state: Record<string, unknown>): void;
}

/** The slice of Supabase Realtime the publisher needs; tests pass a fake. */
export interface RealtimeTransport {
  start(handlers: TransportHandlers): void;
  /** What browsers announced (`live_watched`); null when the call failed. */
  watched(since: string | null): Promise<WatchedAnswer | null>;
  /** Join a Broadcast channel (idempotent); false when the join failed. */
  join(channel: string, isPrivate: boolean): Promise<boolean>;
  leave(channel: string, isPrivate: boolean): Promise<void>;
  /** Send over the socket; false when the message was not handed to Realtime. Never falls back to REST. */
  send(channel: string, isPrivate: boolean, event: string, payload: unknown): Promise<boolean>;
  stop(): Promise<void>;
}

export interface ServiceInfo {
  status: ServiceStatus;
  delayMin: number | null;
}

export interface RealtimeOptions {
  transport: RealtimeTransport;
  db: DatabaseSync;
  logger: Logger;
  /** the latest computed positions */
  positions(): PublishedPositions;
  /** status and delay of a service for `svc:` channels; default reads the local `service` table */
  serviceInfo?(serviceId: string): ServiceInfo | null;
  now?(): number;
  /** also serve tabs from before private channels (public `viewers` Presence and public channels) */
  legacyPublic?: boolean;
  /** how often to read what browsers watch; 0 leaves it to {@link RealtimePublisher.refresh} (tests) */
  watchPollMs?: number;
}

/** Messages sent this calendar month (UTC), persisted so a restart keeps counting. */
export class MonthlyCounter {
  private readonly db: DatabaseSync;
  month = '';
  count = 0;

  constructor(db: DatabaseSync, now: number) {
    this.db = db;
    const raw = (db.prepare('SELECT value FROM meta WHERE key = ?').get(COUNTER_KEY) as { value: string } | undefined)?.value;
    try {
      const v = raw ? (JSON.parse(raw) as { month?: unknown; count?: unknown }) : {};
      if (typeof v.month === 'string' && typeof v.count === 'number') ({ month: this.month, count: this.count } = v as { month: string; count: number });
    } catch {
      /* unreadable: start from zero */
    }
    this.roll(now);
  }

  static monthOf(now: number): string {
    return new Date(now).toISOString().slice(0, 7);
  }

  /** Reset at a new month; true when it reset. */
  roll(now: number): boolean {
    const m = MonthlyCounter.monthOf(now);
    if (m === this.month) return false;
    this.month = m;
    this.count = 0;
    this.save();
    return true;
  }

  add(n: number, now: number): void {
    this.roll(now);
    this.count += n;
    this.save();
  }

  private save(): void {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(COUNTER_KEY, JSON.stringify({ month: this.month, count: this.count }));
  }
}

/** Train fields that, when changed, are worth a message. */
const trainKey = (t: RtTrain) => `${t.lat},${t.lon},${t.brg},${t.m},${t.obs},${t.d},${t.seg?.f},${t.seg?.t},${t.seg?.r}`;

/** A channel the worker sends on: the private channel by its name, the legacy public one as `public:<name>`. */
type Target = string;
const PUBLIC = 'public:';
const target = (ch: ChannelName, isPublic: boolean): Target => (isPublic ? `${PUBLIC}${ch}` : ch);
const untarget = (t: Target): { ch: ChannelName; isPublic: boolean } =>
  t.startsWith(PUBLIC) ? { ch: t.slice(PUBLIC.length) as ChannelName, isPublic: true } : { ch: t as ChannelName, isPublic: false };

/** Valid channel names among `names`, normalised. */
function channelSet(names: Iterable<unknown>): Set<ChannelName> {
  const out = new Set<ChannelName>();
  for (const n of names) {
    const p = parseChannel(n);
    if (p) out.add(p.kind === 'tile' ? tileChannel(p.tile) : svcChannel(p.serviceId));
  }
  return out;
}

export class RealtimePublisher {
  private readonly opts: RealtimeOptions;
  private readonly log: Logger;
  private readonly counter: MonthlyCounter;
  private readonly serviceInfo: (id: string) => ServiceInfo | null;
  private readonly now: () => number;
  /** channels browsers announced (private) */
  private privWatched = new Set<ChannelName>();
  /** legacy: channels old tabs track on `viewers` (public) */
  private pubWatched = new Set<ChannelName>();
  private watched = new Set<Target>();
  /** `v` of the last `live_watched` answer */
  private since: string | null = null;
  /** target -> train id -> key of what that target last got; absent = not primed yet */
  private readonly sent = new Map<Target, Map<string, string>>();
  /** svc target -> status/delay last sent */
  private readonly svcSent = new Map<Target, string>();
  private connected = false;
  private announcedViewers = 0;
  private presenceViewers = 0;
  private lastBatchAt = -Infinity;
  private throttled = false;
  private stoppedForMonth = false;
  private capWarned = false;
  private watchWarned = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly joined = new Set<Target>();
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  readonly counters = { sent: 0, failures: 0, batches: 0, lastBatchMs: 0, watchFailures: 0 };

  constructor(opts: RealtimeOptions) {
    this.opts = opts;
    this.log = opts.logger;
    this.now = opts.now ?? Date.now;
    this.counter = new MonthlyCounter(opts.db, this.now());
    const q = opts.db.prepare('SELECT status, delay_min FROM service WHERE service_id = ?');
    this.serviceInfo =
      opts.serviceInfo ??
      ((id) => {
        const r = q.get(id) as { status: ServiceStatus; delay_min: number | null } | undefined;
        return r ? { status: r.status, delayMin: r.delay_min } : null;
      });
    this.updateThrottle();
  }

  start(): void {
    this.opts.transport.start({
      status: (s) => this.onStatus(s),
      presence: this.opts.legacyPublic ? (state) => this.onPresence(state) : undefined,
    });
    const every = this.opts.watchPollMs ?? WATCH_POLL_MS;
    if (every > 0) {
      this.pollTimer = setInterval(() => void this.refresh(), every);
      this.pollTimer.unref?.();
    }
    this.log.info('realtime publisher started', {
      msgsThisMonth: this.counter.count,
      month: this.counter.month,
      batchMs: this.batchMs(),
      legacyPublic: !!this.opts.legacyPublic,
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    await this.queue;
    await this.opts.transport.stop().catch(() => {});
  }

  /** The current batch interval: 5 s, or 15 s once the month is past 60% of the quota. */
  batchMs(): number {
    return this.throttled ? THROTTLED_BATCH_MS : BATCH_MS;
  }

  stats(): Record<string, number> {
    const all = new Set([...this.privWatched, ...this.pubWatched]);
    let tiles = 0;
    for (const c of all) if (c.startsWith('tile:')) tiles++;
    return {
      'realtime.msgs_month': this.counter.count,
      'realtime.msgs_sent': this.counters.sent,
      'realtime.send_failures': this.counters.failures,
      'realtime.watch_failures': this.counters.watchFailures,
      'realtime.viewers': this.announcedViewers + this.presenceViewers,
      'realtime.legacy_viewers': this.presenceViewers,
      'realtime.watched_tiles': tiles,
      'realtime.watched_svcs': all.size - tiles,
      'realtime.public_channels': this.pubWatched.size,
      'realtime.connected': this.connected ? 1 : 0,
      'realtime.throttled': this.throttled ? 1 : 0,
      'realtime.month_stop': this.stoppedForMonth ? 1 : 0,
      'realtime.batch_ms': this.batchMs(),
    };
  }

  /** Called after each position computation; publishes when a batch is due. Resolves when done, never rejects. */
  onPositions(): Promise<void> {
    const now = this.now();
    if (now - this.lastBatchAt < this.batchMs() - 50) return this.queue;
    this.lastBatchAt = now;
    return this.enqueue(() => this.publish([...this.watched], now));
  }

  /**
   * Read what browsers watch and act on the change: leave channels nobody
   * watches, send newly watched ones their full state at once. Runs every
   * {@link WATCH_POLL_MS}; only while connected, so a worker that cannot
   * send stops reading and browsers fall back to polling after 30 s.
   */
  refresh(): Promise<void> {
    return this.enqueue(async () => {
      if (this.counter.roll(this.now())) this.updateThrottle();
      if (!this.connected || this.stoppedForMonth) return;
      const ans = await this.opts.transport.watched(this.since).catch(() => null);
      if (!ans) {
        this.counters.watchFailures++;
        if (!this.watchWarned) this.log.warn('realtime could not read watched channels, keeping the last list');
        this.watchWarned = true;
        return;
      }
      this.watchWarned = false;
      this.announcedViewers = ans.viewers;
      if (!ans.channels) return;
      this.since = ans.v;
      await this.apply(channelSet(ans.channels), this.pubWatched);
    });
  }

  /** Wait for queued work (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      try {
        await fn();
      } catch (err) {
        this.counters.failures++;
        this.log.warn('realtime publish failed', { err });
      }
    });
    return this.queue;
  }

  private onStatus(s: TransportStatus): void {
    const was = this.connected;
    this.connected = s === 'connected';
    if (was === this.connected) return;
    if (this.connected) {
      this.log.info('realtime connected');
      void this.refresh();
    } else {
      // viewers may have missed messages: every channel gets its full state again once back
      this.sent.clear();
      this.svcSent.clear();
      this.log.warn('realtime disconnected, will reconnect');
    }
  }

  /** Legacy: the public `viewers` Presence state changed. */
  onPresence(state: Record<string, unknown>): void {
    this.presenceViewers = Object.keys(state).length;
    const next = watchedChannels(state);
    this.enqueue(() => this.apply(this.privWatched, next));
  }

  /** Make `priv` and `pub` the watched channels: leave what is gone, send what is new. */
  private async apply(priv: Set<ChannelName>, pub: Set<ChannelName>): Promise<void> {
    const next = new Set<Target>([...[...priv].map((c) => target(c, false)), ...[...pub].map((c) => target(c, true))]);
    const added = [...next].filter((c) => !this.watched.has(c));
    const removed = [...this.watched].filter((c) => !next.has(c));
    this.privWatched = priv;
    this.pubWatched = pub;
    if (!added.length && !removed.length) return;
    this.watched = next;
    const s = this.stats();
    this.log.info('realtime watched channels changed', {
      viewers: s['realtime.viewers'],
      tiles: s['realtime.watched_tiles'],
      svcs: s['realtime.watched_svcs'],
      public: pub.size,
      added: added.length,
      removed: removed.length,
    });
    for (const t of removed) {
      this.sent.delete(t);
      this.svcSent.delete(t);
      this.joined.delete(t);
      const { ch, isPublic } = untarget(t);
      await this.opts.transport.leave(ch, !isPublic).catch(() => {});
    }
    // a new viewer should not wait for the next batch
    if (added.length) await this.publish(added, this.now());
  }

  private updateThrottle(): void {
    const stop = this.counter.count >= STOP_AT;
    if (stop !== this.stoppedForMonth) {
      this.stoppedForMonth = stop;
      if (stop) {
        this.log.warn('realtime stopped for the month', { msgsThisMonth: this.counter.count, threshold: STOP_AT });
        // forget the viewers: nothing is sent, and the next poll after the month rolls over starts afresh
        void this.enqueue(() => this.apply(new Set(), new Set()));
        this.since = null;
      } else this.log.info('realtime resumed for the new month', { month: this.counter.month });
    }
    const on = this.counter.count >= THROTTLE_AT;
    if (on === this.throttled) return;
    this.throttled = on;
    if (on) this.log.warn('realtime throttle engaged', { msgsThisMonth: this.counter.count, threshold: THROTTLE_AT, batchMs: THROTTLED_BATCH_MS });
    else this.log.info('realtime throttle cleared', { month: this.counter.month, batchMs: BATCH_MS });
  }

  /** Send what changed on the given targets. */
  private async publish(targets: Target[], now: number): Promise<void> {
    if (this.counter.roll(now)) this.updateThrottle();
    if (!this.connected || this.stoppedForMonth || !targets.length) return;
    const t0 = Date.now();
    const { rows } = this.opts.positions();
    const byTile = new Map<string, RtTrain[]>();
    const byId = new Map<string, RtTrain>();
    for (const r of rows) {
      const t = rtTrain(r);
      byId.set(t.id, t);
      const k = tileKey(r.lat, r.lon);
      let list = byTile.get(k);
      if (!list) byTile.set(k, (list = []));
      list.push(t);
    }
    let n = 0;
    for (const tg of targets) {
      if (!this.watched.has(tg)) continue;
      const { ch, isPublic } = untarget(tg);
      const p = parseChannel(ch);
      if (!p) continue;
      const msg = p.kind === 'tile' ? this.tileMessage(tg, byTile.get(p.tile) ?? [], now) : this.svcMessage(tg, p.serviceId, byId.get(p.serviceId), now);
      if (!msg) continue;
      if (!(await this.ensureJoined(tg))) continue;
      const ok = await this.opts.transport.send(ch, !isPublic, POS_EVENT, msg.payload).catch(() => false);
      if (!ok) {
        this.counters.failures++;
        // join again from scratch next batch
        this.joined.delete(tg);
        await this.opts.transport.leave(ch, !isPublic).catch(() => {});
        continue;
      }
      n++;
      msg.commit();
    }
    this.counters.batches++;
    this.counters.lastBatchMs = Date.now() - t0;
    if (n) {
      this.counters.sent += n;
      this.counter.add(n, now);
      this.updateThrottle();
    }
  }

  private async ensureJoined(tg: Target): Promise<boolean> {
    if (this.joined.has(tg)) return true;
    if (this.joined.size >= MAX_JOINED_CHANNELS) {
      if (!this.capWarned) this.log.warn('realtime channel cap reached, some channels are not published', { cap: MAX_JOINED_CHANNELS });
      this.capWarned = true;
      return false;
    }
    const { ch, isPublic } = untarget(tg);
    const ok = await this.opts.transport.join(ch, !isPublic).catch(() => false);
    if (ok) this.joined.add(tg);
    else this.counters.failures++;
    return ok;
  }

  private tileMessage(tg: Target, trains: RtTrain[], now: number): { payload: PosPayload; commit(): void } | null {
    const prev = this.sent.get(tg);
    const next = new Map<string, string>();
    const changed: RtTrain[] = [];
    for (const t of trains) {
      const k = trainKey(t);
      next.set(t.id, k);
      if (prev?.get(t.id) !== k) changed.push(t);
    }
    const gone = prev ? [...prev.keys()].filter((id) => !next.has(id)) : [];
    const commit = () => this.sent.set(tg, next);
    if (!changed.length && !gone.length) {
      commit();
      return null;
    }
    return { payload: { t: now, trains: changed, gone }, commit };
  }

  private svcMessage(tg: Target, id: string, train: RtTrain | undefined, now: number): { payload: PosPayload; commit(): void } | null {
    const info = this.serviceInfo(id);
    const prev = this.sent.get(tg);
    const next = new Map<string, string>();
    if (train) next.set(id, trainKey(train));
    const moved = train && prev?.get(id) !== next.get(id);
    const gone = prev?.has(id) && !train ? [id] : [];
    const infoKey = info ? `${info.status},${info.delayMin}` : '';
    const infoChanged = this.svcSent.get(tg) !== infoKey;
    const commit = () => {
      this.sent.set(tg, next);
      this.svcSent.set(tg, infoKey);
    };
    if (!moved && !gone.length && !(infoChanged && info)) {
      commit();
      return null;
    }
    const payload: PosPayload = { t: now, trains: moved ? [train] : [], gone };
    if (info) {
      payload.status = info.status;
      payload.delay = info.delayMin;
    }
    return { payload, commit };
  }
}

/**
 * The Supabase transport: one Realtime WebSocket via `@supabase/supabase-js`,
 * plus the `live_watched` RPC over REST. supabase-js reconnects the socket by
 * itself; when the `worker` (or legacy `viewers`) join fails or times out
 * this recreates the channel with backoff.
 *
 * supabase-js keeps one channel per name on a client, so the legacy public
 * channels (`viewers` and the public twins of `tile:` and `svc:`) use a
 * second client and socket, opened only when the legacy switch is on.
 */
export async function supabaseTransport(
  url: string,
  key: string,
  logger: Logger,
  /** tests: an in-process WebSocket and a fetch for the RPC */
  io: { webSocket?: WebSocketLikeConstructor; fetch?: typeof fetch } = {},
): Promise<RealtimeTransport> {
  const { createClient, REALTIME_SUBSCRIBE_STATES } = await import('@supabase/supabase-js');
  const make = () =>
    createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: io.fetch ? { fetch: io.fetch } : undefined,
      realtime: {
        transport: io.webSocket,
        logger: (kind: string, msg: string) => (kind === 'error' ? logger.warn('realtime client', { kind, msg }) : undefined),
      },
    });
  type Client = ReturnType<typeof make>;
  type Channel = ReturnType<Client['channel']>;
  const client = make();
  let legacy: Client | null = null;
  const clientFor = (isPrivate: boolean): Client => (isPrivate ? client : (legacy ??= make()));
  const channels = new Map<string, { ch: Channel; joined: Promise<boolean>; client: Client }>();
  const keyOf = (name: string, isPrivate: boolean) => `${isPrivate ? 'p' : 'o'}|${name}`;
  let stopped = false;
  const retries = new Set<ReturnType<typeof setTimeout>>();

  /** Keep one long lived channel joined: up and down go to the callbacks, failures rejoin with backoff. */
  const keep = (owner: Client, open1: () => Channel, up: () => void, down: () => void) => {
    let fails = 0;
    const open = () => {
      const ch = open1();
      let current = true;
      ch.subscribe((status, err) => {
        if (stopped || !current) return;
        if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
          fails = 0;
          up();
          return;
        }
        down();
        if (status === REALTIME_SUBSCRIBE_STATES.CLOSED) return;
        fails++;
        const backoff = Math.min(5 * MIN, 1000 * 2 ** Math.min(fails, 9));
        logger.warn('realtime channel failed, will rejoin', { channel: ch.subTopic, status, err, fails, retryInMs: backoff });
        current = false;
        void owner.removeChannel(ch).catch(() => {});
        const t = setTimeout(() => {
          retries.delete(t);
          if (!stopped) open();
        }, backoff);
        retries.add(t);
      });
    };
    open();
  };

  return {
    start(h) {
      keep(
        client,
        () => client.channel(WORKER_CHANNEL, { config: { private: true } }),
        () => h.status('connected'),
        () => h.status('disconnected'),
      );
      const presence = h.presence;
      if (presence) {
        // legacy: tabs from before private channels; never affects the status above
        const old = clientFor(false);
        keep(
          old,
          () => {
            const ch = old.channel(VIEWERS_CHANNEL, { config: { presence: { key: 'gbtt-worker', enabled: true } } });
            ch.on('presence', { event: 'sync' }, () => presence(ch.presenceState()));
            return ch;
          },
          () => {},
          () => presence({}),
        );
      }
    },
    async watched(since) {
      const { data, error } = await client.rpc(WATCHED_RPC, { since });
      if (error || !data || typeof data !== 'object') return null;
      const a = data as Partial<WatchedAnswer>;
      if (typeof a.v !== 'string' || typeof a.viewers !== 'number') return null;
      return { v: a.v, viewers: a.viewers, channels: Array.isArray(a.channels) ? a.channels.filter((c): c is string => typeof c === 'string') : undefined };
    },
    join(name, isPrivate) {
      const k = keyOf(name, isPrivate);
      const have = channels.get(k);
      if (have) return have.joined;
      const owner = clientFor(isPrivate);
      const ch = owner.channel(name, { config: { private: isPrivate, broadcast: { self: false, ack: false } } });
      const joined = new Promise<boolean>((resolve) => {
        let settled = false;
        ch.subscribe((status) => {
          // after the first join supabase-js rejoins by itself when the socket comes back
          if (settled) return;
          settled = true;
          if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) return resolve(true);
          resolve(false);
          channels.delete(k);
          void owner.removeChannel(ch).catch(() => {});
        });
      });
      channels.set(k, { ch, joined, client: owner });
      return joined;
    },
    async leave(name, isPrivate) {
      const k = keyOf(name, isPrivate);
      const have = channels.get(k);
      if (!have) return;
      channels.delete(k);
      await have.client.removeChannel(have.ch);
    },
    async send(name, isPrivate, event, payload) {
      const have = channels.get(keyOf(name, isPrivate));
      // only over a joined channel on a live socket: an unjoined send() would fall back to REST
      if (!have || have.ch.state !== 'joined' || !have.client.realtime.isConnected()) return false;
      return (await have.ch.send({ type: 'broadcast', event, payload })) === 'ok';
    },
    async stop() {
      stopped = true;
      for (const t of retries) clearTimeout(t);
      for (const c of legacy ? [client, legacy] : [client]) {
        await c.removeAllChannels().catch(() => []);
        await c.realtime.disconnect().catch(() => {});
      }
    },
  };
}
