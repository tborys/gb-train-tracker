import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CACHE, json } from './http.ts';

const seconds = (policy: string, key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(policy)?.[1] ?? NaN);

describe('API cache policies (free tier safeguard)', () => {
  it('polled data is CDN cached no longer than its poll, so it is never staler than polling', () => {
    assert.ok(seconds(CACHE.snapshot, 's-maxage') <= 10);
    assert.ok(seconds(CACHE.card, 's-maxage') <= 10);
    for (const p of [CACHE.snapshot, CACHE.card, CACHE.departures, CACHE.search, CACHE.highlights]) {
      assert.match(p, /^public, s-maxage=\d+, stale-while-revalidate=\d+$/, p);
      assert.doesNotMatch(p, /(^|, )max-age/, 'browsers do not keep live data');
    }
  });

  it('json() sends no-store unless a policy is given', () => {
    assert.equal(json({}).headers.get('cache-control'), 'no-store');
    assert.equal(json({}, { cache: CACHE.card }).headers.get('cache-control'), CACHE.card);
  });
});
