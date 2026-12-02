/** In-memory live state of today's passenger services. */
import type { EngineCall, LatLon, ServiceStatus, TdFix } from '@gbtt/shared';

export interface LiveCall extends EngineCall {
  seq: number;
  stanox?: string;
  isPass: boolean;
  /** coordinates were interpolated (TIPLOC had none) */
  estimatedCoords?: boolean;
}

export interface LiveService {
  serviceId: string;
  uid: string;
  runDate: string;
  headcode: string;
  trainId: string;
  atoc?: string;
  operator: string;
  category?: string;
  calls: LiveCall[];
  status: ServiceStatus;
  delayMin: number | null;
  lastReportAt?: number;
  /** last call index matched by a TRUST report */
  reportedIndex: number;
  td?: TdFix & { area: string; berth: string };
  stanoxSet: Set<string>;
  cancelledAtIndex?: number;
  endedAt?: number;
  /** cached OSM track paths between consecutive calls (from tiploc_path), if built */
  paths?: Array<LatLon[] | undefined>;
}

/** A service that never reported is kept this long after its last scheduled time (plus keepMs). */
export const NEVER_REPORTED_GRACE_MS = 2 * 60 * 60_000;

/** Last scheduled time of a service (arrival at the last call, or the latest departure). */
export function lastScheduled(s: LiveService): number | undefined {
  for (let i = s.calls.length - 1; i >= 0; i--) {
    const c = s.calls[i]!;
    const t = c.schedArr ?? c.schedDep;
    if (t !== undefined) return t;
  }
  return undefined;
}

export class LiveState {
  readonly byId = new Map<string, LiveService>();
  readonly byTrainId = new Map<string, string>();

  add(s: LiveService): void {
    this.byId.set(s.serviceId, s);
    this.byTrainId.set(s.trainId, s.serviceId);
  }

  byTrain(trainId: string): LiveService | undefined {
    const id = this.byTrainId.get(trainId);
    return id ? this.byId.get(id) : undefined;
  }

  withHeadcode(headcode: string): LiveService[] {
    const out: LiveService[] = [];
    for (const s of this.byId.values()) if (s.headcode === headcode && (s.status === 'activated' || s.status === 'running')) out.push(s);
    return out;
  }

  /** Drop one service and its TRUST id mapping. */
  drop(serviceId: string): boolean {
    const s = this.byId.get(serviceId);
    if (!s) return false;
    this.byId.delete(serviceId);
    if (this.byTrainId.get(s.trainId) === serviceId) this.byTrainId.delete(s.trainId);
    return true;
  }

  /**
   * Drop services that ended (or went silent) long ago. A service that never
   * reported counts from its last scheduled time plus NEVER_REPORTED_GRACE_MS.
   */
  purge(now: number, keepMs = 60 * 60_000): number {
    let n = 0;
    for (const [id, s] of this.byId) {
      const sched = lastScheduled(s);
      const last = s.endedAt ?? s.lastReportAt ?? (sched === undefined ? undefined : sched + NEVER_REPORTED_GRACE_MS);
      if (last !== undefined && now - last > keepMs && this.drop(id)) n++;
    }
    return n;
  }
}
