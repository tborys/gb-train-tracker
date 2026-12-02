/**
 * TRUST timestamps are milliseconds since the epoch but, per the Open Rail
 * Data wiki, encode UK local wall-clock time (so they are an hour ahead of UTC
 * during BST). (verify in M1 against live data; in GMT months there is no
 * difference.) Set TRUST_TIMESTAMPS_ARE_LOCAL=false to treat them as UTC.
 */
import { londonOffsetMin, londonToUtc, MIN } from '@gbtt/shared';

export function trustToUtc(ms: number, local = process.env.TRUST_TIMESTAMPS_ARE_LOCAL !== 'false'): number {
  if (!local) return ms;
  const d = new Date(ms);
  const date = d.toISOString().slice(0, 10);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return londonToUtc(date, minutes) + d.getUTCSeconds() * 1000 + d.getUTCMilliseconds();
}

/** Inverse of trustToUtc (used by the mock feed generator). */
export function utcToTrust(ms: number, local = process.env.TRUST_TIMESTAMPS_ARE_LOCAL !== 'false'): number {
  return local ? ms + londonOffsetMin(ms) * MIN : ms;
}
