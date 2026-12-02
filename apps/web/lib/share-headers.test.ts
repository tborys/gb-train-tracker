import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import config from '../next.config.ts';

/** The headers Next sends for a path, in order (later rules win, as in Next). */
async function headersFor(path: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rule of (await config.headers!()) ?? []) {
    const re = new RegExp(`^${rule.source.replace('/:path*', '(/.*)?')}$`);
    if (re.test(path)) for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
  }
  return out;
}

describe('/s headers (M2-AC9)', () => {
  it('sends no-referrer and noindex, and is never cached', async () => {
    const h = await headersFor('/s');
    assert.equal(h['referrer-policy'], 'no-referrer');
    assert.match(h['x-robots-tag'] ?? '', /noindex/);
    assert.equal(h['cache-control'], 'no-store');
  });

  it('the rest of the app sends no referrer either', async () => {
    assert.equal((await headersFor('/'))['referrer-policy'], 'no-referrer');
  });
});

describe('security headers on every response', () => {
  it('forbids framing, sniffing and plugins, and keeps the full CSP report-only', async () => {
    for (const path of ['/', '/s', '/api/snapshot', '/geo/rail-lines.geojson']) {
      const h = await headersFor(path);
      assert.equal(h['x-content-type-options'], 'nosniff', path);
      assert.equal(h['x-frame-options'], 'DENY', path);
      assert.match(h['content-security-policy'] ?? '', /frame-ancestors 'none'/, path);
      assert.match(h['content-security-policy'] ?? '', /object-src 'none'/, path);
      assert.doesNotMatch(h['content-security-policy'] ?? '', /script-src/, 'the enforced CSP never blocks the map');
      assert.match(h['content-security-policy-report-only'] ?? '', /connect-src [^;]*wss:\/\/\*\.supabase\.co/, path);
    }
  });

  it('lets browsers keep the committed map geometry for a day', async () => {
    assert.match((await headersFor('/geo/rail-lines.geojson'))['cache-control'] ?? '', /max-age=86400/);
    assert.equal((await headersFor('/'))['cache-control'], undefined);
  });
});
