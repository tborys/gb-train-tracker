/**
 * The report-only Content Security Policy (apps/web/next.config.ts) would
 * not block anything the map, a train card or a station board loads, so it
 * can be enforced. The local Supabase stack runs on 127.0.0.1 rather than
 * *.supabase.co, so reports about it are left out here.
 */
import { expect, test } from '@playwright/test';
import { jumpTo, openMap } from './support/app.ts';
import { POSITIONS, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeEach(async () => {
  await seed(stack().dbUrl, Date.now());
});

test('the report-only CSP reports nothing on the map', async ({ page }) => {
  const reports: string[] = [];
  page.on('console', (m) => {
    const t = m.text();
    if (/Content Security Policy/i.test(t) && !/127\.0\.0\.1|localhost/.test(t)) reports.push(t);
  });
  await openMap(page);
  await jumpTo(page, POSITIONS.LATE.lat, POSITIONS.LATE.lon, 11);
  await page.waitForTimeout(3_000);
  expect(reports).toEqual([]);
});
