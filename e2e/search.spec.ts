/** M2-AC4 station search and departures, M2-AC5 headcode and journey search including a duplicated headcode. */
import { expect, test, type Page } from '@playwright/test';
import { londonParts, MIN } from '@gbtt/shared';
import { openMap } from './support/app.ts';
import { SERVICES, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeAll(() => seed(stack().dbUrl));

const search = (page: Page) => page.getByRole('searchbox', { name: 'Search stations or trains' });
const results = (page: Page) => page.locator('.search .results li');

test('M2-AC4 searching a station by name or CRS shows its live departures', async ({ page }) => {
  await openMap(page);
  for (const q of ['York', 'YRK']) {
    await search(page).fill(q);
    await expect(results(page).first()).toContainText('York');
    await expect(results(page).first()).toContainText('YRK');
  }
  await results(page).first().getByRole('button').click();

  const rows = page.locator('.departures li');
  await expect(rows).toHaveCount(3);
  // by scheduled time: 2D89 to Guildford, 1E01 to Waterloo (5 min late and moved to platform 4 by Darwin), the cancelled 1C67
  await expect(rows.nth(0)).toContainText('Guildford');
  await expect(rows.nth(0)).toContainText('Plat 3');
  await expect(rows.nth(0)).toContainText(SERVICES.DUP2.headcode);
  await expect(rows.nth(1)).toContainText('London Waterloo');
  await expect(rows.nth(1)).toContainText('Plat 4 (was 1)');
  await expect(rows.nth(1).locator('s')).toHaveCount(1); // scheduled struck through, expected beside it
  await expect(rows.nth(1).locator('.expected')).toBeVisible();
  await expect(rows.nth(2)).toContainText(SERVICES.CANC.headcode);
  await expect(rows.nth(2)).toContainText('Cancelled');
  await expect(rows.nth(2)).toContainText('shortage of train crew');

  // a departure opens its card
  await rows.nth(1).getByRole('button').click();
  await expect(page.getByRole('article', { name: `Train ${SERVICES.GLD1.headcode}` })).toBeVisible();
});

test('M2-AC4 the departures API answers from service_call', async ({ request }) => {
  const r = await request.get('/api/search?crs=YRK');
  expect(r.ok()).toBe(true);
  const { departures } = (await r.json()) as {
    departures: Array<{ serviceId: string; platform?: string; bookedPlatform?: string; darwin?: boolean; cancelled: boolean; schedDep: number; expDep: number; destination: string }>;
  };
  expect(departures.map((d) => d.serviceId)).toEqual([SERVICES.DUP2.id, SERVICES.GLD1.id, SERVICES.CANC.id]);
  const gld = departures[1]!;
  // M3-AC4: Darwin's forecast (5 min) rather than scheduled + the TRUST delay (3 min)
  expect(gld.expDep - gld.schedDep).toBe(5 * MIN);
  expect([gld.platform, gld.bookedPlatform, gld.darwin]).toEqual(['4', '1', true]);
  expect(departures[2]!.cancelled).toBe(true);
  // Guildford has its own board
  const g = (await (await request.get('/api/search?crs=GLD')).json()) as { departures: Array<{ serviceId: string }> };
  expect(g.departures.map((d) => d.serviceId)).toEqual([SERVICES.GLD1.id]);
});

test('M2-AC5 a unique headcode opens its card', async ({ page }) => {
  await openMap(page);
  await search(page).fill(SERVICES.LIVE.headcode);
  await expect(results(page)).toHaveCount(1);
  await results(page).first().getByRole('button').click();
  await expect(page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` })).toBeVisible();
});

test('M2-AC5 a duplicated headcode shows the candidates, and the chosen one opens', async ({ page }) => {
  await openMap(page);
  await search(page).fill(SERVICES.DUP1.headcode);
  await expect(results(page)).toHaveCount(2);
  const ended = results(page).filter({ hasText: 'Arrived' });
  await expect(ended).toHaveCount(1);
  const upcoming = results(page).filter({ hasNotText: 'Arrived' });
  await expect(upcoming).toContainText('York → Guildford');
  await upcoming.getByRole('button').click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.DUP2.headcode}` });
  await expect(card).toBeVisible();
  // the one not yet started: no position, nothing reported
  await expect(card.locator('.calls .call.passed')).toHaveCount(0);
});

test('M2-AC5 origin, destination and time find the journey and open its card', async ({ page }) => {
  await openMap(page);
  // "Waterloo" ranks Waterloo (Merseyside) first, which has no trains: London Waterloo still wins
  await search(page).fill('Guildford to Waterloo');
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first()).toContainText(SERVICES.GLD1.headcode);

  // with a time: from five minutes from now (London), still the 1E01 ten minutes from now
  const p = londonParts(Date.now() + 5 * MIN);
  await search(page).fill(`Guildford to Waterloo at ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`);
  await expect(results(page)).toHaveCount(1);
  await results(page).first().getByRole('button').click();
  await expect(page.getByRole('article', { name: `Train ${SERVICES.GLD1.headcode}` })).toContainText('Guildford');
});

test('a place with many stations searches all of them: "Guildford to London"', async ({ page }) => {
  await openMap(page);
  // "London" ranks Blackfriars, London Bridge and Cannon Street above London Waterloo; none has trains
  await search(page).fill('Guildford to London');
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first()).toContainText(SERVICES.GLD1.headcode);
});
