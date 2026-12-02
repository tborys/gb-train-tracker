import { CACHE, json } from '@/lib/http';
import { shareConfig } from '@/lib/share-config';

export const dynamic = 'force-dynamic';

export function GET() {
  return json(shareConfig(), { cache: CACHE.config });
}
