/**
 * Demo helper: /s/demo creates a share link for a train that is running right
 * now (a live SWR train if possible) and redirects to /s#<token>.
 * /s/demo?demoExpiry=60s keeps the accelerated expiry. Mock mode only.
 */
import { getSource } from '@/lib/source';
import { createShare } from '@/lib/share-logic';
import { parseDemoExpiry } from '@gbtt/shared';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const src = await getSource();
  const url = new URL(req.url);
  if (src.mode !== 'mock') return new Response('Demo share links are only available in demo mode.', { status: 404 });
  const now = Date.now();
  const trains = (await src.snapshot(now)).trains.filter((t) => t.status === 'running' && t.state === 'normal');
  const pick = trains.find((t) => t.label === 'live') ?? trains[0];
  if (!pick) return new Response('No running demo train right now.', { status: 503 });
  const expiry = url.searchParams.get('demoExpiry');
  const r = await createShare(src, pick.serviceId, now, parseDemoExpiry(expiry) ? expiry : undefined);
  if (!r.ok) return new Response(r.error, { status: r.status });
  const target = new URL('/s', url);
  if (expiry && parseDemoExpiry(expiry)) target.searchParams.set('demoExpiry', expiry);
  target.hash = r.body.token;
  return new Response(null, { status: 302, headers: { location: target.pathname + target.search + target.hash, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}
