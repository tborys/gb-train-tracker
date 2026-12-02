import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, type CallView, type ServiceCard } from '@gbtt/shared';
import {
  alightOptions,
  demoShareApi,
  finalNote,
  forgetShare,
  nextCheckIn,
  rememberShare,
  ShareError,
  sharesFor,
  shareApi,
  supabaseShareApi,
  viewState,
  watchShareToken,
  type ShareRecord,
} from './share-client.ts';
import { shareConfig } from './share-config.ts';

const TOKEN = 'q3Jx0Hn4H2l8xC4mF6wZQ7d9pT1sVbN5kR0yLeU_a-c';
const REVOKE = 'Zr9wq1Xk3mN7bV5cT2yH8gF4dS6aP0oI_uE-jLkQwRt';
const T = Date.UTC(2026, 10, 17, 17, 0);

interface Seen {
  url: string;
  init: RequestInit;
}

/** A fake PostgREST: answers each RPC by name from `replies`. */
function fakeFetch(replies: Record<string, { status?: number; body: unknown }>, seen: Seen[] = []) {
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const fn = url.split('/').pop()!;
    const r = replies[fn] ?? { status: 404, body: { message: 'no route' } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, seen };
}

const live = { service_id: 'W12345:2026-11-17', alight_tiploc: null, live_until: new Date(T + 3 * 60 * MIN).toISOString(), ended_at: null, ended_reason: null };

describe('share client, Supabase mode', () => {
  it('create_share: posts the service and stop to PostgREST with the anon key and builds /s#<token>', async () => {
    const { f, seen } = fakeFetch({ create_share: { body: { token: TOKEN, revoke_key: REVOKE, hard_expires_at: '2026-11-17T20:00:00+00:00' } } });
    const s = await supabaseShareApi('https://x.supabase.co/', 'anon-key', f).create('W12345:2026-11-17', 'STAINES');
    assert.deepEqual(s, { token: TOKEN, revokeKey: REVOKE, hardExpiresAt: Date.UTC(2026, 10, 17, 20), path: `/s#${TOKEN}` });
    assert.equal(seen[0]!.url, 'https://x.supabase.co/rest/v1/rpc/create_share');
    assert.equal(seen[0]!.init.method, 'POST');
    assert.equal((seen[0]!.init.headers as Record<string, string>).apikey, 'anon-key');
    assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), { service_id: 'W12345:2026-11-17', alight_tiploc: 'STAINES' });
  });

  it('busy and refused errors become the messages the user sees', async () => {
    const busy = fakeFetch({ create_share: { status: 503, body: { code: '53400', message: 'share: sharing is busy, try later' } } });
    await assert.rejects(supabaseShareApi('https://x', 'k', busy.f).create('S'), (e: unknown) => e instanceof ShareError && e.kind === 'busy' && e.message === 'Sharing is busy, try later.');
    const done = fakeFetch({ create_share: { status: 400, body: { code: '22023', message: 'share: service is terminated' } } });
    await assert.rejects(supabaseShareApi('https://x', 'k', done.f).create('S'), (e: unknown) => e instanceof ShareError && e.kind === 'not-shareable');
    const down = fakeFetch({ create_share: { status: 500, body: null } });
    await assert.rejects(supabaseShareApi('https://x', 'k', down.f).create('S'), (e: unknown) => e instanceof ShareError && e.kind === 'failed');
  });

  it('resolve_share: live, grace (final state) and ended', async () => {
    const one = async (body: unknown) => supabaseShareApi('https://x', 'k', fakeFetch({ resolve_share: { body } }).f).resolve(TOKEN);

    const l = await one(live);
    assert.equal(viewState(l, T).state, 'live');

    const grace = await one({ ...live, alight_tiploc: 'STAINES', live_until: new Date(T + 20 * MIN).toISOString(), ended_at: new Date(T - 10 * MIN).toISOString(), ended_reason: 'arrived' });
    const v = viewState(grace, T);
    assert.equal(v.state, 'final');
    assert.equal(v.state === 'final' && v.record.endedReason, 'arrived');
    assert.equal(v.state === 'final' && v.record.endedAt, T - 10 * MIN);
    // past live_until on the client clock, even before the next check
    assert.equal(viewState(grace, T + 20 * MIN).state, 'ended');

    assert.equal(await one(null), null);
    assert.equal(viewState(null, T).state, 'ended');
  });

  it('revoke_share: sends the token and revoke key in the body', async () => {
    const { f, seen } = fakeFetch({ revoke_share: { body: true } });
    assert.equal(await supabaseShareApi('https://x', 'k', f).revoke(TOKEN, REVOKE), true);
    assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), { token: TOKEN, revoke_key: REVOKE });
  });

  it('no request URL contains the token or the revoke key, and none sends a referrer', async () => {
    const all: Seen[] = [];
    const replies = {
      create_share: { body: { token: TOKEN, revoke_key: REVOKE, hard_expires_at: live.live_until } },
      resolve_share: { body: live },
      revoke_share: { body: true },
      share: { body: { token: TOKEN, revoke_key: null, hard_expires_at: live.live_until } },
      resolve: { body: live },
    };
    for (const api of [supabaseShareApi('https://x.supabase.co', 'k', fakeFetch(replies, all).f), demoShareApi(fakeFetch(replies, all).f)]) {
      await api.create('W12345:2026-11-17');
      await api.resolve(TOKEN);
      await api.revoke(TOKEN, REVOKE);
    }
    assert.ok(all.length >= 5);
    for (const s of all) {
      assert.ok(!s.url.includes(TOKEN) && !s.url.includes(REVOKE), s.url);
      assert.equal(s.init.referrerPolicy, 'no-referrer');
    }
    assert.ok(all.some((s) => String(s.init.body).includes(TOKEN)));
  });
});

describe('share client, demo mode', () => {
  it('uses the demo routes and has no revoke key', async () => {
    const { f, seen } = fakeFetch({ share: { body: { token: 'demo.abc', revoke_key: null, hard_expires_at: live.live_until } }, resolve: { body: null } });
    const api = demoShareApi(f);
    const s = await api.create('X', 'YORK', '60s');
    assert.equal(s.revokeKey, null);
    assert.equal(s.path, '/s#demo.abc');
    assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), { serviceId: 'X', alightTiploc: 'YORK', demoExpiry: '60s' });
    assert.equal(await api.resolve('demo.abc'), null);
    assert.equal(seen[1]!.url, '/api/share/resolve');
  });

  it('a refusal from the demo route reads as not shareable', async () => {
    const { f } = fakeFetch({ share: { status: 409, body: { error: 'Only trains that are about to run or running can be shared.' } } });
    await assert.rejects(demoShareApi(f).create('X'), (e: unknown) => e instanceof ShareError && e.kind === 'not-shareable');
  });

  it('the mode decides the client; local SQLite has no sharing', () => {
    assert.equal(shareApi({ mode: 'off' }), null);
    assert.deepEqual(shareConfig({}), { mode: 'mock' });
    assert.deepEqual(shareConfig({ DATA_MODE: 'sqlite' }), { mode: 'off' });
    assert.deepEqual(shareConfig({ DATA_MODE: 'supabase' }), { mode: 'off' });
    assert.deepEqual(shareConfig({ DATA_MODE: 'supabase', NEXT_PUBLIC_SUPABASE_URL: 'https://x', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'k' }), { mode: 'supabase', url: 'https://x', anonKey: 'k' });
  });
});

describe('viewer timing and text', () => {
  const rec = (over: Partial<ShareRecord> = {}): ShareRecord => ({ serviceId: 'S', alightTiploc: null, liveUntil: T + 3 * 60 * MIN, endedAt: null, endedReason: null, ...over });

  it('re-checks every 60 s, and just after live_until when that comes first', () => {
    assert.equal(nextCheckIn(rec(), T), 60_000);
    assert.equal(nextCheckIn(rec({ liveUntil: T + 20_000 }), T), 20_500);
    assert.equal(nextCheckIn(rec({ liveUntil: T - 5000 }), T), 1000);
  });

  const call = (tiploc: string, name: string, over: Partial<CallView> = {}): CallView => ({ tiploc, name, isPublic: true, cancelled: false, passed: false, ...over });
  const card = (over: Partial<ServiceCard> = {}): ServiceCard =>
    ({
      serviceId: 'S',
      headcode: '2C45',
      operator: 'South Western Railway',
      origin: { tiploc: 'WATRLMN', name: 'London Waterloo' },
      destination: { tiploc: 'READING', name: 'Reading' },
      status: 'running',
      delayMin: 0,
      calls: [
        call('WATRLMN', 'London Waterloo', { passed: true, actDep: T - 40 * MIN }),
        call('CLPHMJC', 'Clapham Junction', { passed: true, actArr: T - 33 * MIN, actDep: T - 32 * MIN }),
        call('STAINES', 'Staines', { schedArr: T }),
        call('SUNNGDL', 'Sunningdale', { cancelled: true }),
        call('COLWICH', 'Colwich Junction', { isPublic: false }),
        call('BRACKNL', 'Bracknell'),
        call('READING', 'Reading'),
      ],
      position: null,
      destSchedArr: T + 40 * MIN,
      demo: false,
      ...over,
    }) as ServiceCard;

  it('final-state lines: arrived at the alighting stop, terminated, cancelled', () => {
    assert.equal(finalNote('arrived', card(), { alightTiploc: 'STAINES', endedAt: Date.UTC(2026, 10, 17, 17, 42) }), 'Arrived at Staines 17:42');
    assert.equal(finalNote('arrived', card(), { alightTiploc: null, endedAt: null }), 'Arrived at Reading');
    assert.equal(finalNote('terminated', card({ cancelledAt: { tiploc: 'YORK', name: 'York' } }), { alightTiploc: null, endedAt: null }), 'Terminated at York');
    assert.equal(finalNote('terminated', card(), { alightTiploc: null, endedAt: null }), 'Terminated at Clapham Junction');
    assert.equal(finalNote('cancelled', card(), { alightTiploc: null, endedAt: null }), 'Cancelled');
  });

  it('"I get off at" lists later public calls that are not cancelled, without the destination', () => {
    assert.deepEqual(alightOptions(card()).map((c) => c.name), ['Staines', 'Bracknell']);
  });
});

describe('shares this browser created', () => {
  function memory() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  }

  it('remembers the revoke key per share, forgets it on stop, and drops expired ones', () => {
    const store = memory();
    rememberShare(store, { token: 'a', revokeKey: 'ra', serviceId: 'S', expiresAt: T + MIN }, T);
    rememberShare(store, { token: 'b', revokeKey: 'rb', serviceId: 'S', alightName: 'Staines', expiresAt: T + 60 * MIN }, T);
    rememberShare(store, { token: 'c', revokeKey: 'rc', serviceId: 'OTHER', expiresAt: T + 60 * MIN }, T);
    assert.deepEqual(sharesFor(store, 'S', T).map((s) => s.token), ['a', 'b']);
    assert.deepEqual(sharesFor(store, 'S', T + 2 * MIN).map((s) => s.token), ['b']);
    forgetShare(store, 'b');
    assert.deepEqual(sharesFor(store, 'S', T).map((s) => s.token), ['a']);
  });

  it('survives a corrupt store', () => {
    const store = memory();
    store.setItem('gbtt.shares', '{not json');
    assert.deepEqual(sharesFor(store, 'S', T), []);
  });
});

describe('watchShareToken', () => {
  function fakeWindow(hash: string) {
    const target = new EventTarget();
    return Object.assign(target, { location: { hash } });
  }

  it('reports the current token, then each new one on hashchange, and stops after unsubscribe', () => {
    const win = fakeWindow(`#${TOKEN}`);
    const seen: string[] = [];
    const stop = watchShareToken(win, (t) => seen.push(t));
    assert.deepEqual(seen, [TOKEN]);
    win.location.hash = '#second-token';
    win.dispatchEvent(new Event('hashchange'));
    win.dispatchEvent(new Event('hashchange')); // same fragment again: nothing new
    assert.deepEqual(seen, [TOKEN, 'second-token']);
    stop();
    win.location.hash = '#third';
    win.dispatchEvent(new Event('hashchange'));
    assert.deepEqual(seen, [TOKEN, 'second-token']);
  });

  it('an empty fragment is an empty token (the ended page)', () => {
    const seen: string[] = [];
    watchShareToken(fakeWindow(''), (t) => seen.push(t));
    assert.deepEqual(seen, ['']);
  });
});
