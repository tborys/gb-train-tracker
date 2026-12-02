/** M2-AC1 markers and station dots, M2-AC2 a tapped marker opens its card. */
import { expect, test } from '@playwright/test';
import { jumpTo, markerPixels, openMap, openTrainList, pagePoint } from './support/app.ts';
import { POSITIONS, SERVICES, STATIONS, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeAll(() => seed(stack().dbUrl));

test('M2-AC1 seeded running trains are drawn as markers on the map, with station dots; ended trains are not', async ({ page }) => {
  await openMap(page);
  await jumpTo(page, 51.36, -0.55, 9);
  await expect.poll(() => markerPixels(page, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon), { message: 'LIVE marker drawn' }).toBeGreaterThan(20);
  await expect.poll(() => markerPixels(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon), { message: 'LATE marker drawn' }).toBeGreaterThan(20);
  // the cancelled and the terminated train have position rows, but the snapshot drops them (design §4.5)
  expect(await markerPixels(page, POSITIONS.CANC.lat, POSITIONS.CANC.lon)).toBe(0);
  expect(await markerPixels(page, POSITIONS.DUP1.lat, POSITIONS.DUP1.lon)).toBe(0);

  await expect.poll(() => page.evaluate(() => window.gbttMap!.queryRenderedFeatures({ layers: ['stations'] }).length)).toBe(Object.keys(STATIONS).length);

  // the accessible list carries the same trains as text, live and estimated
  const list = (await openTrainList(page)).getByRole('listitem');
  await expect(list).toHaveCount(2);
  await expect(list.filter({ hasText: SERVICES.LIVE.headcode })).toContainText('Live');
  await expect(list.filter({ hasText: SERVICES.LATE.headcode })).toContainText('Estimated');
});

test('M2-AC2 clicking a marker opens the train card for that service', async ({ page }) => {
  await openMap(page);
  await jumpTo(page, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon, 11);
  await expect.poll(() => markerPixels(page, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon)).toBeGreaterThan(20);
  const p = await pagePoint(page, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon);
  await page.mouse.click(p.x, p.y);
  const card = page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await expect(card).toBeVisible();
  await expect(card).toContainText('London Waterloo');
  await expect(card.locator('.badge.live')).toHaveText(/Live/);

  // and the other one
  await jumpTo(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon, 11);
  await expect.poll(() => markerPixels(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon)).toBeGreaterThan(20);
  const q = await pagePoint(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon);
  await page.mouse.click(q.x, q.y);
  const late = page.getByRole('article', { name: `Train ${SERVICES.LATE.headcode}` });
  await expect(late).toBeVisible();
  await expect(late.locator('.badge.est')).toHaveText(/Estimated/);
  await expect(late).toContainText('12');
});
