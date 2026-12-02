import { getSource } from '@/lib/source';
import { json, readJson } from '@/lib/http';
import { resolveShare } from '@/lib/share-logic';

export const dynamic = 'force-dynamic';

// Demo mode only. POST so the token travels in the body, never in a URL (design §7.1).
export async function POST(req: Request) {
  const body = await readJson(req);
  return json(await resolveShare(await getSource(), body.token, Date.now(), body.demoExpiry));
}
