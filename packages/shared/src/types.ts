/** Types shared by the worker, the snapshot API and the browser. */

export type PositionMethod = 'td_berth' | 'trust_interp' | 'darwin_interp' | 'trust_at';
export type FreshnessLabel = 'live' | 'estimated';
export type DisplayState = 'normal' | 'faded' | 'removed';
export type ServiceStatus = 'scheduled' | 'activated' | 'running' | 'terminated' | 'cancelled';
export type DataMode = 'mock' | 'sqlite' | 'supabase';

export interface Place {
  tiploc: string;
  name: string;
  crs?: string;
}

/** The stretch of track a train is on, so the map can draw its motion along the line. */
export interface TrackSegment {
  /** TIPLOC of the last timing point the train reached */
  from: string;
  /** TIPLOC of the next timing point; equal to `from` while the train is placed at `from` */
  to: string;
  /** run time from `from` to `to` in ms (scheduled, or scaled to Darwin's forecast), set while an estimated train is between them */
  runMs?: number;
}

/** One train on the map, as returned by /api/snapshot. */
export interface TrainView {
  serviceId: string;
  headcode: string;
  operator: string;
  origin: Place;
  destination: Place;
  lat: number;
  lon: number;
  bearing: number;
  method: PositionMethod;
  label: FreshnessLabel;
  /** ms epoch of the last REAL report (TD step or TRUST event) */
  observedAt: number;
  positionText: string;
  delayMin: number | null;
  status: ServiceStatus;
  state: Exclude<DisplayState, 'removed'>;
  /** absent from sources that do not carry it yet; the map then moves the train in a straight line */
  segment?: TrackSegment;
  /** planned CIF power type from the timetable (EMU, DMU, D, E, HST, ...), not the unit actually running */
  powerType?: string;
  /** planned class number from the timetable ("800", "378"), when the timing load names one */
  plannedClass?: string;
}

export interface Snapshot {
  mode: DataMode;
  /** true when the data is simulated (mock mode or a mock worker run) */
  demo: boolean;
  generatedAt: number;
  heartbeatAt: number | null;
  paused: boolean;
  trains: TrainView[];
  stats?: Record<string, number>;
}

export interface CallView {
  tiploc: string;
  name: string;
  crs?: string;
  platform?: string;
  isPublic: boolean;
  schedArr?: number;
  schedDep?: number;
  expArr?: number;
  expDep?: number;
  actArr?: number;
  actDep?: number;
  cancelled: boolean;
  /** Darwin says "Delayed": late, with no estimate yet */
  delayed?: boolean;
  /** the booked platform, set only when Darwin moved the train to another one (`platform`) */
  bookedPlatform?: string;
  /** the train has departed from / passed this call */
  passed: boolean;
}

export interface ServiceCard {
  serviceId: string;
  headcode: string;
  operator: string;
  /** CIF train category from the schedule (OO, XX, ...), when known */
  category?: string;
  /** planned CIF power type from the timetable (EMU, DMU, D, E, HST, ...), not the unit actually running */
  powerType?: string;
  /** planned class number from the timetable ("800", "378"), when the timing load names one */
  plannedClass?: string;
  origin: Place;
  destination: Place;
  status: ServiceStatus;
  delayMin: number | null;
  /** where a cancellation applies from, if any */
  cancelledAt?: Place;
  calls: CallView[];
  position: TrainView | null;
  /** scheduled arrival at destination (ms) */
  destSchedArr: number;
  /** actual/terminated time, if ended */
  endedAt?: number;
  endedReason?: 'arrived' | 'terminated' | 'cancelled';
  /** Darwin (National Rail) knows this train: expected times and platforms are Darwin's */
  darwin?: boolean;
  /** Darwin reason texts, only when the reference data has the code */
  cancelReason?: string;
  lateReason?: string;
  demo: boolean;
}

export interface StationInfo {
  tiploc: string;
  name: string;
  crs?: string;
  lat: number;
  lon: number;
}
