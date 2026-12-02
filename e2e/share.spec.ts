/**
 * M2-AC6 a share link opens in a fresh browser profile, M2-AC8 the viewer is
 * read only and centred on the train, M2-AC9 the token never leaves the
 * fragment (network capture, headers, a link-preview fetch, the stored hash).
 */
import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext, type Request } from '@playwright/test';
import postgres from 'postgres';
import { markerPixels, openMap, prepare } from './support/app.ts';
import { POSITIONS, SERVICES, seed } from './support/seed.ts';
import { stack } from './support/stack.ts';

test.beforeAll(() => seed(stack().dbUrl));

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

/** Every request a context makes, with its full headers (read asynchronously, so `all()` waits for them). */
function capture(ctx: BrowserContext): { all(): Promise<Seen[]> } {
  const pending: Array<Promise<Seen>> = [];
  ctx.on('request', (r: Request) => pending.push(r.allHeaders().then((headers) => ({ url: r.url(), headers, body: r.postData() }))));
  return { all: () => Promise.all(pending) };
}

test('M2-AC6, AC8, AC9 share a running train, open the link in a fresh profile, and the token stays in the fragment', async ({ browser }) => {
  // the sharer
  const a = await browser.newContext();
  const seenA = capture(a);
  const page = await a.newPage();
  await openMap(page);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill(SERVICES.LIVE.headcode);
  await page.locator('.search .results li button').first().click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await card.getByRole('button', { name: 'Share this journey' }).click();
  const link = await card.getByRole('textbox', { name: 'Share link' }).inputValue();
  const url = new URL(link);
  const token = url.hash.slice(1);
  expect(url.pathname).toBe('/s');
  expect(url.search).toBe('');
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url

  // the viewer: a new context has no cookies, storage or cache
  const b = await browser.newContext();
  const seenB = capture(b);
  const viewer = await b.newPage();
  await prepare(viewer);
  const res = await viewer.goto(link);
  expect(res!.headers()['referrer-policy']).toBe('no-referrer');
  expect(res!.headers()['x-robots-tag']).toContain('noindex');

  const shared = viewer.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await expect(shared).toBeVisible();
  await expect(viewer.getByText(`Following ${SERVICES.LIVE.headcode}`)).toBeVisible();
  // AC8: only this journey's card, no search, no share actions
  await expect(viewer.locator('article.card')).toHaveCount(1);
  await expect(viewer.getByRole('searchbox')).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: /share/i })).toHaveCount(0);
  await expect(viewer.getByRole('textbox', { name: 'Share link' })).toHaveCount(0);
  // centred on the train (the camera padding keeps it clear of the card), marker drawn there
  await viewer.waitForFunction(() => !!window.gbttMap);
  const centre = await viewer.evaluate(() => window.gbttMap!.getCenter());
  expect(Math.abs(centre.lat - POSITIONS.LIVE.lat)).toBeLessThan(0.005);
  expect(Math.abs(centre.lng - POSITIONS.LIVE.lon)).toBeLessThan(0.005);
  await expect.poll(() => markerPixels(viewer, POSITIONS.LIVE.lat, POSITIONS.LIVE.lon)).toBeGreaterThan(20);

  // AC9: no request URL or header carries the token; only resolve_share's JSON body does, by design
  const fromB = await seenB.all();
  const all = [...(await seenA.all()), ...fromB];
  expect(all.length).toBeGreaterThan(5);
  for (const r of all) {
    expect(r.url, `request URL ${r.url}`).not.toContain(token);
    for (const [k, v] of Object.entries(r.headers)) expect(v, `${k} header of ${r.url}`).not.toContain(token);
    if (r.body?.includes(token)) expect(new URL(r.url).pathname, 'only resolve_share gets the token').toBe('/rest/v1/rpc/resolve_share');
  }
  expect(fromB.some((r) => r.url.endsWith('/rest/v1/rpc/resolve_share'))).toBe(true);
  // nothing from the viewer sends a Referer at all
  for (const r of fromB) expect(r.headers.referer, `Referer on ${r.url}`).toBeUndefined();

  // only sha256(token) is stored
  const sql = postgres(stack().dbUrl, { max: 1 });
  try {
    const rows = await sql<Array<{ token_hash: Buffer }>>`select token_hash from public.share where service_id = ${SERVICES.LIVE.id}`;
    expect(rows).toHaveLength(1);
    const raw = Buffer.from(token, 'base64url');
    expect(raw).toHaveLength(32);
    expect(rows[0]!.token_hash.equals(createHash('sha256').update(raw).digest())).toBe(true);
    expect(rows[0]!.token_hash.equals(raw)).toBe(false);
  } finally {
    await sql.end();
  }

  await a.close();
  await b.close();
});

test('a share with "I get off at" ends the journey at that stop for the viewer', async ({ browser }) => {
  const a = await browser.newContext();
  const page = await a.newPage();
  await openMap(page);
  await page.getByRole('searchbox', { name: 'Search stations or trains' }).fill(SERVICES.LIVE.headcode);
  await page.locator('.search .results li button').first().click();
  const card = page.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await card.getByLabel('I get off at').selectOption({ label: 'Clapham Junction' });
  await card.getByRole('button', { name: 'Share this journey' }).click();
  const link = await card.getByRole('textbox', { name: 'Share link' }).inputValue();
  // the sharer's own card still runs to the train's destination
  await expect(card.locator('.endpoints')).toContainText('London Waterloo');
  await expect(card.locator('.alight-note')).toHaveCount(0);

  const b = await browser.newContext();
  const viewer = await b.newPage();
  await prepare(viewer);
  await viewer.goto(link);
  const shared = viewer.getByRole('article', { name: `Train ${SERVICES.LIVE.headcode}` });
  await expect(shared.locator('.endpoint').nth(1)).toContainText(/To\s*Clapham Junction/);
  await expect(shared.locator('.endpoints')).not.toContainText('London Waterloo');
  await expect(shared.locator('.alight-note')).toHaveText(/^Getting off at Clapham Junction, expected \d\d:\d\d\. The train goes on to London Waterloo\.$/);
  await expect(shared.locator('.calls .call.alight')).toContainText('Clapham Junction');
  await expect(shared.locator('.calls .call.alight')).toContainText('Getting off');
  await expect(shared.locator('.calls .call.after-alight')).toHaveCount(1);
  await expect(shared.locator('.calls .call.after-alight')).toContainText('London Waterloo');
  await a.close();
  await b.close();
});

test('M2-AC9 a link-preview fetch of /s gets no train data and the no-referrer, noindex headers', async ({ request }) => {
  const r = await request.get('/s', { headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' } });
  expect(r.ok()).toBe(true);
  expect(r.headers()['referrer-policy']).toBe('no-referrer');
  expect(r.headers()['x-robots-tag']).toContain('noindex');
  const html = await r.text();
  for (const s of Object.values(SERVICES)) {
    expect(html).not.toContain(s.id);
    expect(html).not.toContain(s.headcode);
  }
  expect(html).not.toContain('Waterloo');
});

test('M2-AC8 an unknown token shows the ended page, with no train', async ({ page }) => {
  await prepare(page);
  await page.goto(`/s#${'A'.repeat(43)}`);
  await expect(page.getByRole('heading', { name: 'This journey has ended.' })).toBeVisible();
  await expect(page.locator('article.card')).toHaveCount(0);
});

/** A share link made the way the sharer's browser makes it: create_share with the anon key. */
async function createShare(serviceId: string): Promise<string> {
  const { apiUrl, anonKey } = stack();
  const r = await fetch(`${apiUrl}/rest/v1/rpc/create_share`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: anonKey, authorization: `Bearer ${anonKey}` },
    body: JSON.stringify({ service_id: serviceId, alight_tiploc: null }),
  });
  expect(r.ok, `create_share ${serviceId}: ${r.status}`).toBe(true);
  return ((await r.json()) as { token: string }).token;
}

test('a second share link opened in the same tab shows the second journey, then a dead one the ended page', async ({ page }) => {
  const first = await createShare(SERVICES.LIVE.id);
  const second = await createShare(SERVICES.LATE.id);
  await prepare(page);
  await page.goto(`/s#${first}`);
  await expect(page.getByText(`Following ${SERVICES.LIVE.headcode}`)).toBeVisible();
  // only the fragment changes, as when a second link is pasted into the same tab
  await page.evaluate((t) => (window.location.hash = t), second);
  await expect(page.getByText(`Following ${SERVICES.LATE.headcode}`)).toBeVisible();
  await expect(page.getByRole('article', { name: `Train ${SERVICES.LATE.headcode}` })).toBeVisible();
  await expect(page.locator('article.card')).toHaveCount(1);
  await page.evaluate((t) => (window.location.hash = t), 'A'.repeat(43));
  await expect(page.getByRole('heading', { name: 'This journey has ended.' })).toBeVisible();
});
