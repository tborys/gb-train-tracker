/**
 * Realtime contract between the worker and the browser (design §6.4).
 *
 * Browsers subscribe to private `tile:` and `svc:` Broadcast channels and
 * announce the ones they joined with the `watch_live` RPC, a {@link watchList}
 * with a time to live. The worker polls `live_watched` and publishes only to
 * channels at least one browser announced, one `pos` message per channel per
 * batch. Only the worker can send: anon may receive on these channels and
 * nothing else (supabase/migrations/20261120100000_private_realtime.sql).
 *
 * The `viewers` Presence channel is the old way and is kept only while the
 * worker serves tabs opened before the switch (`GBTT_REALTIME_PUBLIC=1`).
 */
import type { PositionMethod, ServiceStatus, TrackSegment } from './types.ts';
import { isTileKey } from './geo.ts';

/** legacy public Presence channel, read by the worker only with `GBTT_REALTIME_PUBLIC=1` */
export const VIEWERS_CHANNEL = 'viewers';
/** the worker's own private channel; its join state tells the worker the socket is up */
export const WORKER_CHANNEL = 'worker';
/** the RPC a browser announces its joined channels with, and the worker's read of them */
export const WATCH_RPC = 'watch_live';
export const WATCHED_RPC = 'live_watched';
export const POS_EVENT = 'pos';
export const MAX_TILE_CHANNELS = 6;
export const MAX_SVC_CHANNELS = 1;

const TILE_PREFIX = 'tile:';
const SVC_PREFIX = 'svc:';
const SVC_RE = /^[A-Za-z0-9_:-]{1,64}$/;

export type ChannelName = `tile:${string}` | `svc:${string}`;

/** `tile:z8/<x>/<y>` for a tile key from {@link tileKey}. */
export function tileChannel(tile: string): ChannelName {
  return `${TILE_PREFIX}${tile}`;
}

export function svcChannel(serviceId: string): ChannelName {
  return `${SVC_PREFIX}${serviceId}`;
}

export type ParsedChannel = { kind: 'tile'; tile: string } | { kind: 'svc'; serviceId: string };

/** The kind and key of a channel name, or null for anything that is not a valid tile or svc channel. */
export function parseChannel(name: unknown): ParsedChannel | null {
  if (typeof name !== 'string') return null;
  if (name.startsWith(TILE_PREFIX)) {
    const tile = name.slice(TILE_PREFIX.length);
    return isTileKey(tile) ? { kind: 'tile', tile } : null;
  }
  if (name.startsWith(SVC_PREFIX)) {
    const serviceId = name.slice(SVC_PREFIX.length);
    return SVC_RE.test(serviceId) ? { kind: 'svc', serviceId } : null;
  }
  return null;
}

/**
 * What a browser announces: the valid tile and svc channel names among
 * `names`, deduplicated, at most 6 tiles then at most 1 service, in that
 * order. `watch_live` applies the same rule on the server.
 */
export function watchList(names: Iterable<unknown>): ChannelName[] {
  const tiles: ChannelName[] = [];
  let svc: ChannelName | null = null;
  for (const name of names) {
    const p = parseChannel(name);
    if (p?.kind === 'tile') {
      const c = tileChannel(p.tile);
      if (tiles.length < MAX_TILE_CHANNELS && !tiles.includes(c)) tiles.push(c);
    } else if (p?.kind === 'svc' && !svc) svc = svcChannel(p.serviceId);
  }
  return svc ? [...tiles, svc] : tiles;
}

/** The worker's read of what browsers watch (`live_watched`). */
export interface WatchedAnswer {
  /** a hash of the channel list; pass it back as `since` */
  v: string;
  /** tabs with a live announcement */
  viewers: number;
  /** the distinct channels; left out when `v` equals the `since` asked with */
  channels?: string[];
}

/** What each browser tracked on the legacy `viewers` channel. */
export interface ViewerPresence {
  channels: string[];
}

/** The presence payload for a client: at most 6 tiles and 1 service, deduplicated. */
export function viewerPresence(tiles: readonly string[], serviceId?: string | null): ViewerPresence {
  const channels: string[] = [...new Set(tiles)].slice(0, MAX_TILE_CHANNELS).map(tileChannel);
  if (serviceId) channels.push(svcChannel(serviceId));
  return { channels };
}

/**
 * Legacy: the channels watched by at least one viewer, from a Presence state
 * (`channel.presenceState()`: key -> list of tracked payloads). Invalid names
 * are ignored and each payload is capped at 6 tiles and 1 service, so one
 * misbehaving client cannot make the worker publish everywhere.
 */
export function watchedChannels(state: Record<string, unknown>): Set<ChannelName> {
  const out = new Set<ChannelName>();
  for (const metas of Object.values(state)) {
    if (!Array.isArray(metas)) continue;
    for (const meta of metas) {
      const list = (meta as Partial<ViewerPresence> | null)?.channels;
      if (!Array.isArray(list)) continue;
      let tiles = 0, svcs = 0;
      for (const name of list) {
        const p = parseChannel(name);
        if (!p) continue;
        if (p.kind === 'tile' && tiles++ < MAX_TILE_CHANNELS) out.add(tileChannel(p.tile));
        if (p.kind === 'svc' && svcs++ < MAX_SVC_CHANNELS) out.add(svcChannel(p.serviceId));
      }
    }
  }
  return out;
}

/** One train in a `pos` message (short keys: this is the hot path). */
export interface RtTrain {
  /** service id */
  id: string;
  lat: number;
  lon: number;
  /** bearing, whole degrees */
  brg: number;
  m: PositionMethod;
  /** ms epoch of the last real report */
  obs: number;
  /** delay in minutes, null when unknown */
  d: number | null;
  /** the stretch of track it is on: from TIPLOC, to TIPLOC, scheduled run time in ms */
  seg?: { f: string; t: string; r?: number };
}

/** The {@link TrackSegment} for a train's `seg`, or undefined when it has none. */
export function segFromRt(seg: RtTrain['seg']): TrackSegment | undefined {
  if (!seg) return undefined;
  return seg.r === undefined ? { from: seg.f, to: seg.t } : { from: seg.f, to: seg.t, runMs: seg.r };
}

/** Payload of the `pos` event on `tile:` and `svc:` channels. */
export interface PosPayload {
  /** ms epoch of the batch */
  t: number;
  /** trains that are new or changed in this channel since the last message (all of them on the first) */
  trains: RtTrain[];
  /** service ids that left this tile or the map */
  gone: string[];
  /** svc channels only: the service's current status */
  status?: ServiceStatus;
  /** svc channels only: the service's current delay in minutes */
  delay?: number | null;
}

/** Inputs to {@link rtTrain}: the worker's position row fields. */
export interface RtTrainSource {
  serviceId: string;
  lat: number;
  lon: number;
  bearing: number;
  method: PositionMethod;
  observedAt: number;
  delayMin: number | null;
  fromTiploc?: string;
  toTiploc?: string;
  runMs?: number;
}

export function rtTrain(p: RtTrainSource): RtTrain {
  const t: RtTrain = { id: p.serviceId, lat: p.lat, lon: p.lon, brg: Math.round(p.bearing), m: p.method, obs: p.observedAt, d: p.delayMin };
  if (p.fromTiploc && p.toTiploc) t.seg = p.runMs === undefined ? { f: p.fromTiploc, t: p.toTiploc } : { f: p.fromTiploc, t: p.toTiploc, r: p.runMs };
  return t;
}
