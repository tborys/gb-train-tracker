/**
 * Rolling window of not-yet-activated services (milestone 2): search and
 * station departures must find a train before TRUST activates it, often only
 * about an hour before departure. Every 10 minutes the passenger services
 * whose origin departure is in the next 3 hours are materialised in the local
 * store as 'scheduled'; the publisher mirrors them like any other service and
 * the activation later replaces the same `<uid>:<run date>` row.
 */
import type { DatabaseSync } from 'node:sqlite';
import { MIN } from '@gbtt/shared';
import type { TrustProcessor } from './trust-processor.ts';

export const SCHEDULED_WINDOW_MS = 3 * 60 * MIN;
export const SCHEDULED_INTERVAL_MS = 10 * MIN;
const CHUNK = 200;

/** Materialise the window in short transactions, yielding between them so the pipeline keeps running. */
export async function materialiseWindow(db: DatabaseSync, trust: TrustProcessor, now: number, horizonMs = SCHEDULED_WINDOW_MS): Promise<{ candidates: number; added: number }> {
  const candidates = trust.scheduledCandidates(now, now + horizonMs);
  let added = 0;
  for (let i = 0; i < candidates.length; i += CHUNK) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of candidates.slice(i, i + CHUNK)) if (trust.materialiseScheduled(c.uid, c.runDate, now, now + horizonMs, Date.now())) added++;
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
    await new Promise<void>((r) => setImmediate(r));
  }
  return { candidates: candidates.length, added };
}
