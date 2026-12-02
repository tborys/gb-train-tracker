import { addDays, HOUR, londonParts } from '@gbtt/shared';

export interface RetentionFields {
  /** YYYY-MM-DD, the London run date */
  run_date: string;
  /** epoch ms */
  origin_dep: number | null;
  dest_arr: number | null;
  ended_at: number | null;
}

/**
 * The TypeScript copy of the service delete in `public.gbtt_retention()`
 * (supabase/migrations/20261117200000_core_schema.sql). A service it matches
 * is deleted by Supabase every 10 min, so the publisher must not send it.
 * Change both together; tests/db/retention-parity.test.ts runs both on the same rows.
 *
 *   run_date < London today
 *   and (run_date < today - 1 or ended_at < now - 1 h or coalesce(dest_arr, origin_dep) < now - 3 h)
 */
export function removedByRetention(s: RetentionFields, now: number, today = londonParts(now).date): boolean {
  if (!(s.run_date < today)) return false;
  if (s.run_date < addDays(today, -1)) return true;
  if (s.ended_at != null && s.ended_at < now - HOUR) return true;
  const last = s.dest_arr ?? s.origin_dep;
  return last != null && last < now - 3 * HOUR;
}
