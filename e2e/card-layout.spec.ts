/**
 * Train card layout on desktop and phone (mock mode): the share button lines up
 * with the "I get off at" select beside it, and the round close button sits in
 * its own strip, so the card never scrolls underneath it.
 */
import { expect, test } from '@playwright/test';
import { openMap, searchFor } from './support.ts';

test('share controls line up and the close button never covers the card', async ({ page }) => {
  await openMap(page);
  // 2D trains end at York: a short name, so the select fits beside the button
  await searchFor(page, '2D');
  await page.getByRole('list', { name: 'Search results' }).getByRole('button').first().click();
  const card = page.locator('article.card');
  await expect(card).toBeVisible();
  const button = card.getByRole('button', { name: 'Share this journey' });
  await button.scrollIntoViewIfNeeded();

  const b = (await button.boundingBox())!;
  const besides = [];
  for (const select of await card.locator('.share-row select').all()) {
    const s = (await select.boundingBox())!;
    if (s.y < b.y + b.height && b.y < s.y + s.height) besides.push(s);
  }
  expect(besides.length, 'a select on the same line as the button').toBeGreaterThan(0);
  for (const s of besides) expect(Math.abs(s.y + s.height - (b.y + b.height))).toBeLessThan(1);

  // scrolled down, the card's content stays below the close button
  await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = 200; });
  const close = (await page.getByRole('button', { name: 'Close details' }).boundingBox())!;
  const body = (await page.locator('.sheet-body').boundingBox())!;
  expect(close.y + close.height).toBeLessThanOrEqual(body.y + 0.5);
});
