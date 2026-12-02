/**
 * The client live layer (design §6), pure part: which Realtime channels a view
 * needs, and how `pos` messages merge into the trains from the snapshot.
 *
 * The snapshot is the base: it carries everything a marker needs (headcode,
 * origin, destination, position in words). Realtime messages carry positions
 * only, so they are kept as an overlay keyed by service id and drawn on top of
 * the base; each delta also brings the train's track stretch (`seg`). A train Realtime reports that the snapshot does not know yet is
 * held back until the next snapshot brings its details (see `unknown`).
 */
import {
  displayState,
  labelFor,
  MAX_TILE_CHANNELS,
  parseChannel,
  segFromRt,
  svcChannel,
  tileChannel,
  tileKey,
  tilesForBounds,
  type ChannelName,
  type PosPayload,
  type RtTrain,
  type ServiceCard,
  type ServiceStatus,
  type Snapshot,
  type TrainView,
} from '@gbtt/shared';

/** From this zoom the map watches its z8 tiles; zoomed out it polls the national snapshot (design §6.2). */
export const LIVE_ZOOM_FROM = 9;
/**
 * A snapshot can come from the CDN up to about 30 s old (s-maxage 10 plus
 * stale-while-revalidate 20), so a train Realtime removed stays removed
 * until a snapshot generated this long after the removal.
 */
export const SNAPSHOT_MAX_AGE_MS = 30_000;

export interface Viewport {
  zoom: number;
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface Subscription {
  /** the z8 tiles watched over Realtime; empty when zoomed out or when the view needs more than 6 */
  tiles: string[];
  serviceId: string | null;
  /** tile channels then the svc channel: never more than 6 + 1 */
  channels: ChannelName[];
}

/** The channels for a view and an open card or share view. */
export function subscriptionFor(view: Viewport | null, serviceId: string | null): Subscription {
  const tiles = view && view.zoom >= LIVE_ZOOM_FROM ? (tilesForBounds(view, MAX_TILE_CHANNELS) ?? []) : [];
  const channels = tiles.map(tileChannel);
  if (serviceId) channels.push(svcChannel(serviceId));
  return { tiles, serviceId, channels };
}

interface Overlay {
  train: RtTrain;
  /** batch time of the message it came in */
  t: number;
}

export interface LiveState {
  base: Map<string, TrainView>;
  baseAt: number;
  overlay: Map<string, Overlay>;
  /** service id -> batch time it was removed by a `gone` */
  removed: Map<string, number>;
  /** newest batch time seen per service, to drop messages that arrive out of order */
  lastT: Map<string, number>;
  /** status from `svc:` messages, newer than the snapshot's */
  status: Map<string, ServiceStatus>;
}

export function emptyLive(): LiveState {
  return { base: new Map(), baseAt: 0, overlay: new Map(), removed: new Map(), lastT: new Map(), status: new Map() };
}

/** A fresh snapshot replaces the base. Overlays stay: Realtime is newer than any cached snapshot. */
export function applySnapshot(s: LiveState, snap: Pick<Snapshot, 'trains' | 'generatedAt'>): void {
  s.base = new Map(snap.trains.map((t) => [t.serviceId, t]));
  s.baseAt = snap.generatedAt;
  for (const [id, at] of s.removed) if (snap.generatedAt - at > SNAPSHOT_MAX_AGE_MS) s.removed.delete(id);
  for (const id of s.status.keys()) if (!s.base.has(id) && !s.overlay.has(id)) s.status.delete(id);
}

/** The socket went down: messages may have been missed, so fall back to the snapshot alone. */
export function dropRealtime(s: LiveState): void {
  s.overlay.clear();
  s.removed.clear();
  s.lastT.clear();
  s.status.clear();
}

/** Forget overlays outside what is still watched (tiles left the view, card closed). */
export function keepWatched(s: LiveState, sub: Subscription): void {
  const tiles = new Set(sub.tiles);
  for (const [id, o] of s.overlay) if (id !== sub.serviceId && !tiles.has(tileKey(o.train.lat, o.train.lon))) s.overlay.delete(id);
}

function tileOf(s: LiveState, id: string): string | null {
  const o = s.overlay.get(id)?.train ?? s.base.get(id);
  return o ? tileKey(o.lat, o.lon) : null;
}

/**
 * Merge one `pos` message. Returns true when anything changed.
 *
 * A train crossing from tile A to tile B is in A's `gone` and B's `trains`
 * of the same batch, and the two messages can arrive in either order. So a
 * `gone` on a tile only removes a train that is still in that tile.
 */
export function applyPos(s: LiveState, channel: string, p: PosPayload): boolean {
  const ch = parseChannel(channel);
  if (!ch || typeof p?.t !== 'number') return false;
  let changed = false;
  for (const tr of p.trains ?? []) {
    if ((s.lastT.get(tr.id) ?? -Infinity) > p.t) continue;
    s.lastT.set(tr.id, p.t);
    s.overlay.set(tr.id, { train: tr, t: p.t });
    s.removed.delete(tr.id);
    changed = true;
  }
  for (const id of p.gone ?? []) {
    if ((s.lastT.get(id) ?? -Infinity) > p.t) continue;
    if (ch.kind === 'tile' && tileOf(s, id) !== ch.tile) continue;
    s.lastT.set(id, p.t);
    s.overlay.delete(id);
    s.removed.set(id, p.t);
    changed = true;
  }
  if (ch.kind === 'svc' && p.status && s.status.get(ch.serviceId) !== p.status) {
    s.status.set(ch.serviceId, p.status);
    changed = true;
  }
  return changed;
}

/** A snapshot train moved to where Realtime says it is. */
export function withPosition(base: TrainView, rt: RtTrain, now: number, status: ServiceStatus = base.status): TrainView | null {
  const state = displayState(rt.obs, status, now);
  if (state === 'removed') return null;
  // every delta replaces the snapshot's track stretch, so the renderer never follows a stale one
  const { segment: _stale, ...details } = base;
  const segment = segFromRt(rt.seg);
  return {
    ...details,
    lat: rt.lat,
    lon: rt.lon,
    bearing: rt.brg,
    method: rt.m,
    label: labelFor(rt.m),
    observedAt: rt.obs,
    delayMin: rt.d,
    status,
    state,
    ...(segment ? { segment } : {}),
  };
}

/** The trains to draw: snapshot details at the latest known position, sorted as the snapshot was. */
export function liveTrains(s: LiveState, now: number): TrainView[] {
  const out: TrainView[] = [];
  for (const [id, base] of s.base) {
    if (s.removed.has(id)) continue;
    const o = s.overlay.get(id);
    const status = s.status.get(id) ?? base.status;
    if (!o) {
      if (status === base.status) out.push(base);
      else if (displayState(base.observedAt, status, now) !== 'removed') out.push({ ...base, status });
      continue;
    }
    const t = withPosition(base, o.train, now, status);
    if (t) out.push(t);
  }
  return out;
}

/** Trains Realtime reports on a tile that the snapshot does not describe yet: a reason to fetch it again. */
export function unknownTrains(s: LiveState, sub: Subscription): string[] {
  const out: string[] = [];
  for (const [id] of s.overlay) if (!s.base.has(id) && id !== sub.serviceId) out.push(id);
  return out;
}

/**
 * Merge an `svc:` message into an open card. Returns the same card when
 * nothing changed, so React can skip the render.
 */
export function applySvc(card: ServiceCard, p: PosPayload, now: number): ServiceCard {
  if (typeof p?.t !== 'number') return card;
  let next = card;
  const rt = p.trains?.find((t) => t.id === card.serviceId);
  if (p.status && p.status !== card.status) next = { ...next, status: p.status };
  if (p.delay !== undefined && p.delay !== card.delayMin) next = { ...next, delayMin: p.delay };
  if (rt) {
    const base = card.position ?? cardTrain(card, rt);
    next = { ...next, position: withPosition(base, rt, now, next.status) };
  } else if (p.gone?.includes(card.serviceId) && card.position) {
    next = { ...next, position: null };
  } else if (next.position && next.status !== card.status) {
    const state = displayState(next.position.observedAt, next.status, now);
    next = { ...next, position: state === 'removed' ? null : { ...next.position, status: next.status, state } };
  }
  return next;
}

/** A card that had no position yet gets one from Realtime: the details come from the card. */
function cardTrain(card: ServiceCard, rt: RtTrain): TrainView {
  return {
    serviceId: card.serviceId,
    headcode: card.headcode,
    operator: card.operator,
    origin: card.origin,
    destination: card.destination,
    lat: rt.lat,
    lon: rt.lon,
    bearing: rt.brg,
    method: rt.m,
    label: labelFor(rt.m),
    observedAt: rt.obs,
    positionText: '',
    delayMin: rt.d,
    status: card.status,
    state: 'normal',
    ...(rt.seg ? { segment: segFromRt(rt.seg) } : {}),
    ...(card.powerType ? { powerType: card.powerType } : {}),
    ...(card.plannedClass ? { plannedClass: card.plannedClass } : {}),
  };
}

/** Publish-to-receive latency (`Date.now() - payload.t`), kept for the live p95 (M2-AC14). */
export class LatencyLog {
  private readonly samples: number[] = [];
  private readonly max: number;
  constructor(max = 2000) {
    this.max = max;
  }
  add(ms: number): void {
    this.samples.push(ms);
    if (this.samples.length > this.max) this.samples.shift();
  }
  stats(): { n: number; p50: number | null; p95: number | null; max: number | null } {
    const n = this.samples.length;
    if (!n) return { n, p50: null, p95: null, max: null };
    const sorted = [...this.samples].sort((a, b) => a - b);
    return { n, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted[n - 1]! };
  }
}

/** Nearest-rank percentile of an ascending list. */
export function percentile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}
