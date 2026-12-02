/**
 * M2-AC16 smoke run at 390×844 on the seeded Supabase data: map, card,
 * search, share view and ended page are usable without horizontal
 * scrolling, with the search and list controls in the bottom half (thumb
 * reach). Screenshots go to evidence/m2/e2e-mobile/. The layout itself is
 * covered in depth by e2e/phone.spec.ts (mock mode).
 */
import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalScroll, markerPixels, openMap, prepare } from './support/app.ts';
import { POSITIONS, SERVICES, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

const SHOTS = 'evidence/m2/e2e-mobile';
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png` });

test.beforeAll(() => seed(stack().dbUrl));

async function inBottomHalf(page: Page, name: string) {
  const box = (await page.getByRole(name === 'search' ? 'searchbox' : 'button', { name: name === 'search' ? 'Search stations or trains' : name }).boundingBox())!;
  expect(box.y, `${name} in the bottom half`).toBeGreaterThan(844 / 2);
}

test('M2-AC16 map, card, search, share view and ended page on a 390x844 phone', async ({ page, browser }) => {
  await openMap(page);
  await expectNoHorizontalScroll(page);
  await inBottomHalf(page, 'search');
  await inBottomHalf(page, 'List trains in view');
  await expect.poll(() => markerPixels(page, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon)).toBeGreaterThan(5);
  await shot(page, 'map');

  // search: a station's departures
  const search = page.getByRole('searchbox', { name: 'Search stations or trains' });
  await search.fill('York');
  await page.locator('.search .results li button').first().click();
  await expect(page.locator('.departures li')).toHaveCount(3);
  await expectNoHorizontalScroll(page);
  await shot(page, 'search-departures');

  // card, then share it
  await search.fill(SERVICES.LIVE.headcode);
  await page.locator('.search .results li button').first().click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await expect(card).toBeVisible();
  await expectNoHorizontalScroll(page);
  await shot(page, 'card');
  const share = card.getByRole('button', { name: 'Share this journey' });
  await share.scrollIntoViewIfNeeded();
  await share.click();
  const link = await card.getByRole('textbox', { name: 'Share link' }).inputValue();

  // the share view in a fresh phone-sized context
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const viewer = await ctx.newPage();
  await prepare(viewer);
  await viewer.goto(link);
  await expect(viewer.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` })).toBeVisible();
  await expect.poll(() => markerPixels(viewer, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon)).toBeGreaterThan(5);
  await expectNoHorizontalScroll(viewer);
  await shot(viewer, 'share-view');

  // the ended page (via a blank page: going from one /s# link to another only changes the fragment)
  await viewer.goto('about:blank');
  await viewer.goto(`/s#${'A'.repeat(43)}`);
  await expect(viewer.getByRole('heading', { name: 'This journey has ended.' })).toBeVisible();
  await expectNoHorizontalScroll(viewer);
  await shot(viewer, 'ended');
  await ctx.close();
});
