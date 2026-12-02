/**
 * PHONE-1 (M2-AC16) at 390×844: map, card, search, share view and ended page
 * fit without horizontal scrolling, the main controls sit at the bottom within
 * thumb reach, and the bottom sheet snaps collapsed, half and full without ever
 * covering the attribution or the "Live data paused" banner.
 */
import { expect, test, type Page } from '@playwright/test';
import { openCardFromList, openEnded, openMap, openShare, screenshot, searchFor } from './support.ts';

test.skip(({ viewport }) => (viewport?.width ?? 0) >= 768, 'phone layout only');

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const out: string[] = [];
    const vw = window.innerWidth;
    if (document.documentElement.scrollWidth > vw) out.push(`page ${document.documentElement.scrollWidth} > ${vw}`);
    for (const el of document.querySelectorAll<HTMLElement>('.sheet-body, .results, .attribution, .dock, .topbar, main'))
      if (el.scrollWidth > el.clientWidth + 1) out.push(`${el.className} ${el.scrollWidth} > ${el.clientWidth}`);
    return out;
  });
  expect(overflow).toEqual([]);
}

/** The sheet has finished its height transition, so the handle is where a thumb would see it. */
async function settled(page: Page) {
  await expect.poll(() => page.locator('.sheet').evaluate((el) => el.getAnimations().length)).toBe(0);
}

/** Bottom of `a` is at or above the top of `b` (no overlap). */
async function above(page: Page, a: string, b: string) {
  const [ra, rb] = await Promise.all([page.locator(a).boundingBox(), page.locator(b).boundingBox()]);
  expect(ra && rb, `${a} and ${b} on screen`).toBeTruthy();
  expect(ra!.y + ra!.height).toBeLessThanOrEqual(rb!.y + 0.5);
}

test('map: search and lists at the bottom, attribution visible, no sideways scroll', async ({ page }, info) => {
  await openMap(page);
  const { height } = page.viewportSize()!;
  for (const control of [page.getByRole('searchbox', { name: 'Search stations or trains' }), page.getByRole('button', { name: 'List trains in view' })]) {
    const box = (await control.boundingBox())!;
    expect(box.y, 'in the bottom third of the screen').toBeGreaterThan(height * 0.66);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await expect(page.locator('.attribution')).toBeInViewport({ ratio: 1 });
  await noHorizontalScroll(page);
  await screenshot(page, info, 'map');
});

test('card: the sheet snaps collapsed, half and full, by tap and by drag, and never covers the bars', async ({ page }, info) => {
  // a paused feed, so the banner is on screen too
  await page.route('**/api/snapshot*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), paused: true } });
  });
  await openMap(page);
  await expect(page.getByRole('status')).toContainText('Live data paused');
  await openCardFromList(page);
  const sheet = page.locator('.sheet');
  const handle = sheet.locator('.sheet-handle');
  const heights: Record<string, number> = {};
  for (const snap of ['half', 'full', 'collapsed', 'half']) {
    await expect(sheet).toHaveAttribute('data-snap', snap);
    await settled(page);
    heights[snap] = (await sheet.boundingBox())!.height;
    await above(page, '.banner', '.sheet');
    await above(page, '.sheet', '.attribution');
    await expect(page.locator('.attribution')).toBeInViewport({ ratio: 1 });
    await noHorizontalScroll(page);
    if (snap === 'half') await screenshot(page, info, 'card');
    await handle.click();
  }
  expect(heights.collapsed!).toBeLessThan(heights.half!);
  expect(heights.half!).toBeLessThan(heights.full!);

  // drag: now at full after the last tap; drag down twice to collapsed, up once to half
  const drag = async (dy: number) => {
    await settled(page);
    const b = (await handle.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + dy, { steps: 5 });
    await page.mouse.up();
  };
  await expect(sheet).toHaveAttribute('data-snap', 'full');
  await drag(120);
  await expect(sheet).toHaveAttribute('data-snap', 'half');
  await drag(120);
  await expect(sheet).toHaveAttribute('data-snap', 'collapsed');
  await drag(-120);
  await expect(sheet).toHaveAttribute('data-snap', 'half');
  // a tap straight after a drag still counts
  await settled(page);
  await handle.click();
  await expect(sheet).toHaveAttribute('data-snap', 'full');
  // keyboard: Enter on the focused handle steps the size too
  await handle.focus();
  await page.keyboard.press('Enter');
  await expect(sheet).toHaveAttribute('data-snap', 'collapsed');
  await expect(page.locator('article.card .headcode')).toBeVisible();
});

test('search: results open upwards from the bottom bar, inside the screen', async ({ page }, info) => {
  await openMap(page);
  await searchFor(page, '2D');
  const results = page.getByRole('list', { name: 'Search results' });
  await expect(results).toBeInViewport({ ratio: 1 });
  await above(page, '.topbar', '.results');
  await noHorizontalScroll(page);
  await screenshot(page, info, 'search');
});

test('share view: card in the sheet, attribution below it, no sideways scroll', async ({ page }, info) => {
  await openShare(page);
  await above(page, '.sheet', '.attribution');
  await expect(page.locator('.attribution')).toBeInViewport({ ratio: 1 });
  await noHorizontalScroll(page);
  await screenshot(page, info, 'share');
});

test('ended page fits the screen', async ({ page }, info) => {
  await openEnded(page);
  await noHorizontalScroll(page);
  await screenshot(page, info, 'ended');
});
