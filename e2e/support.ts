import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';

export const EVIDENCE = process.env.E2E_EVIDENCE === '1';
const EVIDENCE_DIR = join(import.meta.dirname, '..', 'evidence', 'm2', 'phone-a11y');

/** The map page with trains on it. */
export async function openMap(page: Page) {
  await page.goto('/');
  await expect(page.locator('.count')).toHaveText(/^[1-9]\d* trains shown$/);
}

/** A train card, opened from the accessible list of trains in view. */
export async function openCardFromList(page: Page) {
  await page.getByRole('button', { name: 'List trains in view' }).click();
  const list = page.getByRole('region', { name: 'Trains in view' });
  await expect(list).toBeVisible();
  await list.getByRole('listitem').first().getByRole('button').click();
  await expect(page.locator('article.card')).toBeVisible();
}

export async function searchFor(page: Page, q: string) {
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill(q);
  await expect(page.getByRole('list', { name: 'Search results' }).getByRole('button').first()).toBeVisible();
}

/** A live demo share link: /s/demo makes one and redirects to /s#<token>. */
export async function openShare(page: Page) {
  await page.goto('/s/demo');
  await expect(page.locator('article.card')).toBeVisible();
}

export async function openEnded(page: Page) {
  await page.goto('/s');
  await expect(page.getByRole('heading', { name: 'This journey has ended.' })).toBeVisible();
}

export function saveEvidence(info: TestInfo, name: string, body: string | Buffer) {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, `${info.project.name}-${name}`), body);
}

export async function screenshot(page: Page, info: TestInfo, name: string) {
  if (!EVIDENCE) return;
  // let the basemap tiles arrive
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  saveEvidence(info, `${name}.png`, await page.screenshot());
}
