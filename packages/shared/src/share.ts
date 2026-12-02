/**
 * Share-link rules (design §7, Q1/Q2 decided 15 Nov 2026).
 *
 * DEMO MODE ONLY: the token is a stateless, unsigned base64url payload
 * ("demo." prefix) holding the service id and creation time. It is not a
 * secret and grants nothing beyond public demo data. Real mode (M2) uses
 * 256-bit random tokens of which only sha256(token) is stored in Supabase,
 * resolved through SECURITY DEFINER RPCs, with the row deleted at expiry.
 */
import { HOUR, MIN } from './time.ts';
import type { ServiceCard } from './types.ts';

export const SHARE_GRACE = 30 * MIN; // Q1
export const SHARE_MAX_AFTER_ARRIVAL = 3 * HOUR; // Q2
export const SHARE_MAX_LIFETIME = 24 * HOUR; // Q2
const DEMO_PREFIX = 'demo.';
const MAX_DEMO_EXPIRY = 24 * HOUR;

export interface DemoSharePayload {
  v: 1;
  demo: true;
  /** service id */
  sid: string;
  /** created at, ms epoch */
  iat: number;
  /** optional accelerated expiry for testing, ms after iat */
  dx?: number;
  /** optional alighting stop (TIPLOC) */
  al?: string;
}

function b64urlEncode(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): string {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  return atob(b + '='.repeat((4 - (b.length % 4)) % 4));
}

export function encodeDemoToken(p: Omit<DemoSharePayload, 'v' | 'demo'>): string {
  const payload: DemoSharePayload = { v: 1, demo: true, sid: p.sid, iat: p.iat, ...(p.dx ? { dx: p.dx } : {}), ...(p.al ? { al: p.al } : {}) };
  return DEMO_PREFIX + b64urlEncode(JSON.stringify(payload));
}

export function decodeDemoToken(token: string): DemoSharePayload | null {
  if (!token.startsWith(DEMO_PREFIX) || token.length > 400) return null;
  try {
    const p = JSON.parse(b64urlDecode(token.slice(DEMO_PREFIX.length))) as Partial<DemoSharePayload>;
    if (p.v !== 1 || p.demo !== true || typeof p.sid !== 'string' || typeof p.iat !== 'number') return null;
    if (!/^[A-Za-z0-9]{1,8}:\d{4}-\d{2}-\d{2}$/.test(p.sid)) return null;
    if (p.dx !== undefined && (typeof p.dx !== 'number' || p.dx <= 0 || p.dx > MAX_DEMO_EXPIRY)) return null;
    if (p.al !== undefined && (typeof p.al !== 'string' || !/^[A-Z0-9]{1,7}$/.test(p.al))) return null;
    return { v: 1, demo: true, sid: p.sid, iat: p.iat, ...(p.dx ? { dx: p.dx } : {}), ...(p.al ? { al: p.al } : {}) };
  } catch {
    return null;
  }
}

/** "60s", "5m", "2h" or plain seconds -> ms (1 s .. 24 h), else null. */
export function parseDemoExpiry(v: string | null | undefined): number | null {
  if (!v) return null;
  const m = /^(\d{1,5})(s|m|h)?$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]) * (m[2] === 'h' ? HOUR : m[2] === 'm' ? MIN : 1000);
  return n >= 1000 && n <= MAX_DEMO_EXPIRY ? n : null;
}

export function hardExpiry(destSchedArr: number, createdAt: number): number {
  return Math.min(destSchedArr + SHARE_MAX_AFTER_ARRIVAL, createdAt + SHARE_MAX_LIFETIME);
}

export function canShare(card: Pick<ServiceCard, 'status'>): boolean {
  return card.status === 'activated' || card.status === 'running';
}

export type ShareState =
  /** following the train */
  | { state: 'live'; liveUntil: number }
  /** journey over, inside the grace window: show the final state, stop updating */
  | { state: 'final'; liveUntil: number; reason: NonNullable<ServiceCard['endedReason']> }
  /** link no longer works: generic "journey has ended" page */
  | { state: 'ended' };

export function resolveShareState(
  card: Pick<ServiceCard, 'destSchedArr' | 'endedAt' | 'endedReason'>,
  createdAt: number,
  now: number,
  demoExpiryMs?: number | null,
): ShareState {
  let until = hardExpiry(card.destSchedArr, createdAt);
  if (demoExpiryMs) until = Math.min(until, createdAt + demoExpiryMs);
  if (card.endedAt !== undefined && card.endedReason) {
    until = Math.min(until, card.endedAt + SHARE_GRACE);
    if (now >= until) return { state: 'ended' };
    return { state: 'final', liveUntil: until, reason: card.endedReason };
  }
  if (now >= until) return { state: 'ended' };
  return { state: 'live', liveUntil: until };
}
