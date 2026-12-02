import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canShare, decodeDemoToken, encodeDemoToken, hardExpiry, parseDemoExpiry, resolveShareState, SHARE_GRACE } from './share.ts';
import { HOUR, MIN } from './time.ts';

const T0 = Date.UTC(2026, 10, 16, 8, 0);

describe('demo share tokens', () => {
  it('round-trips and carries no secret, only id + times', () => {
    const t = encodeDemoToken({ sid: 'W10123:2026-11-16', iat: T0 });
    assert.match(t, /^demo\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeDemoToken(t), { v: 1, demo: true, sid: 'W10123:2026-11-16', iat: T0 });
    const withExpiry = decodeDemoToken(encodeDemoToken({ sid: 'W10123:2026-11-16', iat: T0, dx: 60_000 }));
    assert.equal(withExpiry?.dx, 60_000);
  });
  it('rejects garbage, wrong prefix and bad ids', () => {
    assert.equal(decodeDemoToken('nope'), null);
    assert.equal(decodeDemoToken('demo.!!!'), null);
    assert.equal(decodeDemoToken('demo.' + btoa('{"v":1,"demo":true,"sid":"../etc","iat":1}')), null);
    assert.equal(decodeDemoToken('real.' + 'a'.repeat(43)), null);
  });
  it('parses demo expiry values', () => {
    assert.equal(parseDemoExpiry('60s'), 60_000);
    assert.equal(parseDemoExpiry('5m'), 5 * MIN);
    assert.equal(parseDemoExpiry('90'), 90_000);
    assert.equal(parseDemoExpiry('0s'), null);
    assert.equal(parseDemoExpiry('48h'), null);
    assert.equal(parseDemoExpiry('abc'), null);
  });
});

describe('share expiry rules (Q1 30 min grace, Q2 hard cap)', () => {
  const card = { destSchedArr: T0 + 2 * HOUR };
  it('is live while the journey runs', () => {
    assert.deepEqual(resolveShareState(card, T0, T0 + HOUR), { state: 'live', liveUntil: hardExpiry(card.destSchedArr, T0) });
  });
  it('shows the final state for 30 min after arrival, then ends', () => {
    const arrived = { ...card, endedAt: T0 + 2 * HOUR, endedReason: 'arrived' as const };
    const s = resolveShareState(arrived, T0, T0 + 2 * HOUR + 29 * MIN);
    assert.equal(s.state, 'final');
    assert.equal(resolveShareState(arrived, T0, T0 + 2 * HOUR + SHARE_GRACE).state, 'ended');
  });
  it('cancellation also gets the grace window', () => {
    const c = { ...card, endedAt: T0 + 30 * MIN, endedReason: 'cancelled' as const };
    assert.equal(resolveShareState(c, T0, T0 + 40 * MIN).state, 'final');
    assert.equal(resolveShareState(c, T0, T0 + 61 * MIN).state, 'ended');
  });
  it('hard maximum: scheduled arrival + 3 h, or 24 h after creation', () => {
    assert.equal(hardExpiry(T0 + HOUR, T0), T0 + 4 * HOUR);
    assert.equal(hardExpiry(T0 + 30 * HOUR, T0), T0 + 24 * HOUR);
    assert.equal(resolveShareState(card, T0, T0 + 5 * HOUR + 1).state, 'ended'); // no feed events at all
  });
  it('accelerated demo expiry ends the link early', () => {
    assert.equal(resolveShareState(card, T0, T0 + 59_000, 60_000).state, 'live');
    assert.equal(resolveShareState(card, T0, T0 + 60_000, 60_000).state, 'ended');
  });
  it('only activated or running trains can be shared', () => {
    assert.ok(canShare({ status: 'running' }));
    assert.ok(canShare({ status: 'activated' }));
    assert.ok(!canShare({ status: 'terminated' }));
    assert.ok(!canShare({ status: 'cancelled' }));
  });
});
