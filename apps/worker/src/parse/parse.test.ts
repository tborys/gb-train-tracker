/** M1-AC5: parsers over hand-written fixtures (documented formats), one malformed message per type. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isHeadcode, parseTdBody } from './td.ts';
import { headcodeFromTrainId, parseTrustBody } from './trust.ts';
import { trustToUtc, utcToTrust } from './trust-time.ts';

const fx = (f: string) => readFileSync(new URL(`../../fixtures/${f}`, import.meta.url), 'utf8');

describe('TD parser', () => {
  const [good, bad] = JSON.parse(fx('td-messages.json')) as unknown[][];
  it('parses CA, CB, CC and CT; ignores S-class', () => {
    const r = parseTdBody(JSON.stringify(good));
    assert.deepEqual(r.events.map((e) => e.type), ['CA', 'CB', 'CC', 'CT']);
    assert.equal(r.ignored, 2);
    assert.equal(r.malformed, 0);
    assert.deepEqual(r.events[0], { type: 'CA', area: 'WK', from: '0461', to: '0463', descr: '2D10', time: 1794816000000 });
  });
  it('counts and skips one malformed message of each type without throwing', () => {
    const r = parseTdBody(JSON.stringify(bad));
    assert.equal(r.events.length, 0);
    assert.equal(r.malformed, 4);
  });
  it('survives a body that is not JSON', () => {
    assert.deepEqual(parseTdBody('{oops'), { events: [], malformed: 1, ignored: 0 });
  });
  it('recognises headcode-like descriptions', () => {
    assert.ok(isHeadcode('2D10'));
    for (const d of ['0000', '****', 'ABCD', '12AB']) assert.ok(!isHeadcode(d), d);
  });
});

describe('TRUST parser', () => {
  const all = JSON.parse(fx('trust-messages.json')) as unknown[];
  const r = parseTrustBody(JSON.stringify(all));
  it('parses 0001, 0002, 0003, 0005, 0006, 0007 and 0008 into typed events', () => {
    assert.deepEqual(r.events.map((e) => e.type), [
      'activation',
      'cancellation',
      'movement',
      'reinstatement',
      'change_of_origin',
      'change_of_identity',
      'change_of_location',
    ]);
    const act = r.events[0]!;
    assert.equal(act.type, 'activation');
    if (act.type === 'activation') {
      assert.equal(act.trainUid, 'C10001');
      assert.equal(act.scheduleStartDate, '2026-05-17');
      assert.equal(act.originStanox, '87701');
      assert.equal(act.originDep, 1794816000000); // November: local == UTC
    }
    const mv = r.events[2]!;
    assert.equal(mv.type, 'movement');
    if (mv.type === 'movement') {
      assert.equal(mv.eventType, 'DEPARTURE');
      assert.equal(mv.platform, '5');
      assert.equal(mv.variationMin, 1);
      assert.equal(mv.terminated, false);
      assert.equal(mv.nextReportStanox, '87708');
    }
  });
  it('ignores 0004 and counts one malformed message per type plus junk', () => {
    assert.equal(r.ignored, 1);
    assert.equal(r.malformed, 8);
  });
  it('extracts the headcode from a train id', () => {
    assert.equal(headcodeFromTrainId('872D10MV16'), '2D10');
  });
});

describe('TRUST local timestamps', () => {
  it('shifts BST timestamps by one hour and leaves GMT ones alone', () => {
    const summerLocal = Date.UTC(2026, 6, 1, 9, 0); // 09:00 BST encoded as if UTC
    assert.equal(trustToUtc(summerLocal, true), Date.UTC(2026, 6, 1, 8, 0));
    const winter = Date.UTC(2026, 10, 16, 9, 0);
    assert.equal(trustToUtc(winter, true), winter);
    assert.equal(utcToTrust(Date.UTC(2026, 6, 1, 8, 0), true), summerLocal);
    assert.equal(trustToUtc(summerLocal, false), summerLocal);
  });
});
