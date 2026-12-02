export type Stp = 'P' | 'O' | 'N' | 'C';

export interface ScheduleLocation {
  tiploc: string;
  /** working times "HHMM" or "HHMMH" (half minute) */
  arr?: string;
  dep?: string;
  pass?: string;
  publicArr?: string;
  publicDep?: string;
  platform?: string;
}

export interface ScheduleRecord {
  uid: string;
  stp: Stp;
  startDate: string;
  endDate: string;
  /** 7 chars, Monday first */
  daysRuns: string;
  bankHoliday?: string;
  trainStatus?: string;
  category?: string;
  headcode?: string;
  atoc?: string;
  /** planned stock: CIF_power_type (EMU, DMU, D, E, HST, ...) */
  powerType?: string;
  /** planned stock: CIF_timing_load, a class number for most multiple units */
  timingLoad?: string;
  locations: ScheduleLocation[];
}
