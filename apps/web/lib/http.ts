/**
 * CDN cache policies for the API routes (docs/security.md, "Free tier limits").
 * `s-maxage` is for Vercel's CDN only, so every viewer of the same URL in a
 * region shares one function call and one database read per window; browsers
 * do not keep these responses. Keep each window no longer than the poll it
 * serves, so nobody sees older data than they would without the cache.
 */
export const CACHE = {
  /** map trains, polled every 10 s (tiles) or 20 s (national) */
  snapshot: 'public, s-maxage=10, stale-while-revalidate=20',
  /** a train card, polled every 10 s while it is open */
  card: 'public, s-maxage=5, stale-while-revalidate=10',
  /** a station's departures */
  departures: 'public, s-maxage=15, stale-while-revalidate=30',
  /** search results by text */
  search: 'public, s-maxage=30, stale-while-revalidate=60',
  /** demo highlights */
  highlights: 'public, s-maxage=30, stale-while-revalidate=60',
  /** station list: changes with reference data only */
  stations: 'public, max-age=300, s-maxage=3600',
  /** browser config (mode, public Supabase URL and key, Realtime on or off) */
  config: 'public, max-age=300',
} as const;

export function json(data: unknown, init: { status?: number; cache?: string } = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': init.cache ?? 'no-store',
    },
  });
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await req.json()) as unknown;
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
