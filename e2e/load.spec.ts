/**
 * M2-AC15: on Chrome's "Fast 4G" profile the trains in view appear in under
 * 1.5 s, then live updates follow. Measured from navigation start to the
 * first marker pixel on the train canvas.
 *
 * Fast 4G as Chrome DevTools defines it: 165 ms latency, 9 Mbit/s down and
 * 1.5 Mbit/s up, each scaled by 0.9.
 */
import { expect, test, type Page } from '@playwright/test';
import { jumpTo, openMap, prepare } from './support/app.ts';
import { POSITIONS, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';
import { record } from './support/timings.ts';

const FAST_4G = { offline: false, latency: 165, downloadThroughput: (9_000_000 / 8) * 0.9, uploadThroughput: (1_500_000 / 8) * 0.9 };
const BUDGET_MS = 1500;

test.beforeAll(() => seed(stack().dbUrl));

/** Records performance.now() at the first frame the train canvas has any marker pixel. */
async function watchFirstMarker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __firstMarkerMs?: number };
    const tick = () => {
      const c = document.querySelector<HTMLCanvasElement>('canvas.train-layer');
      if (c && c.width && c.height) {
        const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < d.length; i += 4)
          if (d[i]! > 0) {
            w.__firstMarkerMs = performance.now();
            return;
          }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function timings(page: Page) {
  await page.waitForFunction(() => (window as unknown as { __firstMarkerMs?: number }).__firstMarkerMs !== undefined, null, { timeout: 15_000 });
  return page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    const snap = performance.getEntriesByType('resource').find((e) => e.name.includes('/api/snapshot')) as PerformanceResourceTiming | undefined;
    return {
      firstMarkerMs: Math.round((window as unknown as { __firstMarkerMs: number }).__firstMarkerMs),
      htmlMs: Math.round(nav.responseEnd),
      snapshotEndMs: Math.round(snap?.responseEnd ?? -1),
      bytes: Math.round(performance.getEntriesByType('resource').reduce((n, e) => n + ((e as PerformanceResourceTiming).transferSize ?? 0), nav.transferSize) / 1024),
    };
  });
}

test('M2-AC15 on Fast 4G the trains appear in under 1.5 s, then the live socket opens once a tile is watched', async ({ page }) => {
  // Known gap (17 Nov 2026): the first marker lands at about 2 s. MapLibre (290 KB) is
  // only requested once MapView mounts after hydration, and markers draw only once
  // the map exists. Remove this line when a change brings it under 1.5 s.
  test.fail(true, 'first marker at about 2 s on Fast 4G: MapLibre is on the critical path');
  // warm the server once, unthrottled, so the run measures the network and the page, not a cold Node process
  await openMap(page);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', FAST_4G);
  await watchFirstMarker(page);

  // an empty browser cache: request routing (which keeps the run off the internet) turns Playwright's HTTP cache off anyway
  await cdp.send('Network.clearBrowserCache');
  const socket = page.waitForEvent('websocket', { predicate: (ws) => ws.url().includes('/realtime/v1/websocket'), timeout: 15_000 });
  await page.goto('/');
  const first = await timings(page);
  // the national view polls the CDN cached snapshot; the socket opens only when tiles or a card are watched
  await expect(page.locator('.count')).toHaveText('2 trains shown');
  await jumpTo(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon, 11);
  await socket;
  await page.goto('/');
  const second = await timings(page);

  record('AC15', {
    profile: 'Fast 4G (165 ms, 8.1/1.35 Mbit/s)',
    firstMarkerMs: first.firstMarkerMs,
    snapshotEndMs: first.snapshotEndMs,
    transferKB: first.bytes,
    secondRunFirstMarkerMs: second.firstMarkerMs,
  });
  expect(Math.max(first.firstMarkerMs, second.firstMarkerMs)).toBeLessThan(BUDGET_MS);
});

test.describe('unthrottled reference', () => {
  test('first marker without throttling', async ({ page }) => {
    await prepare(page);
    await watchFirstMarker(page);
    await page.goto('/');
    const t = await timings(page);
    record('AC15-unthrottled', { firstMarkerMs: t.firstMarkerMs, snapshotEndMs: t.snapshotEndMs });
  });
});
