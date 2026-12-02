/**
 * TRUST processor: activations -> service_id (via the schedule store, STP
 * precedence, run date from the origin departure), passenger filter,
 * materialise service + service_call in SQLite, then apply movements,
 * cancellations, reinstatements and changes of origin/identity/location.
 */
import type { DatabaseSync } from 'node:sqlite';
import { londonParts, MIN } from '@gbtt/shared';
import type { TrustEvent } from '../parse/trust.ts';
import { headcodeFromTrainId } from '../parse/trust.ts';
import { callTimes, passengerFilter, runDateFromOriginDep, weekday } from '../schedule/rules.ts';
import type { ScheduleStore } from '../schedule/store.ts';
import type { ScheduleRecord } from '../schedule/types.ts';
import type { LocationIndex } from './locations.ts';
import type { Metrics } from './metrics.ts';
import { operatorName } from './operators.ts';
import type { LiveCall, LiveService, LiveState } from './state.ts';

export interface TrustListener {
  /** called after a movement is applied (used by the TD false-match check) */
  onMovement?(s: LiveService, stanox: string, at: number): void;
}

export class TrustProcessor {
  private readonly db: DatabaseSync;
  private readonly store: ScheduleStore;
  private readonly locs: LocationIndex;
  private readonly state: LiveState;
  private readonly metrics: Metrics;
  listener: TrustListener = {};

  constructor(db: DatabaseSync, store: ScheduleStore, locs: LocationIndex, state: LiveState, metrics: Metrics) {
    this.db = db;
    this.store = store;
    this.locs = locs;
    this.state = state;
    this.metrics = metrics;
  }

  handle(ev: TrustEvent, now: number): void {
    switch (ev.type) {
      case 'activation':
        return this.activate(ev, now);
      case 'movement':
        return this.movement(ev, now);
      case 'cancellation':
        return this.cancel(ev, now);
      case 'reinstatement':
        return this.reinstate(ev, now);
      case 'change_of_origin':
        return this.changeOrigin(ev, now);
      case 'change_of_identity': {
        const s = this.state.byTrain(ev.trainId);
        if (!s) return;
        this.state.byTrainId.delete(ev.trainId);
        s.trainId = ev.revisedTrainId;
        s.headcode = headcodeFromTrainId(ev.revisedTrainId);
        this.state.byTrainId.set(s.trainId, s.serviceId);
        this.db.prepare('UPDATE service SET trust_train_id = ?, headcode = ?, updated_at = ? WHERE service_id = ?').run(s.trainId, s.headcode, now, s.serviceId);
        this.metrics.inc('trust.change_of_identity');
        return;
      }
      case 'change_of_location':
        this.metrics.inc('trust.change_of_location');
        return;
    }
  }

  private activate(ev: Extract<TrustEvent, { type: 'activation' }>, now: number): void {
    this.metrics.inc('trust.activations');
    const runDate = runDateFromOriginDep(ev.originDep);
    const resolved = this.store.resolve(ev.trainUid, runDate);
    if (!resolved) {
      this.metrics.inc('trust.activation_unresolved');
      return;
    }
    if (resolved.cancelled) {
      this.metrics.inc('trust.activation_stp_cancelled');
      return;
    }
    const rec = resolved.rec;
    const f = passengerFilter(rec);
    if (!f.ok) {
      this.metrics.inc(`filtered.${f.reason}`);
      return;
    }
    const serviceId = `${rec.uid}:${runDate}`;
    const known = this.state.byId.get(serviceId);
    if (known) {
      // TRUST re-sent the activation: keep the running state, move the id at most.
      this.metrics.inc('trust.activation_resolved');
      this.metrics.inc('trust.activation_repeated');
      if (known.trainId !== ev.trainId) this.retrain(known, ev.trainId, now);
      return;
    }
    const calls = this.buildCalls(rec, runDate);
    if (!calls) {
      this.metrics.inc('trust.activation_no_coordinates');
      return;
    }
    const headcode = headcodeFromTrainId(ev.trainId) || rec.headcode || '????';
    const s: LiveService = {
      serviceId,
      uid: rec.uid,
      runDate,
      headcode,
      trainId: ev.trainId,
      atoc: rec.atoc,
      operator: operatorName(rec.atoc),
      category: rec.category,
      calls,
      status: 'activated',
      delayMin: null,
      reportedIndex: -1,
      stanoxSet: new Set(calls.map((c) => c.stanox).filter((x): x is string => Boolean(x))),
    };
    this.metrics.inc('trust.activation_resolved');
    // a 'scheduled' row from the departure window is replaced by the activated one
    this.db.prepare('DELETE FROM service WHERE service_id = ?').run(serviceId);
    // TRUST ids are reused across days: release the id from any older service
    this.db.prepare('UPDATE service SET trust_train_id = NULL WHERE trust_train_id = ?').run(ev.trainId);
    for (const [tid, sid] of this.state.byTrainId) if (tid === ev.trainId && sid !== serviceId) this.state.byTrainId.delete(tid);
    this.insertService(rec, runDate, calls, { headcode, trainId: ev.trainId, operator: s.operator, status: 'activated' }, now);
    this.state.add(s);
  }

  private insertService(
    rec: ScheduleRecord,
    runDate: string,
    calls: LiveCall[],
    v: { headcode: string; trainId: string | null; operator: string; status: 'activated' | 'scheduled' },
    now: number,
  ): void {
    const serviceId = `${rec.uid}:${runDate}`;
    const first = calls[0]!, last = calls[calls.length - 1]!;
    this.db
      .prepare(
        `INSERT INTO service (service_id, train_uid, run_date, headcode, trust_train_id, atoc_code, operator_name, train_category,
          origin_tiploc, destination_tiploc, origin_dep, dest_arr, status, updated_at, power_type, timing_load) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        serviceId, rec.uid, runDate, v.headcode, v.trainId, rec.atoc ?? null, v.operator, rec.category ?? null, first.tiploc, last.tiploc, first.schedDep ?? null, last.schedArr ?? null,
        v.status, now, rec.powerType ?? null, rec.timingLoad ?? null,
      );
    const ins = this.db.prepare(
      'INSERT INTO service_call (service_id, seq, tiploc, platform, is_public, arr_sched, dep_sched) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const c of calls) ins.run(serviceId, c.seq, c.tiploc, c.platform ?? null, c.isPublic ? 1 : 0, c.schedArr ?? null, c.schedDep ?? null);
  }

  /**
   * Schedules (uid + run date) whose origin departure is in [from, to), from
   * the schedule store. Candidates only: STP precedence and the passenger
   * filter are applied by materialiseScheduled.
   */
  scheduledCandidates(from: number, to: number): Array<{ uid: string; runDate: string }> {
    const q = this.db.prepare(
      `SELECT DISTINCT s.uid FROM schedule s JOIN schedule_location l ON l.schedule_id = s.id AND l.seq = 0
       WHERE s.stp <> 'C' AND s.start_date <= ? AND s.end_date >= ? AND substr(s.days_runs, ? + 1, 1) = '1' AND l.dep >= ? AND l.dep < ?`,
    );
    const out: Array<{ uid: string; runDate: string }> = [];
    // one slice per London day the window touches; times are CIF "HHMM" strings
    for (let t = from; t < to; ) {
      const p = londonParts(t);
      const hhmm = (m: number) => String(Math.floor(m / 60)).padStart(2, '0') + String(Math.floor(m % 60)).padStart(2, '0');
      const startMin = p.hour * 60 + p.minute;
      const dayEnd = t + (1440 - startMin) * MIN - p.second * 1000 - (t % 1000);
      const endMin = Math.min(1440, startMin + Math.ceil((to - t) / MIN));
      for (const r of q.all(p.date, p.date, weekday(p.date), hhmm(startMin), endMin >= 1440 ? '2400' : hhmm(endMin)) as Array<{ uid: string }>) {
        out.push({ uid: r.uid, runDate: p.date });
      }
      t = dayEnd;
    }
    return out;
  }

  /**
   * Materialise a passenger service that TRUST has not activated yet as
   * 'scheduled' (search and departures must find it before activation).
   * Returns false when it already exists, does not run, is filtered out, or
   * its resolved origin departure is outside [from, to).
   */
  materialiseScheduled(uid: string, runDate: string, from: number, to: number, now: number): boolean {
    const serviceId = `${uid}:${runDate}`;
    if (this.db.prepare('SELECT 1 FROM service WHERE service_id = ?').get(serviceId)) return false;
    const resolved = this.store.resolve(uid, runDate);
    if (!resolved || resolved.cancelled || !passengerFilter(resolved.rec).ok) return false;
    const calls = this.buildCalls(resolved.rec, runDate);
    const dep = calls?.[0]?.schedDep;
    if (!calls || dep === undefined || dep < from || dep >= to) return false;
    const rec = resolved.rec;
    this.insertService(rec, runDate, calls, { headcode: rec.headcode || '????', trainId: null, operator: operatorName(rec.atoc), status: 'scheduled' }, now);
    return true;
  }

  /** Point a known service at a new TRUST train id (repeated activation under another id). */
  private retrain(s: LiveService, trainId: string, now: number): void {
    if (this.state.byTrainId.get(s.trainId) === s.serviceId) this.state.byTrainId.delete(s.trainId);
    this.db.prepare('UPDATE service SET trust_train_id = NULL WHERE trust_train_id = ? AND service_id <> ?').run(trainId, s.serviceId);
    s.trainId = trainId;
    this.state.byTrainId.set(trainId, s.serviceId);
    this.db.prepare('UPDATE service SET trust_train_id = ?, updated_at = ? WHERE service_id = ?').run(trainId, now, s.serviceId);
  }

  /** Calls for a schedule on a run date, with coordinates; null when they cannot be placed. */
  private buildCalls(rec: ScheduleRecord, runDate: string): LiveCall[] | null {
    const times = callTimes(rec, runDate);
    const calls: LiveCall[] = times.map((t, seq) => {
      const l = this.locs.byTiploc.get(t.tiploc);
      return {
        seq,
        tiploc: t.tiploc,
        stanox: l?.stanox,
        name: this.locs.name(t.tiploc),
        crs: l?.crs,
        lat: l?.lat ?? NaN,
        lon: l?.lon ?? NaN,
        isPublic: t.isPublic,
        isPass: t.isPass,
        schedArr: seq === 0 ? undefined : t.arr ?? t.dep,
        schedDep: seq === times.length - 1 ? undefined : t.dep ?? t.arr,
        platform: t.platform,
      };
    });
    return fillCoordinates(calls) ? calls : null;
  }

  /**
   * Rebuild the in-memory state after a restart from the services SQLite
   * already holds (activated or running, not ended). Without this, every
   * restart hides all running trains until their next activation, which for
   * most of them never comes. Returns the number of services restored.
   */
  restore(today: string): number {
    const rows = this.db
      .prepare(
        "SELECT service_id, train_uid, run_date, headcode, trust_train_id, atoc_code, train_category, status, delay_min, last_report_at, cancelled_at_tiploc FROM service WHERE status IN ('activated', 'running') AND trust_train_id IS NOT NULL AND run_date >= date(?, '-1 day')",
      )
      .all(today) as Array<Record<string, string | number | null>>;
    const actuals = this.db.prepare('SELECT seq, platform, arr_actual, dep_actual, cancelled FROM service_call WHERE service_id = ? ORDER BY seq');
    let n = 0;
    for (const r of rows) {
      const uid = String(r.train_uid);
      const runDate = String(r.run_date);
      const resolved = this.store.resolve(uid, runDate);
      if (!resolved || resolved.cancelled) continue;
      const calls = this.buildCalls(resolved.rec, runDate);
      const stored = actuals.all(String(r.service_id)) as Array<Record<string, number | string | null>>;
      if (!calls || stored.length !== calls.length) continue;
      let reportedIndex = -1;
      for (const a of stored) {
        const c = calls[Number(a.seq)]!;
        if (a.arr_actual != null) c.actArr = Number(a.arr_actual);
        if (a.dep_actual != null) c.actDep = Number(a.dep_actual);
        if (a.platform != null) c.platform = String(a.platform);
        if (Number(a.cancelled)) c.cancelled = true;
        if (a.arr_actual != null || a.dep_actual != null) reportedIndex = Number(a.seq);
      }
      const trainId = String(r.trust_train_id);
      const cancelledAtIndex = r.cancelled_at_tiploc == null ? undefined : cutShortIndex(calls, String(r.cancelled_at_tiploc));
      this.state.add({
        serviceId: String(r.service_id),
        uid,
        runDate,
        headcode: String(r.headcode ?? headcodeFromTrainId(trainId)),
        trainId,
        atoc: r.atoc_code == null ? undefined : String(r.atoc_code),
        operator: operatorName(r.atoc_code == null ? undefined : String(r.atoc_code)),
        category: r.train_category == null ? undefined : String(r.train_category),
        calls,
        status: String(r.status) as LiveService['status'],
        delayMin: r.delay_min == null ? null : Number(r.delay_min),
        lastReportAt: r.last_report_at == null ? undefined : Number(r.last_report_at),
        reportedIndex,
        stanoxSet: new Set(calls.map((c) => c.stanox).filter((x): x is string => Boolean(x))),
        cancelledAtIndex,
      });
      n++;
    }
    this.metrics.inc('trust.restored', n);
    return n;
  }

  /** The call a report at `stanox` refers to: the first one at or after the last report, nearest in planned time. */
  private callFor(s: LiveService, stanox: string, planned?: number): number {
    let best = -1;
    let bestDiff = Infinity;
    for (let i = Math.max(0, s.reportedIndex); i < s.calls.length; i++) {
      const c = s.calls[i]!;
      if (c.stanox !== stanox) continue;
      const t = c.schedDep ?? c.schedArr ?? 0;
      const diff = planned === undefined ? i : Math.abs(t - planned);
      if (diff < bestDiff) {
        best = i;
        bestDiff = diff;
      }
    }
    return best;
  }

  private movement(ev: Extract<TrustEvent, { type: 'movement' }>, now: number): void {
    const s = this.state.byTrain(ev.trainId);
    if (!s) {
      this.metrics.inc('trust.movement_unmatched');
      return;
    }
    this.metrics.inc('trust.movements');
    const i = this.callFor(s, ev.stanox, ev.planned);
    if (i < 0) {
      this.metrics.inc('trust.movement_off_schedule');
      return;
    }
    const c = s.calls[i]!;
    if (ev.eventType === 'ARRIVAL') c.actArr = ev.actual;
    else {
      c.actDep = ev.actual;
      if (c.isPass && c.actArr === undefined) c.actArr = ev.actual;
    }
    s.reportedIndex = Math.max(s.reportedIndex, i);
    s.lastReportAt = Math.max(s.lastReportAt ?? 0, ev.actual);
    const planned = ev.planned ?? (ev.eventType === 'ARRIVAL' ? c.schedArr : c.schedDep);
    s.delayMin = ev.variationMin ?? (planned !== undefined ? Math.round((ev.actual - planned) / MIN) : s.delayMin);
    if (s.status === 'activated') s.status = 'running';
    const cutShort = s.cancelledAtIndex !== undefined && s.cancelledAtIndex > 0 && i >= s.cancelledAtIndex;
    if (s.status !== 'terminated' && (ev.terminated || cutShort || (ev.eventType === 'ARRIVAL' && i === s.calls.length - 1))) {
      this.terminate(s, c.actArr ?? ev.actual);
    }
    this.db
      .prepare(`UPDATE service_call SET ${ev.eventType === 'ARRIVAL' ? 'arr_actual' : 'dep_actual'} = ?, platform = COALESCE(?, platform) WHERE service_id = ? AND seq = ?`)
      .run(ev.actual, ev.platform ?? null, s.serviceId, c.seq);
    this.db
      .prepare('UPDATE service SET status = ?, delay_min = ?, last_report_at = ?, ended_at = ?, updated_at = ? WHERE service_id = ?')
      .run(s.status, s.delayMin, s.lastReportAt, s.endedAt ?? null, now, s.serviceId);
    this.listener.onMovement?.(s, ev.stanox, ev.actual);
  }

  /**
   * At the origin the whole train is cancelled and ends now. From a later
   * stop X it still runs to X: it keeps its status and stays on the map, and
   * ends as terminated when it gets there (see movement()).
   */
  private cancel(ev: Extract<TrustEvent, { type: 'cancellation' }>, now: number): void {
    const s = this.state.byTrain(ev.trainId);
    if (!s) return;
    const i = Math.max(0, this.callFor(s, ev.stanox));
    s.cancelledAtIndex = i;
    s.calls.forEach((c, k) => (c.cancelled = i === 0 || k > i));
    this.metrics.inc('trust.cancellations');
    this.db.prepare('UPDATE service_call SET cancelled = CASE WHEN ? = 0 OR seq > ? THEN 1 ELSE 0 END WHERE service_id = ?').run(i, i, s.serviceId);
    if (i === 0) {
      s.status = 'cancelled';
      s.endedAt = ev.at;
    } else {
      this.metrics.inc('trust.part_cancellations');
      // already reported at X (TRUST often cancels a train standing there)
      if (s.reportedIndex >= i) this.terminate(s, s.calls[i]!.actArr ?? s.calls[i]!.actDep ?? ev.at);
    }
    this.db
      .prepare('UPDATE service SET status = ?, cancelled_at_tiploc = ?, ended_at = ?, updated_at = ? WHERE service_id = ?')
      .run(s.status, s.calls[i]!.tiploc, s.endedAt ?? null, now, s.serviceId);
  }

  private terminate(s: LiveService, at: number): void {
    s.status = 'terminated';
    s.endedAt = at;
    this.metrics.inc('trust.terminated');
  }

  private reinstate(ev: Extract<TrustEvent, { type: 'reinstatement' }>, now: number): void {
    const s = this.state.byTrain(ev.trainId);
    if (!s) return;
    s.status = s.reportedIndex >= 0 ? 'running' : 'activated';
    s.cancelledAtIndex = undefined;
    s.endedAt = undefined;
    for (const c of s.calls) c.cancelled = false;
    this.metrics.inc('trust.reinstatements');
    this.db.prepare('UPDATE service SET status = ?, cancelled_at_tiploc = NULL, ended_at = NULL, updated_at = ? WHERE service_id = ?').run(s.status, now, s.serviceId);
    this.db.prepare('UPDATE service_call SET cancelled = 0 WHERE service_id = ?').run(s.serviceId);
  }

  private changeOrigin(ev: Extract<TrustEvent, { type: 'change_of_origin' }>, now: number): void {
    const s = this.state.byTrain(ev.trainId);
    if (!s) return;
    const i = this.callFor(s, ev.stanox);
    if (i <= 0) return;
    for (let k = 0; k < i; k++) s.calls[k]!.cancelled = true;
    this.metrics.inc('trust.change_of_origin');
    this.db.prepare('UPDATE service_call SET cancelled = 1 WHERE service_id = ? AND seq < ?').run(s.serviceId, i);
    this.db.prepare('UPDATE service SET updated_at = ? WHERE service_id = ?').run(now, s.serviceId);
  }
}

/** The call a part cancelled train stops at: the one at `tiploc` followed by cancelled calls (a TIPLOC can appear twice). */
function cutShortIndex(calls: LiveCall[], tiploc: string): number | undefined {
  const at = calls.flatMap((c, i) => (c.tiploc === tiploc ? [i] : []));
  return at.find((i) => calls[i + 1]?.cancelled) ?? at[0];
}

/**
 * Calls whose TIPLOC has no coordinates get positions interpolated in time
 * between their neighbours. Returns false if no call has coordinates.
 */
export function fillCoordinates(calls: LiveCall[]): boolean {
  const known = calls.map((c, i) => (Number.isFinite(c.lat) && Number.isFinite(c.lon) ? i : -1)).filter((i) => i >= 0);
  if (known.length === 0) return false;
  const t = (c: LiveCall) => c.schedDep ?? c.schedArr ?? 0;
  calls.forEach((c, i) => {
    if (Number.isFinite(c.lat)) return;
    const prev = [...known].reverse().find((k) => k < i);
    const next = known.find((k) => k > i);
    const a = calls[prev ?? next!]!, b = calls[next ?? prev!]!;
    const span = t(b) - t(a);
    const f = span > 0 ? (t(c) - t(a)) / span : 0.5;
    c.lat = a.lat + (b.lat - a.lat) * f;
    c.lon = a.lon + (b.lon - a.lon) * f;
    c.estimatedCoords = true;
  });
  return true;
}
