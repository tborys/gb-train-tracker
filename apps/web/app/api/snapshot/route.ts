import { getSource } from '@/lib/source';
import { CACHE, json } from '@/lib/http';
import { isTileKey, MAX_SNAPSHOT_TILES } from '@gbtt/shared';

export const dynamic = 'force-dynamic';

/** `?tile=z8/127/85,z8/127/86` limits the trains to those tiles; no tile is the national view. */
export async function GET(req: Request) {
  const param = new URL(req.url).searchParams.get('tile');
  const tiles = param ? [...new Set(param.split(','))].sort() : undefined;
  if (tiles && (tiles.length > MAX_SNAPSHOT_TILES || !tiles.every(isTileKey))) return json({ error: 'bad tile list' }, { status: 400 });
  const src = await getSource();
  // CDN cache (design §6.1): every viewer of a tile shares one database read per 10 s.
  return json(await src.snapshot(Date.now(), tiles), { cache: CACHE.snapshot });
}
