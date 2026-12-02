/** Europe/London time helpers without a timezone library. */

export const MIN = 60_000;
export const HOUR = 60 * MIN;

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export interface LondonParts {
  date: string; // YYYY-MM-DD
  hour: number;
  minute: number;
  second: number;
  /** 0 = Monday .. 6 = Sunday (CIF days-run order) */
  weekday: number;
}

export function londonParts(ms: number): LondonParts {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
  const date = `${p.year}-${p.month}-${p.day}`;
  const wd = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return { date, hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second), weekday: (wd + 6) % 7 };
}

/** Offset of Europe/London from UTC at instant ms, in minutes (0 or 60). */
export function londonOffsetMin(ms: number): number {
  const p = londonParts(ms);
  const asUtc = Date.UTC(
    Number(p.date.slice(0, 4)),
    Number(p.date.slice(5, 7)) - 1,
    Number(p.date.slice(8, 10)),
    p.hour,
    p.minute,
    p.second,
  );
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / MIN);
}

/** UTC instant of a London wall-clock time: date YYYY-MM-DD + minutes after midnight (may exceed 1440). */
export function londonToUtc(date: string, minutesOfDay: number): number {
  const base = Date.parse(`${date}T00:00:00Z`) + minutesOfDay * MIN;
  // two iterations converge everywhere except inside the DST gap
  let guess = base - londonOffsetMin(base) * MIN;
  guess = base - londonOffsetMin(guess) * MIN;
  return guess;
}

export function hhmm(ms: number): string {
  const p = londonParts(ms);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
