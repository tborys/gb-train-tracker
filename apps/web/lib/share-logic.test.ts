import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, SHARE_GRACE } from '@gbtt/shared';
import { instancesDepartingBetween, MOCK_PATTERNS } from '@gbtt/shared/mock';
import { mockSource, dataMode } from './source.ts';
import { createShare, resolveShare } from './share-logic.ts';

const T = Date.UTC(2026, 10, 16, 8, 0);
const p = MOCK_PATTERNS.find((x) => x.id === 'swr-bsk-down')!;
// an instance that is running at T and is not cancelled
const inst = instancesDepartingBetween(T - 30 * MIN, T - 10 * MIN, [p])[0]!;
const end = inst.calls[inst.calls.length - 1]!;
const arrivedAt = end.truthArr;
const afterArrival = arrivedAt + end.lag + MIN;

describe('share page logic (demo mode)', () => {
  it('creates a link with the token in the fragment', async () => {
    const r = await createShare(mockSource, inst.serviceId, T);
    assert.ok(r.ok);
    assert.match(r.body.token, /^demo\./);
    assert.equal(r.body.revoke_key, null);
  });

  it('live during the journey: only that train and its card', async () => {
    const r = await createShare(mockSource, inst.serviceId, T);
    assert.ok(r.ok);
    const s = await resolveShare(mockSource, r.body.token, T + 5 * MIN);
    assert.ok(s);
    assert.equal(s.service_id, inst.serviceId);
    assert.equal(s.ended_reason, null);
    assert.ok(Date.parse(s.live_until) > T);
  });

  it('after arrival: final state for the 30 min grace, then "journey has ended"', async () => {
    const r = await createShare(mockSource, inst.serviceId, T);
    assert.ok(r.ok);
    const fin = await resolveShare(mockSource, r.body.token, afterArrival);
    assert.equal(fin?.ended_reason, 'arrived');
    assert.equal(Date.parse(fin!.live_until), Math.floor(arrivedAt + SHARE_GRACE));
    assert.equal(await resolveShare(mockSource, r.body.token, arrivedAt + SHARE_GRACE + 1), null);
  });

  it('accelerated demo expiry (token option or ?demoExpiry=60s)', async () => {
    const r = await createShare(mockSource, inst.serviceId, T, '60s');
    assert.ok(r.ok);
    assert.ok(await resolveShare(mockSource, r.body.token, T + 30_000));
    assert.equal(await resolveShare(mockSource, r.body.token, T + 61_000), null);
    const plain = await createShare(mockSource, inst.serviceId, T);
    assert.ok(plain.ok);
    assert.equal(await resolveShare(mockSource, plain.body.token, T + 61_000, '60s'), null);
    assert.ok(await resolveShare(mockSource, plain.body.token, T + 61_000));
  });

  it('unknown, malformed or tampered tokens all give the same ended answer', async () => {
    for (const t of ['', 'abc', 'demo.xyz', 'demo.' + btoa('{"v":1,"demo":true,"sid":"ZZ0000:2026-11-16","iat":1}'), 42])
      assert.equal(await resolveShare(mockSource, t, T), null);
  });

  it('an alighting stop ends the journey there', async () => {
    const card = (await mockSource.card(inst.serviceId, T))!;
    const stop = card.calls.find((c, i) => i > 0 && i < card.calls.length - 1 && !c.passed && c.isPublic && !c.cancelled)!;
    const r = await createShare(mockSource, inst.serviceId, T, undefined, stop.tiploc);
    assert.ok(r.ok);
    const later = (await mockSource.card(inst.serviceId, afterArrival))!;
    const at = later.calls.find((c) => c.tiploc === stop.tiploc)!;
    const arrived = at.actArr ?? at.actDep!;
    const s = await resolveShare(mockSource, r.body.token, arrived + MIN);
    assert.equal(s?.alight_tiploc, stop.tiploc);
    assert.equal(s?.ended_reason, 'arrived');
    assert.equal(Date.parse(s!.ended_at!), Math.floor(arrived));
    assert.equal(await resolveShare(mockSource, r.body.token, arrived + SHARE_GRACE + 1), null);
    assert.equal((await createShare(mockSource, inst.serviceId, T, undefined, card.calls[0]!.tiploc)).ok, false);
  });

  it('refuses to share trains that have arrived or unknown trains', async () => {
    const r = await createShare(mockSource, inst.serviceId, afterArrival);
    assert.equal(r.ok, false);
    assert.equal((await createShare(mockSource, 'nope', T)).ok, false);
  });

  it('DATA_MODE selects the source; mock is the default', async () => {
    assert.equal(dataMode({}), 'mock');
    assert.equal(dataMode({ DATA_MODE: 'mock' }), 'mock');
    assert.equal(dataMode({ DATA_MODE: 'sqlite' }), 'sqlite');
    assert.equal(dataMode({ DATA_MODE: 'live' }), 'sqlite');
    assert.equal(dataMode({ DATA_MODE: 'supabase' }), 'supabase');
  });
});
