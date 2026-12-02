/** Page helpers shared by the specs. */
import { expect, type Page } from '@playwright/test';

declare global {
  interface Window {
    gbttMap?: {
      project(p: [number, number]): { x: number; y: number };
      jumpTo(o: { center: [number, number]; zoom: number }): void;
      getCenter(): { lng: number; lat: number };
      getZoom(): number;
      queryRenderedFeatures(o: { layers: string[] }): unknown[];
      loaded(): boolean;
    };
  }
}

/**
 * Turns on the client debug hooks (`window.gbttMap`) and keeps the run
 * hermetic: anything that is not the app or the local Supabase stack (the
 * OpenFreeMap basemap) is refused, so the map falls back to its plain
 * background and nothing leaves the machine.
 */
export async function prepare(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('gbttDebug', '1'));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/]|localhost[:/])/, (route) => route.abort('blockedbyclient'));
}

/** Open the map and wait until the seeded trains are on it. */
export async function openMap(page: Page, trains = 2): Promise<void> {
  await prepare(page);
  await page.goto('/');
  await page.waitForFunction(() => !!window.gbttMap);
  await expect(page.locator('.count')).toHaveText(`${trains} trains shown`);
}

export async function jumpTo(page: Page, lat: number, lon: number, zoom: number): Promise<void> {
  await page.evaluate(([lat, lon, zoom]) => window.gbttMap!.jumpTo({ center: [lon, lat], zoom }), [lat, lon, zoom] as const);
}

/** Page coordinates of a point on the map. */
export async function pagePoint(page: Page, lat: number, lon: number): Promise<{ x: number; y: number }> {
  const box = (await page.locator('.map').boundingBox())!;
  const p = await page.evaluate(([lat, lon]) => window.gbttMap!.project([lon, lat]), [lat, lon] as const);
  return { x: box.x + p.x, y: box.y + p.y };
}

/** Opaque pixels of the train marker canvas within `r` CSS px of a map point. */
export async function markerPixels(page: Page, lat: number, lon: number, r = 8): Promise<number> {
  return page.evaluate(
    ([lat, lon, r]) => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas.train-layer');
      if (!canvas || !window.gbttMap) return 0;
      const dpr = canvas.width / canvas.clientWidth;
      const p = window.gbttMap.project([lon, lat]);
      const x0 = Math.round((p.x - r) * dpr), y0 = Math.round((p.y - r) * dpr), size = Math.round(2 * r * dpr);
      const x = Math.max(0, x0), y = Math.max(0, y0);
      const w = Math.min(canvas.width - x, size), h = Math.min(canvas.height - y, size);
      if (w <= 0 || h <= 0) return 0;
      const data = canvas.getContext('2d')!.getImageData(x, y, w, h).data;
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) n++;
      return n;
    },
    [lat, lon, r] as const,
  );
}

/** The page never scrolls sideways. */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const { scroll, width } = await page.evaluate(() => ({ scroll: document.scrollingElement!.scrollWidth, width: window.innerWidth }));
  expect(scroll, 'page width').toBeLessThanOrEqual(width);
}

/** The accessible list of trains in view (it replaces whatever the sheet shows). */
export async function openTrainList(page: Page) {
  await page.getByRole('button', { name: 'List trains in view' }).click();
  const list = page.getByRole('region', { name: 'Trains in view' });
  await expect(list).toBeVisible();
  return list;
}
