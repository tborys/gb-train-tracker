import '../../../tests/support/tsx.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ATTRIBUTION } from '@gbtt/shared';

const { default: Attribution, AboutSheet } = await import('./Attribution.tsx');

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else yield p;
  }
}
const SHIPPED = ['apps/web', 'packages/shared/src'].flatMap((d) => [...files(join(REPO, d))].map((p) => relative(REPO, p)));

describe('attribution: Network Rail (M2-AC18) and National Rail (M3-AC5)', () => {
  it('the about sheet credits Network Rail (OGL), NaPTAN and OpenStreetMap and says it is unofficial', () => {
    const t = text(renderToStaticMarkup(createElement(AboutSheet, { demo: false })));
    assert.match(ATTRIBUTION.networkRail, /Network Rail Infrastructure Limited licensed under the Open Government Licence v3\.0/);
    for (const line of [ATTRIBUTION.networkRail, ATTRIBUTION.nationalRail, ATTRIBUTION.naptan, ATTRIBUTION.osm, ATTRIBUTION.basemap, ATTRIBUTION.timesNote]) {
      assert.ok(t.includes(line), `missing: ${line}`);
    }
    assert.ok(t.includes('Unofficial personal project, not affiliated with Network Rail or National Rail.'));
    assert.match(t, /No Network Rail, National Rail or train operator logos/);
  });

  it('the footer always shows the unofficial line and the credits, and opens the sheet', () => {
    const closed = text(renderToStaticMarkup(createElement(Attribution, { demo: false })));
    assert.ok(closed.includes(ATTRIBUTION.unofficial));
    assert.match(closed, /© OpenStreetMap contributors/);
    assert.match(closed, /National Rail Enquiries/, 'plain text National Rail credit in the footer');
    assert.match(closed, /Anonymous, cookie-free usage stats via Vercel Web Analytics/);
    assert.match(closed, /About data/);
    const open = text(renderToStaticMarkup(createElement(Attribution, { demo: true, initialOpen: true })));
    assert.ok(open.includes(ATTRIBUTION.networkRail) && open.includes(ATTRIBUTION.demo));
  });

  it('the National Rail credit is plain text naming National Rail Enquiries, and the NOTICE carries it', () => {
    assert.match(ATTRIBUTION.nationalRail, /National Rail Enquiries/);
    assert.match(ATTRIBUTION.darwinTimesNote, /National Rail Enquiries/);
    const notice = readFileSync(join(REPO, 'NOTICE'), 'utf8');
    assert.match(notice, /National Rail Enquiries \(Darwin/);
    assert.doesNotMatch(notice, /Not used yet \(milestone 3\)/);
  });

  it('the map page and the share page both use the footer, and the ended page credits the data', () => {
    assert.match(readFileSync(join(REPO, 'apps/web/components/MapApp.tsx'), 'utf8'), /<Attribution\b/);
    const share = readFileSync(join(REPO, 'apps/web/components/ShareView.tsx'), 'utf8');
    assert.match(share, /<div className="bottom">\s*<Attribution demo=\{card\.demo\} \/>/, 'in the bottom bar, which the sheet never covers');
    assert.match(share, /function EndedPage[\s\S]*ATTRIBUTION\.unofficial[\s\S]*ATTRIBUTION\.networkRail[\s\S]*ATTRIBUTION\.nationalRail/);
  });

  it('bundles no logo images: the only image is the app icon, which is our own arrow', () => {
    const images = SHIPPED.filter((p) => /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i.test(p));
    assert.deepEqual(images, ['apps/web/app/icon.svg']);
    const icon = readFileSync(join(REPO, 'apps/web/app/icon.svg'), 'utf8');
    assert.doesNotMatch(icon, /<(image|text)\b|logo|rail/i);
    for (const p of SHIPPED.filter((f) => /\.(tsx?|css)$/.test(f) && !f.endsWith('.test.ts'))) {
      assert.doesNotMatch(readFileSync(join(REPO, p), 'utf8'), /logo[\w-]*\.(png|svg|jpe?g|webp)|<img\b/i, `${p} loads an image`);
    }
  });

  it('nothing describes the app as official', () => {
    for (const p of [...SHIPPED.filter((f) => /\.(tsx?|json|md)$/.test(f) && !f.endsWith('.test.ts')), 'NOTICE', 'README.md']) {
      const hits = readFileSync(join(REPO, p), 'utf8').match(/(?<!un)official/gi);
      assert.equal(hits, null, `${p} says "official"`);
    }
  });
});
