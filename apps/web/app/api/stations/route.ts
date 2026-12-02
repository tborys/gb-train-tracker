import { getSource } from '@/lib/source';
import { CACHE, json } from '@/lib/http';

export const dynamic = 'force-dynamic';

export async function GET() {
  const src = await getSource();
  return json(await src.stations(), { cache: CACHE.stations });
}
