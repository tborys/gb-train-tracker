/**
 * The publishable key reaches rail data only through the read RPCs
 * (supabase/migrations/20261121100000_close_anon_table_reads.sql): through
 * the real PostgREST of the local stack, every table and view answers 401,
 * and the RPCs the web app calls still answer.
 */
import { expect, test } from '@playwright/test';
import { SERVICES, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeAll(() => seed(stack().dbUrl));

const headers = () => {
  const { anonKey } = stack();
  return { apikey: anonKey, authorization: `Bearer ${anonKey}`, 'content-type': 'application/json' };
};

for (const rel of ['location', 'service', 'service_call', 'train_position', 'darwin_reason', 'worker_heartbeat', 'station', 'freshness']) {
  test(`anon cannot page /rest/v1/${rel}`, async () => {
    const r = await fetch(`${stack().apiUrl}/rest/v1/${rel}?select=*&limit=1000`, { headers: headers() });
    expect(r.status, await r.text()).toBe(401);
  });
}

test('the read RPCs still answer with the publishable key', async () => {
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const r = await fetch(`${stack().apiUrl}/rest/v1/rpc/${fn}`, { method: 'POST', headers: headers(), body: JSON.stringify(args) });
    expect(r.status, `${fn}: ${r.status}`).toBe(200);
    return r.json();
  };
  expect(((await rpc('snapshot', {})) as { trains: unknown[] }).trains.length).toBeGreaterThan(0);
  expect(((await rpc('stations', {})) as unknown[]).length).toBeGreaterThan(0);
  expect(((await rpc('service_card', { service_id: SERVICES.LIVE.id })) as { service: { headcode: string } }).service.headcode).toBe(SERVICES.LIVE.headcode);
  expect(((await rpc('search_trains', { q: SERVICES.LIVE.headcode })) as unknown[]).length).toBeGreaterThan(0);
  expect(((await rpc('search_stations', { q: 'York' })) as unknown[]).length).toBeGreaterThan(0);
});
