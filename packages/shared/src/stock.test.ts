import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plannedClass } from './stock.ts';

describe('plannedClass', () => {
  it('is the timing load when a multiple unit names its class', () => {
    assert.equal(plannedClass('EMU', '800'), '800');
    assert.equal(plannedClass('EMU', '378'), '378');
    assert.equal(plannedClass('DMU', '197'), '197');
    assert.equal(plannedClass('DMU', '69'), '69');
    assert.equal(plannedClass('DEM', '220'), '220');
    assert.equal(plannedClass('EML', '390'), '390');
  });
  it('is null for DMU letter codes, zero, four digits and missing values', () => {
    for (const tl of ['E', 'S', 'X', '0', '00', '1600', '', null, undefined]) assert.equal(plannedClass('EMU', tl), null, String(tl));
    assert.equal(plannedClass('DMU', 'E'), null);
    assert.equal(plannedClass(null, '800'), null);
    assert.equal(plannedClass(undefined, '800'), null);
  });
  it('is null for locomotive hauled trains, whose timing load is a weight in tonnes', () => {
    assert.equal(plannedClass('D', '600'), null);
    assert.equal(plannedClass('E', '331'), null);
    assert.equal(plannedClass('ED', '800'), null);
    assert.equal(plannedClass('HST', '253'), null);
  });
});
