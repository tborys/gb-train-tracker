import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANALYTICS_NOTICE,
  allowCustomEvents,
  allowPageViews,
  beforeSend,
  classifySearch,
  configureAnalytics,
  isJourneyQuery,
  sanitizeEvent,
  track,
  trackMapInteract,
  trackMapUnsupported,
  zoomBand,
  type AnalyticsEventName,
  type AnalyticsProps,
} from './analytics.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

const saved = {
  vercel: process.env.NEXT_PUBLIC_VERCEL_ENV,
  vercelPriv: process.env.VERCEL_ENV,
  events: process.env.NEXT_PUBLIC_ANALYTICS_EVENTS,
};

function setEnv(opts: { vercel?: string | undefined; events?: string | undefined }) {
  if (opts.vercel === undefined) {
    delete process.env.NEXT_PUBLIC_VERCEL_ENV;
    delete process.env.VERCEL_ENV;
  } else {
    process.env.NEXT_PUBLIC_VERCEL_ENV = opts.vercel;
    process.env.VERCEL_ENV = opts.vercel;
  }
  if (opts.events === undefined) delete process.env.NEXT_PUBLIC_ANALYTICS_EVENTS;
  else process.env.NEXT_PUBLIC_ANALYTICS_EVENTS = opts.events;
}

describe('analytics wrapper', { concurrency: 1 }, () => {
  const sent: { name: AnalyticsEventName; data?: AnalyticsProps }[] = [];

  beforeEach(() => {
    sent.length = 0;
    configureAnalytics({ sender: (name, data) => sent.push({ name, data }), reset: true });
    setEnv({ vercel: undefined, events: undefined });
  });

  afterEach(() => {
    if (saved.vercel === undefined) delete process.env.NEXT_PUBLIC_VERCEL_ENV;
    else process.env.NEXT_PUBLIC_VERCEL_ENV = saved.vercel;
    if (saved.vercelPriv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = saved.vercelPriv;
    if (saved.events === undefined) delete process.env.NEXT_PUBLIC_ANALYTICS_EVENTS;
    else process.env.NEXT_PUBLIC_ANALYTICS_EVENTS = saved.events;
    configureAnalytics({ sender: undefined, reset: true });
  });

  it('sends nothing outside production, including previews and local development', () => {
    setEnv({ vercel: undefined, events: '1' });
    assert.equal(allowPageViews(), false);
    assert.equal(allowCustomEvents(), false);
    assert.equal(beforeSend({ type: 'pageview', url: '/' }), null);
    track('share_create');
    assert.deepEqual(sent, []);

    setEnv({ vercel: 'preview', events: '1' });
    assert.equal(allowPageViews(), false);
    assert.equal(allowCustomEvents(), false);
    assert.equal(beforeSend({ type: 'pageview', url: '/' }), null);
    track('share_view');
    assert.deepEqual(sent, []);

    setEnv({ vercel: 'development', events: '1' });
    assert.equal(beforeSend({ type: 'pageview', url: '/' }), null);
    track('follow_train');
    assert.deepEqual(sent, []);
  });

  it('allows production page views, but keeps custom events off until the flag is 1', () => {
    setEnv({ vercel: 'production', events: undefined });
    assert.equal(allowPageViews(), true);
    assert.equal(allowCustomEvents(), false);
    const ev = { type: 'pageview' as const, url: '/s' };
    assert.equal(beforeSend(ev), ev);
    track('share_create');
    assert.deepEqual(sent, []);

    setEnv({ vercel: 'production', events: '0' });
    assert.equal(allowCustomEvents(), false);
    track('share_create');
    assert.deepEqual(sent, []);

    setEnv({ vercel: 'production', events: '1' });
    assert.equal(allowCustomEvents(), true);
    track('share_create');
    assert.deepEqual(sent, [{ name: 'share_create', data: undefined }]);
  });

  it('rejects unknown event names and free-text or extra properties', () => {
    assert.equal(sanitizeEvent('search', { kind: 'station', results: 3 })?.name, 'search');
    assert.equal(sanitizeEvent('not-a-real-event'), null);
    assert.equal(sanitizeEvent('search', { kind: 'station', results: 2, q: 'paddington' }), null);
    assert.equal(sanitizeEvent('search', { kind: 'paddington', results: 1 }), null);
    assert.equal(sanitizeEvent('train_card_open', { source: 'map', serviceId: 'ABC123' }), null);
    assert.equal(sanitizeEvent('train_card_open', { source: 'popup' }), null);
    assert.equal(sanitizeEvent('map_interact', { zoom_band: 'z0-8', zoom: 7 }), null);
    assert.equal(sanitizeEvent('share_create', { token: 'secret' }), null);
    assert.equal(sanitizeEvent('search', { kind: 'station', results: '3' }), null);
    assert.equal(sanitizeEvent('search', { kind: 'station', results: -1 }), null);
    assert.equal(sanitizeEvent('search', { kind: 'station' }), null);
  });

  it('sends only allow-listed events when the production flag is on, and drops invalid ones', () => {
    setEnv({ vercel: 'production', events: '1' });
    track('search', { kind: 'journey', results: 4 });
    track('search', { kind: 'journey', results: 4, q: 'york to london' });
    track('train_card_open', { source: 'list' });
    track('click', { label: 'free text' });
    assert.deepEqual(sent, [
      { name: 'search', data: { kind: 'journey', results: 4 } },
      { name: 'train_card_open', data: { source: 'list' } },
    ]);
  });

  it('classifies a search by match kind and result count, never by the typed words', () => {
    assert.equal(isJourneyQuery('York to London'), true);
    assert.equal(isJourneyQuery('paddington'), false);
    assert.deepEqual(classifySearch({ journey: true, stations: 0, trains: 5 }), { kind: 'journey', results: 5 });
    assert.deepEqual(classifySearch({ journey: false, stations: 2, trains: 0 }), { kind: 'station', results: 2 });
    assert.deepEqual(classifySearch({ journey: false, stations: 0, trains: 3 }), { kind: 'train', results: 3 });
    assert.deepEqual(classifySearch({ journey: false, stations: 1, trains: 2 }), { kind: 'mixed', results: 3 });
    assert.deepEqual(classifySearch({ journey: false, stations: 0, trains: 0 }), { kind: 'none', results: 0 });
  });

  it('records map interact once per visit with a coarse zoom band', () => {
    setEnv({ vercel: 'production', events: '1' });
    assert.equal(zoomBand(8.9), 'z0-8');
    assert.equal(zoomBand(9), 'z9-11');
    assert.equal(zoomBand(14.9), 'z12-14');
    assert.equal(zoomBand(15), 'z15+');
    trackMapInteract(10.2);
    trackMapInteract(14);
    trackMapUnsupported();
    trackMapUnsupported();
    assert.deepEqual(sent, [
      { name: 'map_interact', data: { zoom_band: 'z9-11' } },
      { name: 'map_unsupported', data: undefined },
    ]);
  });

  it('the footer notice is the agreed wording, and the report-only CSP allows same-origin insights', () => {
    assert.equal(ANALYTICS_NOTICE, 'Anonymous, cookie-free usage stats via Vercel Web Analytics.');
    const csp = readFileSync(join(REPO, 'apps/web/next.config.ts'), 'utf8');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src 'self'/);
    assert.doesNotMatch(csp, /script-src 'none'|connect-src 'none'/);
  });
});
