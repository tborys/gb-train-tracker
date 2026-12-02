/**
 * M2-AC14: a position written on the server reaches the open map and card
 * within 10 s, over Realtime, published by the worker's own publisher.
 * Private channels: anyone with the publishable key can receive on `tile:`
 * and `svc:` channels but not send, so fake positions never reach the map.
 * Reduced motion (M2-AC19): under prefers-reduced-motion the marker jumps
 * to the new report instead of sliding there.
 */
import { expect, test, type Page } from '@playwright/test';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import { svcChannel, tileChannel, type PosPayload } from '@gbtt/shared';
import type { PositionRow } from '../apps/worker/src/engine/positions.ts';
import { jumpTo, markerPixels, openMap } from './support/app.ts';
import { startPublisher, type TestPublisher } from './support/publisher.ts';
import { POSITIONS, SERVICES, TILE, seed, writePosition } from './support/seed.ts';
import { stack } from './support/stack.ts';
import { record } from './support/timings.ts';

const LATE = SERVICES.LATE;
/** about 3.5 km on, a fresh train describer report */
const MOVED = { lat: POSITIONS.LATE.lat + 0.01, lon: POSITIONS.LATE.lon + 0.045, bearing: 70, method: 'td_berth' as const, text: 'at Clapham Junction', delay: 12 };

function seededRows(now: number): PositionRow[] {
  return (['LIVE', 'LATE'] as const).map((k) => {
    const p = POSITIONS[k];
    return { serviceId: SERVICES[k].id, lat: p.lat, lon: p.lon, bearing: p.bearing, method: p.method, observedAt: now - p.ageMs, positionText: p.text, delayMin: p.delay };
  });
}

let pub: TestPublisher;
let seededAt: number;
test.beforeEach(async () => {
  seededAt = Date.now();
  await seed(stack().dbUrl, seededAt);
  pub = await startPublisher(stack(), seededRows(seededAt), new Map([[LATE.id, { status: 'running', delayMin: 12 }], [SERVICES.LIVE.id, { status: 'running', delayMin: 0 }]]));
});
test.afterEach(() => pub?.stop());

/** Map zoomed to the seeded tile, LATE's card open, both channels watched by the worker. */
async function watchLate(page: Page): Promise<void> {
  await openMap(page);
  await jumpTo(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon, 11);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill(LATE.headcode);
  await page.locator('.search .results li button').first().click();
  await expect(page.getByRole('article', { name: `Train ${LATE.headcode}` }).locator('.badge.est')).toBeVisible();
  await pub.watching([tileChannel(TILE), svcChannel(LATE.id)]);
  // the worker sends a newly watched channel its full state at once; let that land
  await expect.poll(() => pub.pub.stats()['realtime.msgs_sent']).toBeGreaterThanOrEqual(2);
}

/** Write the moved position as the worker does: the Postgres row, then a Realtime batch. */
async function move(): Promise<number> {
  const t0 = Date.now();
  const sql = postgres(stack().dbUrl, { max: 1 });
  try {
    await writePosition(sql, LATE.id, { ...MOVED, observedAt: t0 }, t0);
  } finally {
    await sql.end();
  }
  pub.rows = [pub.rows[0]!, { serviceId: LATE.id, lat: MOVED.lat, lon: MOVED.lon, bearing: MOVED.bearing, method: MOVED.method, observedAt: t0, positionText: MOVED.text, delayMin: MOVED.delay }];
  await pub.pub.onPositions();
  return t0;
}

test('M2-AC14 a written position reaches the open map and card within 10 s, over Realtime', async ({ page }) => {
  await watchLate(page);
  const polls: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/(service|snapshot)/.test(r.url())) polls.push(r.url());
  });

  const t0 = await move();
  const card = page.getByRole('article', { name: `Train ${LATE.headcode}` });
  await card.locator('.badge.live').waitFor({ timeout: 10_000 });
  const cardMs = Date.now() - t0;
  // the marker slides there over 2.5 s (lib/motion.ts), then holds
  await expect.poll(() => markerPixels(page, MOVED.lat, MOVED.lon), { timeout: 10_000, intervals: [50] }).toBeGreaterThan(20);
  const markerMs = Date.now() - t0;

  // it came over Realtime: no snapshot or card fetch between the write and the update
  expect(polls, 'HTTP polls during the update').toEqual([]);
  const latency = await page.evaluate(() => (window as unknown as { gbttLive: { latency(): Record<string, number> } }).gbttLive.latency());
  record('AC14', { cardMs, markerMs, clientP50: latency.p50 ?? -1, clientP95: latency.p95 ?? -1, clientSamples: latency.n ?? -1 });
  expect(cardMs).toBeLessThan(10_000);
  expect(markerMs).toBeLessThan(10_000);
});

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });

  test('M2-AC19 under prefers-reduced-motion the marker jumps to the new report', async ({ page }) => {
    await watchLate(page);
    await move();
    await expect(page.getByRole('article', { name: `Train ${LATE.headcode}` }).locator('.badge.live')).toBeVisible();
    // one or two frames later it is at the new report and gone from the old one; a slide takes 2.5 s
    await page.waitForTimeout(150);
    expect(await markerPixels(page, MOVED.lat, MOVED.lon)).toBeGreaterThan(20);
    expect(await markerPixels(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon)).toBe(0);
  });
});

test('without reduced motion the same update slides the marker', async ({ page }) => {
  await watchLate(page);
  await move();
  await expect(page.getByRole('article', { name: `Train ${LATE.headcode}` }).locator('.badge.live')).toBeVisible();
  await page.waitForTimeout(150);
  expect(await markerPixels(page, MOVED.lat, MOVED.lon), 'not there yet').toBe(0);
  await expect.poll(() => markerPixels(page, MOVED.lat, MOVED.lon), { timeout: 5_000 }).toBeGreaterThan(20);
});

test('anon cannot broadcast to tile or svc channels, and the map still gets the worker\'s moves', async ({ page }) => {
  await watchLate(page);
  const s = stack();
  const opts = { auth: { persistSession: false, autoRefreshToken: false } };
  const clients = [createClient(s.apiUrl, s.anonKey, opts), createClient(s.apiUrl, s.anonKey, opts)];
  const [listener, attacker] = clients as [ReturnType<typeof createClient>, ReturnType<typeof createClient>];
  const joined = (ch: ReturnType<typeof listener.channel>) =>
    new Promise<string>((resolve) => ch.subscribe((status, err) => resolve(err ? `${status}: ${err.message}` : status)));
  const samples = () => page.evaluate(() => (window as unknown as { gbttLive: { latency(): { n?: number } } }).gbttLive.latency().n ?? 0);
  try {
    // a second viewer, listening with the publishable key like any browser
    const heard: PosPayload[] = [];
    const tileCh = listener.channel(tileChannel(TILE), { config: { private: true } });
    tileCh.on('broadcast', { event: 'pos' }, (m) => heard.push(m.payload as PosPayload));
    expect(await joined(tileCh)).toBe('SUBSCRIBED');
    const before = await samples();

    // fake positions: far away, cancelled, 99 minutes late
    const fake: PosPayload = {
      t: Date.now(),
      trains: [{ id: LATE.id, lat: 55.95, lon: -3.19, brg: 0, m: 'td_berth', obs: Date.now(), d: 99 }],
      gone: [SERVICES.LIVE.id],
      status: 'cancelled',
      delay: 99,
    };
    for (const name of [tileChannel(TILE), svcChannel(LATE.id)]) {
      // over REST (a channel that is not joined) and over the socket
      await attacker.channel(name, { config: { private: true } }).send({ type: 'broadcast', event: 'pos', payload: fake });
      const ch = attacker.channel(`${name}`, { config: { private: true } });
      expect(await joined(ch)).toBe('SUBSCRIBED');
      await ch.send({ type: 'broadcast', event: 'pos', payload: fake });
    }
    await page.waitForTimeout(2000);
    expect(heard, 'the other viewer heard the fake').toEqual([]);
    expect(await samples(), 'the map received the fake').toBe(before);
    await expect(page.getByRole('article', { name: `Train ${LATE.headcode}` })).not.toContainText('Cancelled');

    // the worker's real move still arrives, at the map and at the other viewer
    await move();
    await page.getByRole('article', { name: `Train ${LATE.headcode}` }).locator('.badge.live').waitFor({ timeout: 10_000 });
    await expect.poll(() => heard.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    expect(heard[0]!.trains.map((t) => t.id)).toContain(LATE.id);
    expect(await samples()).toBeGreaterThan(before);
  } finally {
    for (const c of clients) {
      await c.removeAllChannels();
      c.realtime.disconnect();
    }
  }
});
