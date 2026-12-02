/**
 * Mock feed for DATA_MODE=mock (the default without NR credentials).
 *
 * Generates recorded-style raw messages from the shared demo timetable:
 * VSTP schedules, TRUST 0001/0003/0002 and TD CA/CC/CB steps, in the
 * documented Open Rail Data JSON formats. The worker processes them through
 * the same parsers, schedule store, TRUST processor and TD matcher as live
 * data. Reference data (locations, CORPUS-like codes, SMART berths) for the
 * demo routes is seeded into the local store.
 */
import type { DatabaseSync } from 'node:sqlite';
import { hhmm, londonParts, MIN } from '@gbtt/shared';
import {
  ACTIVATION_LEAD,
  distanceM,
  expandedCalls,
  instancesDepartingBetween,
  MOCK_PATTERNS,
  type MockInstance,
  type MockPattern,
} from './shared.ts';
import { utcToTrust } from '../parse/trust-time.ts';

export const MOCK_TD_AREA = 'ZW';
const VSTP_LEAD = 2 * 60 * MIN;

export interface RawMessage {
  at: number;
  topic: 'TRAIN_MVT_ALL_TOC' | 'TD_ALL_SIG_AREA' | 'VSTP_ALL';
  body: string;
}

interface TdTemplate {
  kind: 'arr' | 'dep' | 'seg' | 'interpose' | 'clear';
  callIndex: number;
  /** seg step k of n on the segment callIndex -> callIndex+1 */
  k?: number;
  n?: number;
  from?: string;
  to?: string;
}

/** Deterministic codes for the demo network. */
class Codes {
  readonly stanox = new Map<string, string>();
  readonly berths = new Map<string, string>();
  constructor() {
    const tiplocs = new Set<string>();
    for (const p of MOCK_PATTERNS) for (const { st } of expandedCalls(p)) tiplocs.add(st.tiploc);
    [...tiplocs].sort().forEach((t, i) => this.stanox.set(t, String(90000 + i)));
  }
  berth(key: string): string {
    let b = this.berths.get(key);
    if (!b) {
      b = (this.berths.size + 1).toString(36).toUpperCase().padStart(4, '0');
      this.berths.set(key, b);
    }
    return b;
  }
}

export class MockFeed {
  readonly codes = new Codes();
  private readonly templates = new Map<string, TdTemplate[]>();
  readonly smartRows: Array<{ from: string; to: string; stanox: string; platform?: string; event: string }> = [];
  private readonly cache = new Map<string, RawMessage[]>();

  constructor() {
    const seen = new Set<string>();
    for (const p of MOCK_PATTERNS) {
      if (!p.tdLive) continue;
      const t = this.buildTemplates(p);
      this.templates.set(p.id, t);
      const calls = expandedCalls(p);
      for (const s of t) {
        if ((s.kind === 'arr' || s.kind === 'dep') && s.from && s.to) {
          const key = `${s.from}|${s.to}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const c = calls[s.callIndex]!;
          this.smartRows.push({
            from: s.from,
            to: s.to,
            stanox: this.codes.stanox.get(c.st.tiploc)!,
            platform: s.kind === 'arr' ? '1' : undefined,
            event: s.kind === 'arr' ? 'A' : 'D',
          });
        }
      }
    }
  }

  private buildTemplates(p: MockPattern): TdTemplate[] {
    const calls = expandedCalls(p);
    const out: TdTemplate[] = [];
    const plat = (i: number) => this.codes.berth(`P|${calls[i]!.st.tiploc}`);
    const seg = (i: number, k: number) => this.codes.berth(`S|${calls[i]!.st.tiploc}|${calls[i + 1]!.st.tiploc}|${k}`);
    let prev = plat(0);
    out.push({ kind: 'interpose', callIndex: 0, to: prev });
    calls.forEach((c, i) => {
      const pass = c.spec.length === 2;
      if (i > 0 && !pass) {
        out.push({ kind: 'arr', callIndex: i, from: prev, to: plat(i) });
        prev = plat(i);
      }
      if (i < calls.length - 1) {
        const n = Math.max(1, Math.round(distanceM(c.st, calls[i + 1]!.st) / 1200));
        out.push({ kind: 'dep', callIndex: i, from: prev, to: seg(i, 0) });
        prev = seg(i, 0);
        for (let k = 1; k < n; k++) {
          out.push({ kind: 'seg', callIndex: i, k, n, from: prev, to: seg(i, k) });
          prev = seg(i, k);
        }
      }
    });
    out.push({ kind: 'clear', callIndex: calls.length - 1, from: prev });
    return out;
  }

  /**
   * Seed demo reference data (replaces location/corpus/smart rows). Refuses
   * to run on a database whose locations did not come from this seed, so mock
   * mode can never wipe downloaded CORPUS/SMART/NaPTAN/BPLAN data.
   */
  seedReference(db: DatabaseSync): void {
    const real = db.prepare("SELECT count(*) AS n FROM location WHERE coord_source IS NOT 'demo'").get() as { n: number };
    if (real.n > 0) throw new Error(`refusing to seed demo data: the database holds real reference data (${real.n} locations); use a separate GBTT_DB_PATH`);
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM location; DELETE FROM corpus; DELETE FROM smart;');
      const loc = db.prepare('INSERT OR REPLACE INTO location (tiploc, stanox, crs, name, lat, lon, is_station, coord_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const cor = db.prepare('INSERT INTO corpus (tiploc, stanox, crs, name) VALUES (?, ?, ?, ?)');
      const done = new Set<string>();
      for (const p of MOCK_PATTERNS)
        for (const { st } of expandedCalls(p)) {
          if (done.has(st.tiploc)) continue;
          done.add(st.tiploc);
          const stanox = this.codes.stanox.get(st.tiploc)!;
          loc.run(st.tiploc, stanox, st.crs ?? null, st.name, st.lat, st.lon, st.isStation ? 1 : 0, 'demo');
          cor.run(st.tiploc, stanox, st.crs ?? null, st.name.toUpperCase());
        }
      const sm = db.prepare("INSERT INTO smart (td, from_berth, to_berth, stanox, platform, event, step_type, offset_s) VALUES (?, ?, ?, ?, ?, ?, 'B', 0)");
      for (const r of this.smartRows) sm.run(MOCK_TD_AREA, r.from, r.to, r.stanox, r.platform ?? null, r.event);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 10-character TRUST-style id, unique per demo service and day. */
  trainId(inst: MockInstance): string {
    const call = String.fromCharCode(65 + (Math.floor(inst.n / 80) % 26));
    return `${inst.pattern.uid}${inst.headcode}M${call}${inst.runDate.slice(8, 10)}`;
  }

  /** All raw messages for one service instance, in time order. */
  messagesFor(inst: MockInstance): RawMessage[] {
    const hit = this.cache.get(inst.serviceId);
    if (hit) return hit;
    const out: RawMessage[] = [];
    const p = inst.pattern;
    const calls = inst.calls;
    const last = calls.length - 1;
    const trainId = this.trainId(inst);
    const stanox = (i: number) => this.codes.stanox.get(calls[i]!.st.tiploc)!;
    const ts = (ms: number) => String(utcToTrust(Math.round(ms)));
    const trust = (at: number, msgType: string, body: Record<string, unknown>) =>
      out.push({ at, topic: 'TRAIN_MVT_ALL_TOC', body: JSON.stringify([{ header: { msg_type: msgType, source_system_id: 'TRUST', original_data_source: 'DEMO', msg_queue_timestamp: ts(at) }, body }]) });

    // VSTP schedule (times as London HHMMSS)
    const hms = (ms: number) => hhmm(ms).replace(':', '') + '00';
    const wd = londonParts(inst.departAt).weekday;
    const locs = calls.map((c, i) => {
      const pass = c.pass;
      const pub = c.isPublic;
      return {
        scheduled_arrival_time: i === 0 || pass ? '' : hms(c.schedArr),
        scheduled_departure_time: i === last || pass ? '' : hms(c.schedDep),
        scheduled_pass_time: pass ? hms(c.schedDep) : '',
        public_arrival_time: i === 0 || pass || !pub ? '' : hms(c.schedArr),
        public_departure_time: i === last || pass || !pub ? '' : hms(c.schedDep),
        CIF_platform: c.platform ?? '',
        location: { tiploc: { tiploc_id: c.st.tiploc } },
      };
    });
    out.push({
      at: inst.departAt - VSTP_LEAD,
      topic: 'VSTP_ALL',
      body: JSON.stringify({
        VSTPCIFMsgV1: {
          classification: 'industry',
          timestamp: String(inst.departAt - VSTP_LEAD),
          owner: 'Network Rail',
          schedule: {
            transaction_type: 'Create',
            schedule_start_date: inst.runDate,
            schedule_end_date: inst.runDate,
            schedule_days_runs: '0000000'.slice(0, wd) + '1' + '0000000'.slice(wd + 1),
            train_status: '1',
            CIF_train_uid: inst.uid,
            CIF_stp_indicator: 'N',
            schedule_segment: [{
              signalling_id: inst.headcode, atoc_code: p.atoc, CIF_train_category: p.atoc === 'SW' || p.atoc === 'SR' ? 'OO' : 'XX',
              CIF_power_type: p.stock.powerType, CIF_timing_load: p.stock.timingLoad ?? '', schedule_location: locs,
            }],
          },
        },
      }),
    });

    // TRUST activation
    trust(inst.departAt - ACTIVATION_LEAD, '0001', {
      schedule_source: 'V',
      train_id: trainId,
      train_uid: inst.uid,
      schedule_start_date: inst.runDate,
      schedule_end_date: inst.runDate,
      schedule_type: 'N',
      sched_origin_stanox: stanox(0),
      origin_dep_timestamp: ts(calls[0]!.schedDep),
      toc_id: '00',
      train_service_code: '00000000',
    });

    const cancelIdx = inst.cancel?.atIndex;
    const stopIdx = Math.min(inst.staleAfterIndex ?? last, cancelIdx ?? last);
    calls.forEach((c, i) => {
      if (i > stopIdx) return;
      const base = { train_id: trainId, loc_stanox: stanox(i), platform: c.platform ?? '', toc_id: '00', offroute_ind: 'false', correction_ind: 'false', next_report_stanox: i < last ? stanox(i + 1) : '' };
      const variation = (actual: number, planned: number) => {
        const d = Math.round((actual - planned) / MIN);
        return { timetable_variation: String(Math.abs(d)), variation_status: d > 0 ? 'LATE' : d < 0 ? 'EARLY' : 'ON TIME' };
      };
      if (i > 0 && !c.pass)
        trust(c.truthArr + c.lag, '0003', {
          ...base,
          event_type: 'ARRIVAL',
          actual_timestamp: ts(c.truthArr),
          planned_timestamp: ts(c.schedArr),
          train_terminated: i === last ? 'true' : 'false',
          ...variation(c.truthArr, c.schedArr),
        });
      const departs = i < last && !(cancelIdx !== undefined && i >= cancelIdx);
      if (departs)
        trust(c.truthDep + c.lag, '0003', {
          ...base,
          event_type: 'DEPARTURE',
          actual_timestamp: ts(c.truthDep),
          planned_timestamp: ts(c.schedDep),
          train_terminated: 'false',
          ...variation(c.truthDep, c.schedDep),
        });
    });
    if (inst.cancel) {
      const k = inst.cancel.atIndex;
      trust(inst.cancel.reportedAt, '0002', { train_id: trainId, loc_stanox: stanox(k), canx_timestamp: ts(inst.cancel.reportedAt), canx_reason_code: 'YI', canx_type: k === 0 ? 'ON CALL' : 'EN ROUTE', toc_id: '00' });
    }

    // TD berth steps (pilot area only, not for the reporting-gap service)
    const tmpl = this.templates.get(p.id);
    if (tmpl && inst.staleAfterIndex === undefined) {
      const end = cancelIdx ?? last;
      const td = (at: number, msg: Record<string, string>) =>
        out.push({ at, topic: 'TD_ALL_SIG_AREA', body: JSON.stringify([{ [`${msg.msg_type}_MSG`]: { time: String(Math.round(at)), area_id: MOCK_TD_AREA, ...msg } }]) });
      for (const s of tmpl) {
        const c = calls[s.callIndex]!;
        if (s.callIndex > end || (s.callIndex === end && s.kind !== 'arr' && s.kind !== 'clear')) continue;
        if (s.kind === 'interpose') td(c.truthDep - 5 * MIN, { msg_type: 'CC', to: s.to!, descr: inst.headcode });
        else if (s.kind === 'arr') td(c.truthArr, { msg_type: 'CA', from: s.from!, to: s.to!, descr: inst.headcode });
        else if (s.kind === 'dep') td(c.truthDep, { msg_type: 'CA', from: s.from!, to: s.to!, descr: inst.headcode });
        else if (s.kind === 'seg') {
          const nx = calls[s.callIndex + 1]!;
          td(c.truthDep + (s.k! / s.n!) * (nx.truthArr - c.truthDep), { msg_type: 'CA', from: s.from!, to: s.to!, descr: inst.headcode });
        } else if (s.kind === 'clear' && s.callIndex === last && !inst.cancel) td(c.truthArr + 3 * MIN, { msg_type: 'CB', from: s.from!, descr: inst.headcode });
      }
    }
    out.sort((a, b) => a.at - b.at);
    this.cache.set(inst.serviceId, out);
    return out;
  }

  /**
   * Messages with t0 < at <= t1, in time order. With `backfill`, schedules
   * (VSTP) and activations sent before t0 are included for services seen in
   * the window, as if the replay had started earlier.
   */
  messagesBetween(t0: number, t1: number, backfill = false): RawMessage[] {
    const out: RawMessage[] = [];
    for (const inst of instancesDepartingBetween(t0 - 6 * 60 * MIN, t1 + VSTP_LEAD + MIN)) {
      const msgs = this.messagesFor(inst);
      const inWindow = msgs.filter((m) => m.at > t0 && m.at <= t1);
      if (backfill && inWindow.length)
        for (const m of msgs) if (m.at <= t0 && (m.topic === 'VSTP_ALL' || m.body.includes('"msg_type":"0001"'))) out.push({ ...m, at: t0 });
      out.push(...inWindow);
    }
    // forget instances that are long finished
    if (this.cache.size > 2000) this.cache.clear();
    return out.sort((a, b) => a.at - b.at);
  }
}
