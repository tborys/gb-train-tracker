/**
 * Realtime messages per hour for N concurrent viewers, before (Presence on
 * `viewers`) and after (private channels plus `watch_live`), for
 * docs/security.md. Supabase counts every message Realtime receives and every
 * message it delivers, so one broadcast to k subscribers is 1 + k.
 *
 *   node scripts/realtime-estimate.ts [viewers...]
 *
 * The model, per viewer on a zoomed in map: 4 tile channels plus a card open
 * half the time, and one view change (pan, zoom or card) a minute. Viewers
 * overlap, so the distinct channels are 3 per viewer, and the worker sends
 * on at most 90. Every published channel gets one message per 5 s batch and
 * every subscription is counted as served (upper bounds: quiet tiles send
 * nothing, and channels past the cap are not published). Supabase Free takes 200 concurrent
 * connections; viewers past that poll the CDN and cost no messages.
 */
import { MAX_JOINED_CHANNELS } from '../apps/worker/src/publish/realtime.ts';

export interface Model {
  tilesPerViewer: number;
  svcPerViewer: number;
  changesPerMinute: number;
  distinctPerViewer: number;
  batchMs: number;
  maxChannels: number;
  maxConnections: number;
  /** browser announcements: renewals a minute on top of changes */
  renewalsPerMinute: number;
  workerPollMs: number;
}

export const MODEL: Model = {
  tilesPerViewer: 4,
  svcPerViewer: 0.5,
  changesPerMinute: 1,
  distinctPerViewer: 3,
  batchMs: 5_000,
  maxChannels: MAX_JOINED_CHANNELS,
  maxConnections: 200,
  renewalsPerMinute: 1,
  workerPollMs: 5_000,
};

/** Supabase Free: 100 Realtime messages a second */
export const FREE_MSGS_PER_HOUR = 100 * 3600;
export const FREE_MSGS_PER_MONTH = 2_000_000;

export interface Estimate {
  viewers: number;
  /** viewers holding a Realtime connection */
  connected: number;
  /** Presence messages an hour (before only) */
  presence: number;
  /** `pos` broadcasts an hour, sent plus delivered (the same before and after) */
  pos: number;
  before: number;
  after: number;
  /** REST calls an hour that replace Presence: browser announcements and the worker's reads (not Realtime messages) */
  restCalls: number;
}

export function estimate(viewers: number, m: Model = MODEL): Estimate {
  const n = Math.min(viewers, m.maxConnections);
  const perHour = 3_600_000;
  const batches = perHour / m.batchMs;
  const distinct = n * m.distinctPerViewer;
  const published = Math.min(m.maxChannels, distinct);
  // upper bound: every subscription is on a published channel (past the 90 channel cap some viewers get none and poll)
  const subscribed = n * (m.tilesPerViewer + m.svcPerViewer);
  const pos = batches * (published + subscribed);
  // each track is received once and delivered to every member of `viewers` (the viewers and the worker)
  const presence = n * m.changesPerMinute * 60 * (1 + n + 1);
  const restCalls = n * (m.changesPerMinute + m.renewalsPerMinute) * 60 + perHour / m.workerPollMs;
  return { viewers, connected: n, presence, pos, before: presence + pos, after: pos, restCalls };
}

if (import.meta.main) {
  const ns = process.argv.slice(2).map(Number).filter((x) => x > 0);
  const fmt = (x: number) => Math.round(x).toLocaleString('en-GB');
  const pct = (x: number) => `${Math.round((100 * x) / FREE_MSGS_PER_MONTH)}%`;
  console.log('| Viewers | On Realtime | Presence | pos | Before, per hour | After, per hour | Before, share of 2M a month | After | REST calls added |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const v of ns.length ? ns : [10, 100, 500]) {
    const e = estimate(v);
    console.log(`| ${v} | ${e.connected} | ${fmt(e.presence)} | ${fmt(e.pos)} | ${fmt(e.before)} | ${fmt(e.after)} | ${pct(e.before)} | ${pct(e.after)} | ${fmt(e.restCalls)} |`);
  }
}
