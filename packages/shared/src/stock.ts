/**
 * Planned rolling stock from the timetable (SCHEDULE / VSTP `schedule_segment`).
 * It is what the train was planned to be, not the unit that actually runs.
 */

/**
 * CIF power types whose timing load is a unit class. For locomotive hauled
 * trains (D, E, ED) the timing load is the trailing weight in tonnes, so
 * "600" there is not a class 600.
 */
export const MULTIPLE_UNIT_POWER_TYPES: readonly string[] = ['EMU', 'DMU', 'DEM', 'EML'];

/**
 * The planned class number ("800", "378"), or null when the timing load is a
 * letter code, a weight or missing. Kept in step with
 * `public.gbtt_planned_class` in supabase/migrations/20261118120000_planned_stock.sql
 * (tests/db/planned-class-parity.test.ts).
 */
export function plannedClass(powerType: string | null | undefined, timingLoad: string | null | undefined): string | null {
  if (!powerType || !timingLoad || !MULTIPLE_UNIT_POWER_TYPES.includes(powerType)) return null;
  return /^[1-9][0-9]{1,2}$/.test(timingLoad) ? timingLoad : null;
}
