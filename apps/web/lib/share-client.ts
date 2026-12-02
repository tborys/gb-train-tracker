/**
 * Share links from the browser (design §7). One client for both modes:
 *  - supabase: the browser calls create_share, resolve_share and revoke_share
 *    through PostgREST with the anon key;
 *  - mock (Vercel demo): the same calls go to /api/share and
 *    /api/share/resolve, which answer in the RPC's JSON shape.
 * The token only ever travels in a JSON body, never in a URL (M2-AC9).
 */
import { hhmm, type CallView, type ServiceCard } from '@gbtt/shared';

/** `realtime: false` (the GBTT_REALTIME=off kill switch) keeps sharing on but makes the browser poll instead of opening a Realtime socket. */
export type ShareConfig = { mode: 'mock' } | { mode: 'supabase'; url: string; anonKey: string; realtime?: false } | { mode: 'off' };

export type EndedReason = 'arrived' | 'terminated' | 'cancelled';

/** What resolve_share returns for a live link. */
export interface ShareRecord {
  serviceId: string;
  alightTiploc: string | null;
  liveUntil: number;
  endedAt: number | null;
  endedReason: EndedReason | null;
}

export interface CreatedShare {
  token: string;
  /** null in demo mode: demo links cannot be revoked */
  revokeKey: string | null;
  hardExpiresAt: number;
  /** `/s#<token>` */
  path: string;
}

export interface ShareApi {
  create(serviceId: string, alightTiploc?: string | null, demoExpiry?: string): Promise<CreatedShare>;
  /** null when the link does not resolve, for whatever reason (design §7.3) */
  resolve(token: string, demoExpiry?: string): Promise<ShareRecord | null>;
  revoke(token: string, revokeKey: string): Promise<boolean>;
}

export type ShareErrorKind = 'busy' | 'not-shareable' | 'failed';

export class ShareError extends Error {
  readonly kind: ShareErrorKind;
  constructor(kind: ShareErrorKind) {
    super(
      kind === 'busy'
        ? 'Sharing is busy, try later.'
        : kind === 'not-shareable'
          ? 'This train can no longer be shared.'
          : 'Sharing failed, try again.',
    );
    this.kind = kind;
  }
}

/** Maps a create_share failure (PostgREST `{code, message}` or our demo `{error}`) to what the user sees. */
export function shareErrorFrom(body: unknown): ShareError {
  const msg = body && typeof body === 'object' ? String((body as Record<string, unknown>).message ?? (body as Record<string, unknown>).error ?? '') : '';
  if (/sharing is busy/i.test(msg)) return new ShareError('busy');
  if (/^share: /.test(msg) || /can be shared|unknown train/i.test(msg)) return new ShareError('not-shareable');
  return new ShareError('failed');
}

type J = Record<string, unknown>;
type Post = (url: string, body: J, headers?: Record<string, string>) => Promise<{ ok: boolean; body: unknown }>;

function poster(fetchImpl: typeof fetch): Post {
  return async (url, body, headers = {}) => {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    let parsed: unknown = null;
    try {
      parsed = await r.json();
    } catch {
      /* empty or non-JSON body */
    }
    return { ok: r.ok, body: parsed };
  };
}

const iso = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN);

export function parseRecord(v: unknown): ShareRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as J;
  const liveUntil = iso(r.live_until);
  if (typeof r.service_id !== 'string' || Number.isNaN(liveUntil)) return null;
  const endedAt = iso(r.ended_at);
  const reason = r.ended_reason;
  return {
    serviceId: r.service_id,
    alightTiploc: typeof r.alight_tiploc === 'string' ? r.alight_tiploc : null,
    liveUntil,
    endedAt: Number.isNaN(endedAt) ? null : endedAt,
    endedReason: reason === 'arrived' || reason === 'terminated' || reason === 'cancelled' ? reason : null,
  };
}

function parseCreated(v: unknown): CreatedShare {
  const r = (v ?? {}) as J;
  if (typeof r.token !== 'string' || !r.token) throw new ShareError('failed');
  return {
    token: r.token,
    revokeKey: typeof r.revoke_key === 'string' ? r.revoke_key : null,
    hardExpiresAt: iso(r.hard_expires_at),
    path: `/s#${r.token}`,
  };
}

export function supabaseShareApi(url: string, anonKey: string, fetchImpl: typeof fetch = fetch): ShareApi {
  const post = poster(fetchImpl);
  const base = `${url.replace(/\/+$/, '')}/rest/v1/rpc`;
  const auth = { apikey: anonKey, authorization: `Bearer ${anonKey}` };
  return {
    async create(serviceId, alightTiploc) {
      const r = await post(`${base}/create_share`, { service_id: serviceId, alight_tiploc: alightTiploc ?? null }, auth);
      if (!r.ok) throw shareErrorFrom(r.body);
      return parseCreated(r.body);
    },
    async resolve(token) {
      const r = await post(`${base}/resolve_share`, { token }, auth);
      if (!r.ok) throw new ShareError('failed');
      return parseRecord(r.body);
    },
    async revoke(token, revokeKey) {
      const r = await post(`${base}/revoke_share`, { token, revoke_key: revokeKey }, auth);
      if (!r.ok) throw new ShareError('failed');
      return r.body === true;
    },
  };
}

export function demoShareApi(fetchImpl: typeof fetch = fetch): ShareApi {
  const post = poster(fetchImpl);
  return {
    async create(serviceId, alightTiploc, demoExpiry) {
      const r = await post('/api/share', { serviceId, alightTiploc: alightTiploc ?? undefined, demoExpiry });
      if (!r.ok) throw shareErrorFrom(r.body);
      return parseCreated(r.body);
    },
    async resolve(token, demoExpiry) {
      const r = await post('/api/share/resolve', { token, demoExpiry });
      if (!r.ok) throw new ShareError('failed');
      return parseRecord(r.body);
    },
    async revoke() {
      return false;
    },
  };
}

export function shareApi(config: ShareConfig, fetchImpl: typeof fetch = fetch): ShareApi | null {
  if (config.mode === 'supabase') return supabaseShareApi(config.url, config.anonKey, fetchImpl);
  if (config.mode === 'mock') return demoShareApi(fetchImpl);
  return null;
}

/** The token from a location fragment (`#<token>`). */
export const tokenFromHash = (hash: string): string => hash.replace(/^#/, '');

interface HashSource {
  location: { hash: string };
  addEventListener(type: 'hashchange', fn: () => void): void;
  removeEventListener(type: 'hashchange', fn: () => void): void;
}

/**
 * Reports the share token now and on every `hashchange`: opening a second
 * link in the same tab changes only the fragment, so the page is not reloaded.
 * Returns the unsubscribe.
 */
export function watchShareToken(win: HashSource, onToken: (token: string) => void): () => void {
  let last: string | null = null;
  const read = () => {
    const t = tokenFromHash(win.location.hash);
    if (t === last) return;
    last = t;
    onToken(t);
  };
  read();
  win.addEventListener('hashchange', read);
  return () => win.removeEventListener('hashchange', read);
}

export type ViewState = { state: 'live'; record: ShareRecord } | { state: 'final'; record: ShareRecord & { endedReason: EndedReason } } | { state: 'ended' };

/** Live, inside the grace window (final state), or ended. Judged on the client clock too, so expiry shows even between checks. */
export function viewState(record: ShareRecord | null, now: number): ViewState {
  if (!record || now >= record.liveUntil) return { state: 'ended' };
  if (record.endedReason) return { state: 'final', record: { ...record, endedReason: record.endedReason } };
  return { state: 'live', record };
}

export const RECHECK_MS = 60_000;

/** Re-check resolve_share every 60 s, and just after live_until. */
export function nextCheckIn(record: ShareRecord, now: number): number {
  return Math.max(1000, Math.min(RECHECK_MS, record.liveUntil - now + 500));
}

/** "Arrived at Staines 17:42", "Terminated at York", "Cancelled". */
export function finalNote(reason: EndedReason, card: ServiceCard, record: Pick<ShareRecord, 'alightTiploc' | 'endedAt'>): string {
  if (reason === 'cancelled') return 'Cancelled';
  if (reason === 'terminated') {
    const lastReported = [...card.calls].reverse().find((c) => c.actArr !== undefined || c.actDep !== undefined);
    const at = card.cancelledAt?.name ?? lastReported?.name;
    return at ? `Terminated at ${at}` : 'Terminated';
  }
  const stop = record.alightTiploc ? card.calls.find((c, i) => i > 0 && c.tiploc === record.alightTiploc)?.name : undefined;
  const time = record.endedAt !== null ? ` ${hhmm(record.endedAt)}` : '';
  return `Arrived at ${stop ?? card.destination.name}${time}`;
}

/** Later public calls the sharer can pick as "I get off at" (the destination is the default, so it is not listed). */
export function alightOptions(card: Pick<ServiceCard, 'calls'>): CallView[] {
  const calls = card.calls;
  let lastPassed = 0;
  calls.forEach((c, i) => {
    if (c.passed || c.actArr !== undefined) lastPassed = i;
  });
  return calls.filter((c, i) => i > lastPassed && i < calls.length - 1 && c.isPublic && !c.cancelled);
}

/** Shares this browser created, so it can offer "Stop sharing". Revoke keys live here only (design §7.4). */
export interface StoredShare {
  token: string;
  revokeKey: string;
  serviceId: string;
  alightName?: string;
  expiresAt: number;
}

const STORE_KEY = 'gbtt.shares';
type KV = Pick<Storage, 'getItem' | 'setItem'>;

function readAll(store: KV): StoredShare[] {
  try {
    const v = JSON.parse(store.getItem(STORE_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as StoredShare[]).filter((s) => s && typeof s.token === 'string' && typeof s.revokeKey === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberShare(store: KV, s: StoredShare, now: number): void {
  store.setItem(STORE_KEY, JSON.stringify([...readAll(store).filter((x) => x.expiresAt > now && x.token !== s.token), s]));
}

export function sharesFor(store: KV, serviceId: string, now: number): StoredShare[] {
  return readAll(store).filter((s) => s.serviceId === serviceId && s.expiresAt > now);
}

export function forgetShare(store: KV, token: string): void {
  store.setItem(STORE_KEY, JSON.stringify(readAll(store).filter((s) => s.token !== token)));
}
