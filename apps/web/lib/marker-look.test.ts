import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { carLength, KIND_STYLE, LAYER, levelWeights, markerKind, pulseRing } from './marker-look.ts';

describe('marker look', () => {
  it('live, estimated and stale differ by shape and line, not only colour', () => {
    assert.equal(markerKind({ label: 'live', state: 'normal' }), 'live');
    assert.equal(markerKind({ label: 'estimated', state: 'normal' }), 'estimated');
    assert.equal(markerKind({ label: 'live', state: 'faded' }), 'stale');
    const { live, estimated, stale } = KIND_STYLE;
    assert.notEqual(live.fill, estimated.fill, 'live is filled, estimated hollow');
    assert.deepEqual([live.trail, estimated.trail, stale.trail], ['solid', 'dotted', 'none']);
    assert.ok(stale.dash.length > 0 && live.dash.length === 0);
  });

  it('live trains draw above estimated ones, stale ones at the bottom', () => {
    assert.ok(LAYER.stale < LAYER.estimated && LAYER.estimated < LAYER.live);
  });

  it('national: dot with a heading tick and no trail', () => {
    assert.deepEqual(levelWeights(6), { dot: 1, tick: 1, trail: 0, train: 0, label: 0, glow: 0 });
  });

  it('zoom 10: dot with a trail', () => {
    const w = levelWeights(10.5);
    assert.equal(w.trail, 1);
    assert.equal(w.tick, 0);
    assert.equal(w.train, 0);
  });

  it('close in: the train with its headcode', () => {
    assert.deepEqual(levelWeights(13.5), { dot: 0, tick: 0, trail: 0, train: 1, label: 1, glow: 1 });
  });

  it('forms cross-fade instead of popping as the zoom changes', () => {
    for (let z = 5; z <= 15; z += 0.05) {
      const a = levelWeights(z), b = levelWeights(z + 0.05);
      for (const k of ['dot', 'tick', 'trail', 'train', 'glow'] as const) assert.ok(Math.abs(a[k] - b[k]) < 0.1, `${k} jumps at zoom ${z.toFixed(2)}`);
    }
    const mid = levelWeights(12);
    assert.ok(mid.dot > 0.3 && mid.train > 0.3, 'dot and train both partly drawn mid-fade');
  });

  it('cars are true to scale when that is legible, and never tiny', () => {
    assert.equal(carLength(12), 10);
    assert.equal(carLength(1), 20);
    assert.equal(carLength(0.2), 24);
  });

  it('a live report sends out one short ring, none under reduced motion', () => {
    const start = pulseRing(0, 4, false)!;
    const later = pulseRing(600, 4, false)!;
    assert.ok(later.radius > start.radius && later.alpha < start.alpha);
    assert.equal(pulseRing(1000, 4, false), null);
    assert.equal(pulseRing(100, 4, true), null);
  });
});
