/**
 * Darwin message handling for the worker: Kafka values -> parser -> store,
 * plus the numbers for the per-minute stats line (all keys start `darwin.`).
 */
import type { DatabaseSync } from 'node:sqlite';
import { addDays, londonParts } from '@gbtt/shared';
import type { Metrics } from '../engine/metrics.ts';
import { parseEnvelope } from './parse.ts';
import { DarwinStore } from './store.ts';

/** a running service counts for the RID share only with a report this recent */
export const RUNNING_FRESH_MS = 30 * 60_000;

const pct = (n: number, d: number) => (d ? Math.round((1000 * n) / d) / 10 : 0);

export class DarwinFeed {
  readonly store: DarwinStore;
  private readonly metrics: Metrics;
  private last = { at: 0, msgs: 0, ts: 0, joined: 0 };
  private minute: Record<string, number> = {};

  constructor(db: DatabaseSync, metrics: Metrics) {
    this.metrics = metrics;
    this.store = new DarwinStore(db, metrics);
  }

  /** One chunk of Kafka message values. Never throws for bad input: it is counted. */
  handle(values: readonly string[], now: number): void {
    for (const v of values) {
      this.metrics.inc('darwin.msgs');
      const r = parseEnvelope(v, now);
      if (r.malformed) this.metrics.inc('darwin.parse_errors', r.malformed);
      if (r.ignored) this.metrics.inc('darwin.ignored', r.ignored);
      if (r.events.length) this.store.add(r.events, now);
    }
  }

  /** Keep today's and yesterday's run dates (a train that started yesterday can still be running). */
  housekeeping(now: number): number {
    return this.store.prune(addDays(londonParts(now).date, -1));
  }

  /**
   * Close the current interval (call once a minute, from the heartbeat): messages
   * per minute, join rate this minute, and the share of running services (reported in the last 30 min) with a RID.
   * `lag` is messages behind the topic end; `newestAt` the Kafka time of the newest message handled.
   */
  roll(now: number, extra: { lag?: number; newestAt?: number } = {}): void {
    const m = this.metrics;
    const msgs = m.get('darwin.msgs');
    const ts = m.get('darwin.ts');
    const joined = m.get('darwin.ts_joined');
    const mins = this.last.at ? (now - this.last.at) / 60_000 : 0;
    const r = this.store.runningWithRid(now - RUNNING_FRESH_MS);
    this.minute = {
      'darwin.msgs_per_min': mins ? Math.round((msgs - this.last.msgs) / mins) : 0,
      'darwin.ts_join_pct_min': pct(joined - this.last.joined, ts - this.last.ts),
      'darwin.running_with_rid_pct': pct(r.withRid, r.running),
    };
    if (extra.lag !== undefined) this.minute['darwin.lag'] = extra.lag;
    if (extra.newestAt) this.minute['darwin.age_s'] = Math.max(0, Math.round((now - extra.newestAt) / 1000));
    this.last = { at: now, msgs, ts, joined };
  }

  /** The last closed interval plus running totals, for the stats line and the heartbeat row. */
  stats(): Record<string, number> {
    const m = this.metrics;
    return {
      ...this.minute,
      'darwin.ts_join_pct': pct(m.get('darwin.ts_joined'), m.get('darwin.ts')),
      'darwin.msgs_total': m.get('darwin.msgs'),
      'darwin.parse_errors': m.get('darwin.parse_errors'),
      'darwin.pending': this.store.pending,
    };
  }
}
