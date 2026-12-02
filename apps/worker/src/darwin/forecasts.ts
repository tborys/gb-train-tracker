/**
 * Darwin times onto the live calls, for `darwin_interp` (milestone 3, M3-T4).
 *
 * The Darwin store keeps each train's latest forecasts in SQLite
 * (`darwin_service`, `darwin_call`). Before each position tick this copies
 * them onto the in-memory calls of the services that changed: a service is
 * read when it first appears in the live state, and again whenever its
 * `darwin_service.updated_at` moves (every schedule or status message bumps
 * it). Calls are paired with the same rule the card uses (`matchDarwinCalls`).
 *
 * Without the Darwin tables (DARWIN_ENABLED never set) this does nothing, and
 * every estimated train stays `trust_interp`.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { darwinCallFromRow, latestRid, matchDarwinCalls, type DarwinCall } from '@gbtt/shared';
import type { LiveService, LiveState } from '../engine/state.ts';

/** rows written within this of the newest seen are read again (writes land in 2 s batches) */
const OVERLAP_MS = 10_000;

export class DarwinForecasts {
  private readonly db: DatabaseSync;
  private st: { changed: StatementSync; rids: StatementSync; calls: StatementSync } | null = null;
  private watermark = 0;
  /** live services already read once (a restored or re-activated service is a new object) */
  private seen = new WeakSet<LiveService>();
  /** services read since start */
  loads = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private statements() {
    if (this.st) return this.st;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'darwin_call'").get()) return null;
    this.st = {
      changed: this.db.prepare('SELECT DISTINCT service_id, updated_at FROM darwin_service WHERE updated_at > ?'),
      rids: this.db.prepare('SELECT rid, service_id, updated_at FROM darwin_service WHERE service_id = ? AND deactivated = 0'),
      calls: this.db.prepare('SELECT * FROM darwin_call WHERE rid = ?'),
    };
    return this.st;
  }

  /** Copy Darwin's times onto services that are new or changed since the last call. Returns the number read. */
  refresh(state: LiveState): number {
    const st = this.statements();
    if (!st) return 0;
    const due = new Set<LiveService>();
    for (const s of state.byId.values()) if (!this.seen.has(s)) due.add(s);
    let newest = this.watermark;
    for (const r of st.changed.all(this.watermark - OVERLAP_MS) as Array<{ service_id: string; updated_at: number }>) {
      newest = Math.max(newest, Number(r.updated_at));
      const s = state.byId.get(String(r.service_id));
      if (s) due.add(s);
    }
    this.watermark = newest;
    for (const s of due) {
      this.seen.add(s);
      this.load(s);
    }
    this.loads += due.size;
    return due.size;
  }

  private load(s: LiveService): void {
    const st = this.st!;
    const rid = latestRid(st.rids.all(s.serviceId) as Array<{ rid: string; service_id: string; updated_at: number }>).get(s.serviceId);
    const darwin = rid ? (st.calls.all(rid) as Array<Record<string, unknown>>).map(darwinCallFromRow) : [];
    applyDarwin(s, darwin);
  }
}

/** Set (or clear) each call's Darwin times from the train's Darwin calls. */
export function applyDarwin(s: LiveService, darwin: readonly DarwinCall[]): void {
  const matched = darwin.length ? matchDarwinCalls(s.calls.map((c) => ({ tiploc: c.tiploc, arrSched: c.schedArr, depSched: c.schedDep })), darwin) : [];
  s.calls.forEach((c, i) => {
    const d = matched[i];
    c.darwinArr = d ? (d.arrAt ?? d.arrEt ?? undefined) : undefined;
    c.darwinDep = d ? (d.depAt ?? d.depEt ?? undefined) : undefined;
    c.darwinDelayed = d?.delayed || undefined;
  });
}
