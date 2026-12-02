/**
 * A11Y-1 (M2-AC19): axe-core finds no serious or critical violations on the
 * map, a train card, search results, the share view and the ended page; the
 * trains on the canvas are listed as text; animations stop under
 * prefers-reduced-motion.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { openCardFromList, openEnded, openMap, openShare, saveEvidence, searchFor } from './support.ts';

async function axe(page: Page, info: TestInfo, name: string) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
  const summary = r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => n.target.join(' ')) }));
  saveEvidence(info, `axe-${name}.json`, JSON.stringify({ url: r.url, passes: r.passes.length, incomplete: r.incomplete.length, violations: summary }, null, 2));
  const bad = summary.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad, JSON.stringify(bad, null, 2)).toEqual([]);
}

test.describe('axe scan', () => {
  test('map', async ({ page }, info) => {
    await openMap(page);
    await axe(page, info, 'map');
  });

  test('train card', async ({ page }, info) => {
    await openMap(page);
    await openCardFromList(page);
    await axe(page, info, 'card');
  });

  test('search results', async ({ page }, info) => {
    await openMap(page);
    await searchFor(page, '2D');
    await axe(page, info, 'search');
  });

  test('share view', async ({ page }, info) => {
    await openShare(page);
    await axe(page, info, 'share');
  });

  test('ended page', async ({ page }, info) => {
    await openEnded(page);
    await axe(page, info, 'ended');
  });
});

test.describe('trains as text', () => {
  test('the list of trains in view gives headcode, destination and status, is keyboard reachable and opens the card', async ({ page }) => {
    await openMap(page);
    const button = page.getByRole('button', { name: 'List trains in view' });
    for (let i = 0; i < 20 && !(await button.evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
    const list = page.getByRole('region', { name: 'Trains in view' });
    const first = list.getByRole('listitem').first().getByRole('button');
    await expect(first).toHaveText(/^\d[A-Z]\d{2}\s*\S.*(Live|Estimated|Cancelled)/);
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();
    const headcode = (await first.locator('strong').textContent())!;
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article', { name: `Train ${headcode}` })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.sheet')).toHaveCount(0);
  });

  test('a search result for a train cut short says where, not "Arrived"', async ({ page }) => {
    await openMap(page);
    await searchFor(page, '2D');
    await expect(page.getByRole('list', { name: 'Search results' })).toContainText('Cancelled from Wimbledon');
  });
});

test.describe('reduced motion', () => {
  /**
   * Every snapshot poll returns the same frozen snapshot until the test moves
   * all trains 0.03° north; the canvas is then sampled every 100 ms through the
   * glide (GLIDE_MS = 2.5 s). Returns the number of distinct frames seen, and
   * whether the last frame differs from the one before the move (the new
   * positions reached the canvas).
   */
  async function framesAfterMove(page: Page): Promise<{ frames: number; moved: boolean }> {
    let base: { trains: Array<Record<string, unknown> & { lat: number }> } | null = null;
    let shift = 0;
    await page.route('**/api/snapshot*', async (route) => {
      const res = await route.fetch();
      base ??= await res.json();
      await route.fulfill({ response: res, json: { ...base, generatedAt: Date.now(), trains: base!.trains.map((t) => ({ ...t, lat: t.lat + shift })) } });
    });
    await openMap(page);
    await openCardFromList(page);
    await page.getByRole('button', { name: 'Close details' }).click();
    const sample = () => page.locator('canvas.train-layer').evaluate((c: HTMLCanvasElement) => c.toDataURL());
    // wait until the camera has settled and the frozen trains are still
    let before = await sample();
    await expect.poll(async () => before === (before = await sample()), { intervals: [500] }).toBe(true);
    shift = 0.03;
    await page.waitForResponse((r) => r.url().includes('/api/snapshot'), { timeout: 30_000 });
    const frames = new Set<string>();
    let last = before;
    for (let t = 0; t < 30; t++) {
      last = await sample();
      frames.add(last);
      await page.waitForTimeout(100);
    }
    return { frames: frames.size, moved: last !== before };
  }

  test('trains jump to each report under prefers-reduced-motion', async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { frames, moved } = await framesAfterMove(page);
    expect(moved, 'the moved positions reached the canvas').toBe(true);
    expect(frames, 'at most the frame before the jump and the one after').toBeLessThanOrEqual(2);
  });

  test('control: without the preference, trains glide to each report', async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { frames, moved } = await framesAfterMove(page);
    expect(moved).toBe(true);
    expect(frames, 'in-between frames while gliding').toBeGreaterThanOrEqual(5);
  });

  test('the bottom sheet does not animate under prefers-reduced-motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openMap(page);
    await openCardFromList(page);
    expect(await page.locator('.sheet').evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
  });
});
