/**
 * TD identity matcher (design §4.1).
 *
 * A berth step carries only (area, berth, 4-char description, time). Once a
 * train is matched it is followed berth to berth within the area. Otherwise:
 * candidates = active services with that headcode whose schedule passes a
 * STANOX that SMART associates with the TD area and whose expected time
 * there is within MATCH_WINDOW (2 h) of the step. One candidate -> match;
 * several -> the one whose expected time at the area is nearest, only if it
 * is at least 10 min closer than the runner-up; else ambiguous (not used).
 *
 * Placement uses SMART (area, from, to) -> STANOX; berths without SMART rows
 * keep the identity but give no position (fall back to TRUST).
 * Matches are checked against later TRUST reports (false-match rate).
 */
import type { DatabaseSync } from 'node:sqlite';
import { MIN } from '@gbtt/shared';
import { isHeadcode, type TdEvent } from '../parse/td.ts';
import type { Metrics } from './metrics.ts';
import type { LiveService, LiveState } from './state.ts';

export const AMBIGUITY_MARGIN = 10 * MIN;
/** A candidate whose expected time in the area is further than this from the step is not the train. */
export const MATCH_WINDOW = 2 * 60 * MIN;
const CHECK_WINDOW = 10 * MIN;

export interface SmartStep {
  stanox: string;
  platform?: string;
  event?: string;
  offset: number;
}

export class SmartIndex {
  readonly steps = new Map<string, SmartStep>();
  readonly toBerth = new Map<string, SmartStep>();
  readonly areaStanox = new Map<string, Set<string>>();

  static fromDb(db: DatabaseSync): SmartIndex {
    const idx = new SmartIndex();
    for (const r of db.prepare('SELECT td, from_berth, to_berth, stanox, platform, event, offset_s FROM smart WHERE stanox IS NOT NULL').all() as Array<Record<string, string | number | null>>)
      idx.add(String(r.td), r.from_berth === null ? undefined : String(r.from_berth), r.to_berth === null ? undefined : String(r.to_berth), {
        stanox: String(r.stanox),
        platform: r.platform === null ? undefined : String(r.platform),
        event: r.event === null ? undefined : String(r.event),
        offset: Number(r.offset_s ?? 0),
      });
    return idx;
  }

  add(td: string, from: string | undefined, to: string | undefined, step: SmartStep): void {
    if (from && to) this.steps.set(`${td}|${from}|${to}`, step);
    if (to && !this.toBerth.has(`${td}|${to}`)) this.toBerth.set(`${td}|${to}`, step);
    const set = this.areaStanox.get(td) ?? new Set<string>();
    set.add(step.stanox);
    this.areaStanox.set(td, set);
  }

  lookup(area: string, from: string | undefined, to: string): SmartStep | undefined {
    return (from ? this.steps.get(`${area}|${from}|${to}`) : undefined) ?? this.toBerth.get(`${area}|${to}`);
  }
}

/** TD match counters for one TD area (same meaning as the national `td.*` counters). */
export interface AreaCounts {
  headcode_steps: number;
  matched: number;
  followed: number;
  ambiguous: number;
  unmatched: number;
  /** matched + followed steps of South Western Railway services (ATOC SW): picks the Wessex pilot areas */
  swr: number;
}

const emptyArea = (): AreaCounts => ({ headcode_steps: 0, matched: 0, followed: 0, ambiguous: 0, unmatched: 0, swr: 0 });

interface PendingCheck {
  serviceId: string;
  stanox: string;
  at: number;
  area: string;
}

export class TdMatcher {
  private readonly smart: SmartIndex;
  private readonly state: LiveState;
  private readonly metrics: Metrics;
  /** area|berth -> serviceId */
  private readonly occupied = new Map<string, string>();
  private pending: PendingCheck[] = [];
  /** per TD area, every area seen (about 100 nationally) */
  readonly areas = new Map<string, AreaCounts>();

  constructor(smart: SmartIndex, state: LiveState, metrics: Metrics) {
    this.smart = smart;
    this.state = state;
    this.metrics = metrics;
  }

  handle(ev: TdEvent): void {
    this.metrics.inc(`td.${ev.type}`);
    if (ev.type === 'CT') return;
    if (ev.type === 'CB') {
      this.occupied.delete(`${ev.area}|${ev.from}`);
      return;
    }
    if (!isHeadcode(ev.descr)) {
      this.metrics.inc('td.non_headcode');
      return;
    }
    const from = ev.type === 'CA' ? ev.from : undefined;
    this.metrics.inc('td.headcode_steps');
    let area = this.areas.get(ev.area);
    if (!area) this.areas.set(ev.area, (area = emptyArea()));
    area.headcode_steps++;
    let s: LiveService | undefined;
    const followedId = from ? this.occupied.get(`${ev.area}|${from}`) : undefined;
    const followed = followedId ? this.state.byId.get(followedId) : undefined;
    if (followed && followed.headcode === ev.descr) {
      s = followed;
      this.metrics.inc('td.followed');
      area.followed++;
    } else {
      const r = this.match(ev.area, ev.descr, ev.time);
      if (r === 'ambiguous') {
        this.metrics.inc('td.ambiguous');
        area.ambiguous++;
        return;
      }
      if (!r) {
        this.metrics.inc('td.unmatched');
        area.unmatched++;
        return;
      }
      s = r;
      this.metrics.inc('td.matched');
      area.matched++;
    }
    if (s.atoc === 'SW') area.swr++;
    if (from) this.occupied.delete(`${ev.area}|${from}`);
    this.occupied.set(`${ev.area}|${ev.to}`, s.serviceId);
    this.place(s, ev.area, from, ev.to, ev.time);
  }

  /** Candidate selection with the time-margin rule. */
  match(area: string, headcode: string, time: number): LiveService | 'ambiguous' | null {
    const areaSet = this.smart.areaStanox.get(area);
    if (!areaSet) return null;
    const scored: Array<{ s: LiveService; diff: number }> = [];
    for (const s of this.state.withHeadcode(headcode)) {
      let best = Infinity;
      for (const c of s.calls) {
        if (!c.stanox || !areaSet.has(c.stanox)) continue;
        const sched = c.schedArr ?? c.schedDep;
        if (sched === undefined) continue;
        best = Math.min(best, Math.abs(sched + (s.delayMin ?? 0) * MIN - time));
      }
      if (best <= MATCH_WINDOW) scored.push({ s, diff: best });
    }
    if (scored.length === 0) return null;
    scored.sort((a, b) => a.diff - b.diff);
    if (scored.length === 1) return scored[0]!.s;
    return scored[1]!.diff - scored[0]!.diff >= AMBIGUITY_MARGIN ? scored[0]!.s : 'ambiguous';
  }

  private place(s: LiveService, area: string, from: string | undefined, to: string, time: number): void {
    const step = this.smart.lookup(area, from, to);
    if (!step) {
      this.metrics.inc('td.unmapped');
      return;
    }
    // the call at that STANOX nearest to now in the schedule, not behind the last TRUST report
    let idx = -1;
    let bestDiff = Infinity;
    s.calls.forEach((c, i) => {
      if (c.stanox !== step.stanox || i < s.reportedIndex) return;
      const d = Math.abs((c.schedArr ?? c.schedDep ?? 0) + (s.delayMin ?? 0) * MIN - time);
      if (d < bestDiff) {
        bestDiff = d;
        idx = i;
      }
    });
    if (idx < 0) {
      this.metrics.inc('td.mapped_off_route');
      return;
    }
    const arriving = step.event === 'A' || step.event === 'C';
    s.td = { at: time, callIndex: idx, fraction: 0, atStation: arriving && Boolean(step.platform) && s.calls[idx]!.isPublic, area, berth: to };
    if (s.status === 'activated') s.status = 'running';
    s.lastReportAt = Math.max(s.lastReportAt ?? 0, time);
    this.metrics.inc('td.positioned');
    this.pending.push({ serviceId: s.serviceId, stanox: step.stanox, at: time, area });
  }

  /** False-match check against TRUST reports (M1-AC8). */
  onTrustMovement(s: LiveService, stanox: string, at: number): void {
    const areaSets = this.smart.areaStanox;
    const keep: PendingCheck[] = [];
    for (const p of this.pending) {
      if (at - p.at > CHECK_WINDOW) {
        this.metrics.inc('td.check_expired');
        continue;
      }
      if (p.serviceId !== s.serviceId) {
        keep.push(p);
        continue;
      }
      if (p.stanox === stanox && Math.abs(at - p.at) <= CHECK_WINDOW) this.metrics.inc('td.check_confirmed');
      else if (Math.abs(at - p.at) <= 3 * MIN && !areaSets.get(p.area)?.has(stanox)) this.metrics.inc('td.check_false');
      else keep.push(p);
    }
    this.pending = keep.slice(-5000);
  }
}
