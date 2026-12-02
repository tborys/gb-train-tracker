/**
 * Share links in demo mode (stateless tokens; see packages/shared/src/share.ts).
 * The answers use the same JSON shape as the Supabase create_share and
 * resolve_share RPCs, so the browser has one share client for both modes.
 * In Supabase mode the browser calls the RPCs directly and these are unused.
 */
import { canShare, decodeDemoToken, encodeDemoToken, parseDemoExpiry, resolveShareState, type ServiceCard } from '@gbtt/shared';
import type { DataSource } from './source.ts';

export type CreateResult =
  | { ok: true; body: { token: string; revoke_key: null; hard_expires_at: string } }
  | { ok: false; status: number; error: string };

/** The resolve_share JSON, or null. */
export interface ResolvedJson {
  service_id: string;
  alight_tiploc: string | null;
  live_until: string;
  ended_at: string | null;
  ended_reason: string | null;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/** The alighting call, when it is a later calling point (index > 0). */
function alightCall(card: ServiceCard, tiploc: string | undefined) {
  if (!tiploc) return null;
  const i = card.calls.findIndex((c, n) => n > 0 && c.tiploc === tiploc && c.isPublic && !c.cancelled);
  return i > 0 ? card.calls[i]! : null;
}

/** The card as seen by a share: if the sharer gets off early, the journey ends at that stop. */
function journeyEnd(card: ServiceCard, alight: ReturnType<typeof alightCall>): Pick<ServiceCard, 'destSchedArr' | 'endedAt' | 'endedReason'> {
  if (!alight) return card;
  const arrived = alight.actArr ?? alight.actDep;
  if (arrived !== undefined) return { destSchedArr: alight.schedArr ?? card.destSchedArr, endedAt: arrived, endedReason: 'arrived' };
  return { destSchedArr: alight.schedArr ?? card.destSchedArr, endedAt: card.endedAt, endedReason: card.endedReason };
}

export async function createShare(src: DataSource, serviceId: unknown, now: number, demoExpiry?: unknown, alightTiploc?: unknown): Promise<CreateResult> {
  if (src.mode !== 'mock') return { ok: false, status: 501, error: 'Sharing in this mode goes straight to Supabase.' };
  if (typeof serviceId !== 'string' || serviceId.length > 40) return { ok: false, status: 400, error: 'Unknown train.' };
  const card = await src.card(serviceId, now);
  if (!card) return { ok: false, status: 404, error: 'Unknown train.' };
  if (!canShare(card)) return { ok: false, status: 409, error: 'Only trains that are about to run or running can be shared.' };
  const al = typeof alightTiploc === 'string' && alightTiploc ? alightTiploc : undefined;
  const alight = alightCall(card, al);
  if (al && (!alight || alight.passed)) return { ok: false, status: 409, error: 'Only trains that are about to run or running can be shared.' };
  const dx = typeof demoExpiry === 'string' ? parseDemoExpiry(demoExpiry) : null;
  const token = encodeDemoToken({ sid: serviceId, iat: now, ...(dx ? { dx } : {}), ...(al ? { al } : {}) });
  const s = resolveShareState(journeyEnd(card, alight), now, now, dx);
  const until = s.state === 'ended' ? now : s.liveUntil;
  return { ok: true, body: { token, revoke_key: null, hard_expires_at: isoOf(until) } };
}

/** Anything that does not resolve gives null, the same as resolve_share (design §7.3). */
export async function resolveShare(src: DataSource, token: unknown, now: number, demoExpiry?: unknown): Promise<ResolvedJson | null> {
  if (src.mode !== 'mock' || typeof token !== 'string') return null;
  const p = decodeDemoToken(token);
  if (!p) return null;
  const card = await src.card(p.sid, now);
  if (!card) return null;
  const dx = (typeof demoExpiry === 'string' ? parseDemoExpiry(demoExpiry) : null) ?? p.dx ?? null;
  const end = journeyEnd(card, alightCall(card, p.al));
  const s = resolveShareState(end, p.iat, now, dx);
  if (s.state === 'ended') return null;
  const ended = s.state === 'final';
  return {
    service_id: p.sid,
    alight_tiploc: p.al ?? null,
    live_until: isoOf(s.liveUntil),
    ended_at: ended && end.endedAt !== undefined ? isoOf(end.endedAt) : null,
    ended_reason: ended ? s.reason : null,
  };
}
