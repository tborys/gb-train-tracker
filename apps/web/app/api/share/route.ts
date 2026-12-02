import { getSource } from '@/lib/source';
import { json, readJson } from '@/lib/http';
import { createShare } from '@/lib/share-logic';

export const dynamic = 'force-dynamic';

/** Demo mode only; in Supabase mode the browser calls create_share itself. */
export async function POST(req: Request) {
  const body = await readJson(req);
  const r = await createShare(await getSource(), body.serviceId, Date.now(), body.demoExpiry, body.alightTiploc);
  return r.ok ? json(r.body) : json({ error: r.error }, { status: r.status });
}
