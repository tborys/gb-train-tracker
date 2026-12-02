/**
 * Milestone 3 (M3-AC2 to AC5) in Supabase mode: Darwin's forecasts,
 * platform alterations, "Delayed", cancellation and late running reasons on
 * the departures list and the train card, and the National Rail credit.
 * Screenshots at 1440 and 390 px go to test-results/darwin/ (or DARWIN_SHOTS).
 */
import { expect, test, type Page } from '@playwright/test';
import { ATTRIBUTION } from '@gbtt/shared';
import { openMap } from './support/app.ts';
import { REASONS, SERVICES, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeAll(() => seed(stack().dbUrl));

const SHOTS = process.env.DARWIN_SHOTS ?? 'test-results/darwin';
const SIZES = [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
] as const;

async function shots(page: Page, what: string) {
  for (const s of SIZES) {
    await page.setViewportSize({ width: s.width, height: s.height });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOTS}/${what}-${s.name}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test('M3-AC4 departures use Darwin times and platforms, and cancellations carry their reason', async ({ page }) => {
  await openMap(page);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill('York');
  await page.locator('.search .results li').first().getByRole('button').click();
  const rows = page.locator('.departures li');
  await expect(rows).toHaveCount(3);
  const gld = rows.nth(1);
  await expect(gld).toContainText(SERVICES.GLD1.headcode);
  await expect(gld.locator('.expected')).toBeVisible();
  await expect(gld).toContainText('Plat 4 (was 1)');
  await expect(rows.nth(2)).toContainText(`Cancelled`);
  await expect(rows.nth(2)).toContainText(REASONS.cancel.text);
  await expect(page.locator('.times-note')).toHaveText(ATTRIBUTION.darwinTimesNote);
  await shots(page, 'departures-york');
});

test('M3-AC2, M3-AC3 the card shows Darwin forecasts, the moved platform, "Delayed" and the late reason', async ({ page }) => {
  await openMap(page);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill('York');
  await page.locator('.search .results li').first().getByRole('button').click();
  await page.locator('.departures li').nth(1).getByRole('button').click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.GLD1.headcode}` });
  await expect(card).toBeVisible();
  const calls = card.locator('.calls .call');
  await expect(calls.nth(1)).toContainText('York');
  await expect(calls.nth(1)).toContainText('Plat 4 (changed from 1)');
  await expect(calls.nth(1).locator('.expected')).toBeVisible();
  await expect(calls.nth(3)).toContainText('Delayed');
  await expect(card.locator('.endpoints')).toContainText('Delayed');
  await expect(card.locator('.reason')).toHaveText(REASONS.late.text);
  await expect(card.locator('.times-note')).toHaveText(ATTRIBUTION.darwinTimesNote);
  await shots(page, 'card-1E01');
});

test('M3-AC2 a train Darwin does not know keeps the Network Rail estimate note', async ({ page }) => {
  await openMap(page);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill(SERVICES.LIVE.headcode);
  await page.locator('.search .results li').first().getByRole('button').click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await expect(card.locator('.times-note')).toHaveText(ATTRIBUTION.timesNote);
  await expect(card.locator('.reason')).toHaveCount(0);
});

test('M3-AC5 the footer credits National Rail Enquiries in plain text', async ({ page }) => {
  await openMap(page);
  await expect(page.locator('footer.attribution')).toContainText('National Rail Enquiries');
  await page.getByRole('button', { name: 'About data' }).click();
  await expect(page.locator('#about-data')).toContainText(ATTRIBUTION.nationalRail);
});
