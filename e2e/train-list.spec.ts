/**
 * "Trains in view" on a phone: each row reads left to right. Live trains often
 * carry a long status ("Estimated, 12 min late, no report for 10+ minutes")
 * and long place names; the row once gave the status all the width and
 * squeezed the destination to one letter per line (iPhone Safari, 19 Nov).
 */
import { expect, test } from '@playwright/test';
import type { Snapshot } from '@gbtt/shared';
import { openMap, screenshot } from './support.ts';

test('list rows lay their text out horizontally, even with long statuses', async ({ page }, info) => {
  await page.route('**/api/snapshot*', async (route) => {
    const res = await route.fetch();
    const snap = (await res.json()) as Snapshot;
    const trains = snap.trains.map((t) => ({
      ...t,
      destination: { ...t.destination, name: 'Glasgow Central' },
      origin: { ...t.origin, name: 'London Euston' },
      positionText: 'Between Carstairs South Junction and Motherwell',
      state: 'faded' as const,
      delayMin: 12,
    }));
    await route.fulfill({ response: res, json: { ...snap, trains } });
  });
  await openMap(page);
  await page.getByRole('button', { name: 'List trains in view' }).click();
  const list = page.getByRole('region', { name: 'Trains in view' });
  const row = list.getByRole('listitem').first();
  await expect(row).toContainText('Glasgow Central');

  const dest = (await row.locator('.dest').boundingBox())!;
  const button = (await row.getByRole('button').boundingBox())!;
  // one letter per line made the name about 10 px wide and hundreds tall
  expect(dest.width, 'destination column is not squeezed').toBeGreaterThan(button.width * 0.4);
  const line = await row.locator('.dest').evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el.firstChild!);
    const b = r.getBoundingClientRect();
    return { width: b.width, height: b.height };
  });
  expect(line.width, '"Glasgow Central" on one line').toBeGreaterThan(line.height * 3);
  await screenshot(page, info, 'train-list');
});
