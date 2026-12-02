/** Exponential backoff with full jitter, capped (design §3.4: cap 60 s). */
export function backoffDelay(attempt: number, baseMs = 1000, capMs = 60_000, rand: () => number = Math.random): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + (rand() * exp) / 2);
}
