import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimate } from './realtime-estimate.ts';

describe('Realtime message estimate', () => {
  it('Presence grows with viewers squared; without it the cost is linear and Presence is gone', () => {
    const [a, b] = [estimate(10), estimate(100)];
    assert.equal(a.after, a.pos);
    assert.equal(b.after, b.pos);
    // ten times the viewers: Presence about a hundred times, the rest at most ten times
    assert.ok(b.presence / a.presence > 80, `${b.presence / a.presence}`);
    assert.ok(b.after / a.after <= 10, `${b.after / a.after}`);
  });

  it('known values for 10, 100 and 500 viewers (500 capped at 200 connections)', () => {
    assert.deepEqual(
      [10, 100, 500].map((v) => {
        const e = estimate(v);
        return [e.connected, e.presence, e.pos, e.before, e.after];
      }),
      [
        [10, 7_200, 54_000, 61_200, 54_000],
        [100, 612_000, 388_800, 1_000_800, 388_800],
        [200, 2_424_000, 712_800, 3_136_800, 712_800],
      ],
    );
  });
});
