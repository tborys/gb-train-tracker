import { getSource } from '@/lib/source';
import { CACHE, json } from '@/lib/http';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const src = await getSource();
  const card = await src.card(decodeURIComponent(id), Date.now());
  return card ? json(card, { cache: CACHE.card }) : json({ error: 'not found' }, { status: 404 });
}
