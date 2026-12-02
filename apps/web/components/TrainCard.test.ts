import '../../../tests/support/tsx.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ATTRIBUTION } from '@gbtt/shared';
import { FIXTURES, T, type FixtureName } from './card-fixtures.ts';

const { default: TrainCard } = await import('./TrainCard.tsx');

const html = (name: FixtureName) => renderToStaticMarkup(createElement(TrainCard, { card: FIXTURES[name], now: T }));
/** Visible text, tags dropped and whitespace squeezed, so assertions read like the card. */
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
/** Text of the first element carrying `cls`. */
function part(markup: string, cls: string): string {
  const m = new RegExp(`<(\\w+)[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`).exec(markup);
  assert.ok(m, `no .${cls}`);
  const tag = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, 'g');
  tag.lastIndex = m.index;
  let depth = 0;
  for (let t = tag.exec(markup); t; t = tag.exec(markup)) {
    depth += t[1] ? -1 : 1;
    if (depth === 0) return text(markup.slice(m.index, t.index));
  }
  throw new Error(`.${cls} not closed`);
}

describe('train card on Network Rail data (M2-AC3)', () => {
  it('on time: headcode, service type, operator, both ends with times, progress, platform, position and freshness', () => {
    const m = html('onTime');
    assert.match(part(m, 'headcode'), /^2G40$/);
    assert.equal(part(m, 'operator'), 'South Western Railway');
    assert.equal(part(m, 'service-type'), 'Ordinary passenger');
    const ends = part(m, 'endpoints');
    assert.match(ends, /From London Waterloo 16:40/);
    assert.match(ends, /To Guildford 17:15/);
    assert.match(part(m, 'badges'), /Running.*On time.*Live/);
    assert.match(part(m, 'progress'), /Next stop York · 3 of 5 stops departed/);
    assert.match(m, /aria-current="step"[^>]*>.*?York/);
    assert.match(text(m), /Plat 1/);
    assert.match(part(m, 'where'), /Leaving Surbiton.*last report just now/);
    assert.ok(text(m).includes(ATTRIBUTION.timesNote));
    assert.doesNotMatch(m, /<s\b/, 'nothing struck through when on time');
  });

  it('late: delay badge, scheduled struck through next to the expected time, estimated with its age', () => {
    const m = html('late');
    assert.match(part(m, 'badges'), /7 min late/);
    assert.match(m, /class="badge late"/);
    assert.match(part(m, 'endpoints'), /To Guildford 17:15 17:22 exp/);
    assert.match(m, /<s aria-label="scheduled 17:15">17:15<\/s>/);
    assert.match(part(m, 'badges'), /Estimated/);
    assert.match(part(m, 'where'), /Between Clapham Junction and Surbiton.*last report 4 min ago/);
  });

  it('cancelled: says so in words, every stop struck through, no progress line', () => {
    const m = html('cancelled');
    assert.match(part(m, 'badges'), /✕ Cancelled/);
    assert.match(part(m, 'state-detail'), /does not run/);
    assert.equal((m.match(/class="call +cancelled/g) ?? []).length, 5);
    assert.doesNotMatch(m, /class="progress/);
    assert.doesNotMatch(m, /Running/);
  });

  it('part cancelled, still on its way: running to the stop it is cut short at, with progress and position', () => {
    const m = html('partCancelledRunning');
    assert.match(part(m, 'badges'), /✕ Part cancelled.*12 min late.*Estimated/);
    assert.equal(part(m, 'state-detail'), 'Runs only as far as York. It does not run on to Guildford.');
    assert.match(part(m, 'progress'), /Next stop York/);
    assert.match(part(m, 'where'), /Between Surbiton and York/);
  });

  it('part cancelled, ended: terminated where it was cut short, and only the stops after it are cancelled', () => {
    const m = html('partCancelled');
    assert.match(part(m, 'badges'), /✕ Part cancelled/);
    assert.equal(part(m, 'state-detail'), 'Terminated at York. It did not run on to Guildford.');
    assert.doesNotMatch(m, /Arrived/);
    assert.match(part(m, 'endpoints'), /To Guildford 17:15 Cancelled/);
    const cancelled = [...m.matchAll(/<li class="call[^"]*cancelled[^"]*"[^>]*>.*?call-name">([^<]+)/g)].map((x) => x[1]);
    assert.deepEqual(cancelled, ['Guildford']);
  });

  it('change of origin counts as part cancelled', () => {
    const card = { ...FIXTURES.onTime, calls: FIXTURES.onTime.calls.map((c, i) => (i === 0 ? { ...c, cancelled: true } : c)) };
    const m = renderToStaticMarkup(createElement(TrainCard, { card, now: T }));
    assert.match(part(m, 'state-detail'), /Starts from Clapham Junction instead of London Waterloo/);
  });

  it('scheduled (not yet activated): timetable times only, no delay or freshness', () => {
    const m = html('scheduled');
    assert.equal(part(m, 'service-type'), 'Express passenger');
    assert.match(part(m, 'badges'), /Not yet running/);
    assert.match(part(m, 'state-detail'), /Not yet activated by Network Rail/);
    assert.match(part(m, 'endpoints'), /From London Waterloo 17:20/);
    assert.doesNotMatch(part(m, 'badges'), /late|On time|Live|Estimated/);
    assert.doesNotMatch(m, /class="where/);
  });

  it('every status badge carries text, and state badges an icon shape too (M2-AC19)', () => {
    for (const name of Object.keys(FIXTURES) as FixtureName[]) {
      const m = html(name);
      for (const b of m.matchAll(/<span class="badge[^"]*">(.*?)<\/span>(?=<span class="badge|<\/div>)/g)) {
        assert.ok(text(b[1]!).replace(/[^A-Za-z0-9]/g, '').length > 0, `${name}: badge without text: ${b[0]}`);
      }
      assert.match(m, /class="badge state-[a-z-]+"><span aria-hidden="true">[^<\sA-Za-z]+ <\/span>/, `${name}: state badge icon`);
    }
  });
});

describe('train card on Darwin data (M3-AC2, M3-AC3)', () => {
  it('Darwin forecasts replace scheduled + delay, a moved platform says so, "Delayed" has no time, and the reason shows', () => {
    const m = html('darwinLate');
    assert.match(part(m, 'badges'), /6 min late/);
    const surbiton = [...m.matchAll(/<li class="call[^"]*"[^>]*>(.*?)<\/li>/g)].map((x) => text(x[1]!));
    assert.match(surbiton[2]!, /^Surbiton .*16:55 16:59 exp$/, 'Darwin estimate, not 16:55 + 6');
    assert.match(surbiton[3]!, /York.*Plat 4 \(changed from 1\)/);
    assert.match(m, /class="plat plat-changed"/);
    assert.match(part(m, 'endpoints'), /To Guildford 17:15 Delayed/);
    assert.equal(part(m, 'reason'), 'This train has been delayed by a fault with the signalling system');
    assert.ok(text(m).includes(ATTRIBUTION.darwinTimesNote));
    assert.ok(!text(m).includes(ATTRIBUTION.timesNote), 'the estimate note gives way to the Darwin one');
  });

  it('every stop cancelled by Darwin reads as a cancelled train, with the reason', () => {
    const m = html('darwinCancelled');
    assert.match(part(m, 'badges'), /✕ Cancelled/);
    assert.match(part(m, 'state-detail'), /does not run/);
    assert.equal(part(m, 'reason'), 'This train has been cancelled because of a shortage of train crew');
  });

  it('Darwin cancelling the last stops (TRUST silent) reads as part cancelled', () => {
    const card = { ...FIXTURES.onTime, darwin: true, calls: FIXTURES.onTime.calls.map((c, i) => (i >= 3 ? { ...c, cancelled: true } : c)) };
    const m = renderToStaticMarkup(createElement(TrainCard, { card, now: T }));
    assert.equal(part(m, 'state-detail'), 'Runs only as far as Surbiton. It does not run on to Guildford.');
  });

  it('no reason when the reference data has no text for the code, and none on an on-time train', () => {
    assert.doesNotMatch(html('onTime'), /class="reason/);
    const card = { ...FIXTURES.onTime, lateReason: 'This train has been delayed by a late running train' };
    assert.doesNotMatch(renderToStaticMarkup(createElement(TrainCard, { card, now: T })), /class="reason/, 'on time: a stale late reason is not shown');
  });
});

describe('train card in a share with an alighting stop', () => {
  const shared = (name: FixtureName, alightTiploc: string | null) =>
    renderToStaticMarkup(createElement(TrainCard, { card: FIXTURES[name], now: T, alightTiploc }));

  it('the journey ends at the stop the sharer gets off at: "To" row, a clear line, and the train goes on', () => {
    const m = shared('late', 'SURBITN');
    assert.match(part(m, 'endpoints'), /To Surbiton 16:55 17:02 exp/);
    assert.doesNotMatch(part(m, 'endpoints'), /Guildford/);
    assert.equal(part(m, 'alight-note'), 'Getting off at Surbiton, expected 17:02. The train goes on to Guildford.');
  });

  it('highlights the alighting stop and dims the stops after it', () => {
    const m = shared('onTime', 'YORK');
    assert.match(m, /class="call[^"]*\balight\b[^"]*"[^>]*>.*?York.*?Getting off/);
    assert.equal((m.match(/class="call[^"]*\bafter-alight\b/g) ?? []).length, 1);
    assert.match(m, /class="call[^"]*\bafter-alight\b[^"]*"[^>]*>.*?Guildford/);
    assert.equal(part(m, 'alight-note'), 'Getting off at York, expected 17:05. The train goes on to Guildford.');
  });

  it('Darwin "Delayed" with no estimate says so instead of a time', () => {
    const card = { ...FIXTURES.onTime, darwin: true, calls: FIXTURES.onTime.calls.map((c, i) => (i === 3 ? { ...c, expArr: undefined, delayed: true } : c)) };
    const m = renderToStaticMarkup(createElement(TrainCard, { card, now: T, alightTiploc: 'YORK' }));
    assert.equal(part(m, 'alight-note'), 'Getting off at York, delayed. The train goes on to Guildford.');
  });

  it('without an alighting stop, or with one not on the route, the card is unchanged', () => {
    const plain = html('onTime');
    assert.equal(shared('onTime', null), plain);
    assert.equal(shared('onTime', 'NOWHERE'), plain);
  });
});
