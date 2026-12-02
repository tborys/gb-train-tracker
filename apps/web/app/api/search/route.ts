import { getSource } from '@/lib/source';
import { CACHE, json } from '@/lib/http';
import { runSearch } from '@/lib/search-query';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const src = await getSource();
  const now = Date.now();
  const crs = url.searchParams.get('crs');
  if (crs) return json({ departures: await src.departures(crs.slice(0, 3), now) }, { cache: CACHE.departures });
  return json(await runSearch(src, (url.searchParams.get('q') ?? '').slice(0, 80), now), { cache: CACHE.search });
}
