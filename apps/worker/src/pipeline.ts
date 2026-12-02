/**
 * Message pipeline: raw STOMP bodies (live, or the mock feed) -> parsers ->
 * VSTP store / TRUST processor / TD matcher -> live state -> positions.
 */
import type { DatabaseSync } from 'node:sqlite';
import { londonParts } from '@gbtt/shared';
import { parseTdBody } from './parse/td.ts';
import { parseTrustBody } from './parse/trust.ts';
import { parseVstp } from './schedule/vstp.ts';
import { ScheduleStore } from './schedule/store.ts';
import { LocationIndex } from './engine/locations.ts';
import { Metrics } from './engine/metrics.ts';
import { LiveState } from './engine/state.ts';
import { SmartIndex, TdMatcher } from './engine/td-matcher.ts';
import { TrustProcessor } from './engine/trust-processor.ts';
import { computePositions, type PositionRow } from './engine/positions.ts';
import { PositionWriter } from './engine/writer.ts';
import { PathCache } from './geometry/build.ts';
import type { AreaCounts } from './engine/td-matcher.ts';
import { DarwinForecasts } from './darwin/forecasts.ts';

/**
 * Pilot TD areas (design Q8: the Wessex areas on the SWR network) when none
 * are configured: an area is in the pilot when at least half of its matched
 * steps are South Western Railway trains, over at least this many matches.
 */
export const PILOT_MIN_MATCHED = 100;
export const PILOT_MIN_SWR_SHARE = 0.5;

export interface PipelineOptions {
  /** TD area ids for the pilot match rate (GBTT_PILOT_TD_AREAS); unset = chosen from the data */
  pilotTdAreas?: readonly string[];
  /** use Darwin's forecasts for estimated positions (darwin_interp); set when the worker reads Darwin */
  darwin?: boolean;
}

const pct = (n: number, d: number) => (d ? Math.round((1000 * n) / d) / 10 : 0);

export class Pipeline {
  readonly db: DatabaseSync;
  readonly store: ScheduleStore;
  readonly locs: LocationIndex;
  readonly state = new LiveState();
  readonly metrics = new Metrics();
  readonly smart: SmartIndex;
  readonly trust: TrustProcessor;
  readonly td: TdMatcher;
  readonly writer: PositionWriter;
  readonly paths: PathCache;
  readonly pilotTdAreas?: readonly string[];
  readonly darwin: DarwinForecasts | null;

  constructor(db: DatabaseSync, opts: PipelineOptions = {}) {
    this.db = db;
    this.pilotTdAreas = opts.pilotTdAreas?.length ? opts.pilotTdAreas : undefined;
    this.store = new ScheduleStore(db);
    this.locs = LocationIndex.fromDb(db);
    this.smart = SmartIndex.fromDb(db);
    this.trust = new TrustProcessor(db, this.store, this.locs, this.state, this.metrics);
    this.td = new TdMatcher(this.smart, this.state, this.metrics);
    this.trust.listener = { onMovement: (s, stanox, at) => this.td.onTrustMovement(s, stanox, at) };
    this.writer = new PositionWriter(db);
    this.paths = new PathCache(db);
    this.darwin = opts.darwin ? new DarwinForecasts(db) : null;
  }

  handle(topic: string, body: string, now: number): void {
    if (topic.startsWith('TD_')) {
      const r = parseTdBody(body);
      if (r.malformed) this.metrics.inc('td.malformed', r.malformed);
      for (const e of r.events) this.td.handle(e);
    } else if (topic.startsWith('TRAIN_MVT')) {
      const r = parseTrustBody(body);
      if (r.malformed) this.metrics.inc('trust.malformed', r.malformed);
      if (r.ignored) this.metrics.inc('trust.ignored', r.ignored);
      for (const e of r.events) this.trust.handle(e, now);
    } else if (topic.startsWith('VSTP')) {
      const v = parseVstp(body);
      if (!v) this.metrics.inc('vstp.malformed');
      else if (v.kind === 'create') {
        this.store.upsert(v.rec, 'vstp');
        this.metrics.inc('vstp.created');
      } else {
        this.store.remove(v.uid, v.startDate, v.stp);
        this.metrics.inc('vstp.deleted');
      }
    } else this.metrics.inc('other_topic');
  }

  /** Compute positions and write the batch (call every POSITION_INTERVAL_MS). */
  tick(now: number): { rows: PositionRow[]; upserted: number; deleted: number; failed: number } {
    try {
      this.darwin?.refresh(this.state);
    } catch {
      // a busy lock or a bad row: positions carry on with the Darwin times already held
      this.metrics.inc('darwin.forecast_errors');
    }
    const rows = computePositions(this.state, now, this.paths);
    const r = this.writer.flush(rows, now);
    if (r.failed) this.metrics.inc('db.position_write_failed', r.failed);
    return { rows, ...r };
  }

  /** Purge stale services, prune old rows, and drop pruned services from memory too. */
  housekeeping(now: number): void {
    this.state.purge(now);
    for (const id of this.writer.prune(londonParts(now).date)) this.state.drop(id);
  }

  /** The pilot TD areas: the configured list, or the areas where SWR trains are most of the matches. */
  pilotAreas(): string[] {
    if (this.pilotTdAreas) return [...this.pilotTdAreas].sort();
    const out: string[] = [];
    for (const [id, a] of this.td.areas) {
      const m = a.matched + a.followed;
      if (m >= PILOT_MIN_MATCHED && a.swr >= PILOT_MIN_SWR_SHARE * m) out.push(id);
    }
    return out.sort();
  }

  /** Match rates for every TD area seen (for the hourly log; the heartbeat carries the pilot areas only). */
  areaStats(): Record<string, AreaCounts & { match_pct: number }> {
    const out: Record<string, AreaCounts & { match_pct: number }> = {};
    for (const [id, a] of [...this.td.areas].sort(([x], [y]) => x.localeCompare(y))) out[id] = { ...a, match_pct: pct(a.matched + a.followed, a.headcode_steps) };
    return out;
  }

  /** Pilot-area TD figures for the heartbeat (M1-AC8): totals plus steps and match % per pilot area. */
  private pilotStats(): Record<string, number> {
    const areas = this.pilotAreas();
    const sum = { steps: 0, matched: 0, ambiguous: 0 };
    const per: Record<string, number> = {};
    for (const id of areas) {
      const a = this.td.areas.get(id);
      if (!a) continue;
      sum.steps += a.headcode_steps;
      sum.matched += a.matched + a.followed;
      sum.ambiguous += a.ambiguous;
      per[`td_area.${id}.steps`] = a.headcode_steps;
      per[`td_area.${id}.match_pct`] = pct(a.matched + a.followed, a.headcode_steps);
    }
    return {
      td_pilot_areas: areas.length,
      td_headcode_steps_pilot: sum.steps,
      td_match_pct_pilot: pct(sum.matched, sum.steps),
      td_ambiguous_pct_pilot: pct(sum.ambiguous, sum.steps),
      ...per,
    };
  }

  /** Stats for the heartbeat / logs: positioned trains by method + counters. */
  stats(rows: PositionRow[]): Record<string, number> {
    const byMethod: Record<string, number> = { trains: rows.length, td_berth: 0, trust_interp: 0, darwin_interp: 0, trust_at: 0 };
    for (const r of rows) byMethod[r.method] = (byMethod[r.method] ?? 0) + 1;
    const m = this.metrics.snapshot();
    const steps = m['td.headcode_steps'] ?? 0;
    const matched = (m['td.matched'] ?? 0) + (m['td.followed'] ?? 0);
    // Planned cancellations (TRUST activates these too) and filtered
    // non-passenger trains (ECS, freight) are excluded on purpose, so the
    // rate counts only passenger activations that should run.
    const skipped = (m['trust.activation_stp_cancelled'] ?? 0) + Object.entries(m).reduce((n, [k, v]) => (k.startsWith('filtered.') ? n + v : n), 0);
    const acts = (m['trust.activations'] ?? 0) - skipped;
    return {
      ...byMethod,
      // share of interpolated trains timed by a Darwin forecast rather than scheduled + delay
      darwin_interp_pct: pct(byMethod.darwin_interp!, byMethod.darwin_interp! + byMethod.trust_interp!),
      live_services: this.state.byId.size,
      td_match_pct: pct(matched, steps),
      td_ambiguous_pct: pct(m['td.ambiguous'] ?? 0, steps),
      activation_resolved_pct: acts > 0 ? pct(m['trust.activation_resolved'] ?? 0, acts) : 0,
      ...this.pilotStats(),
    };
  }
}
