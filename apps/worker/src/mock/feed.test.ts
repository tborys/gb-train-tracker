/** Mock mode end to end: generated raw messages -> real parsers/processor/matcher -> positions. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { distanceM, MIN } from '@gbtt/shared';
import { mockSnapshot } from '@gbtt/shared/mock';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import { MockFeed } from './feed.ts';
import { parseTdBody } from '../parse/td.ts';
import { parseTrustBody } from '../parse/trust.ts';
import { parseVstp } from '../schedule/vstp.ts';

const T = Date.UTC(2026, 10, 16, 8, 0);

function run(until: number) {
  const db = openDb(':memory:');
  const feed = new MockFeed();
  feed.seedReference(db);
  const p = new Pipeline(db);
  const msgs = feed.messagesBetween(until - 8 * 60 * MIN, until, true);
  for (const m of msgs) p.handle(m.topic, m.body, m.at);
  return { db, p, feed, msgs, tick: p.tick(until) };
}

describe('mock feed', () => {
  const { p, msgs, tick, db } = run(T);

  it('generates well-formed messages for all three topics', () => {
    const topics = new Set(msgs.map((m) => m.topic));
    assert.deepEqual([...topics].sort(), ['TD_ALL_SIG_AREA', 'TRAIN_MVT_ALL_TOC', 'VSTP_ALL']);
    for (const m of msgs.slice(0, 400)) {
      if (m.topic === 'TD_ALL_SIG_AREA') assert.equal(parseTdBody(m.body).malformed, 0);
      if (m.topic === 'TRAIN_MVT_ALL_TOC') assert.equal(parseTrustBody(m.body).malformed, 0);
      if (m.topic === 'VSTP_ALL') assert.notEqual(parseVstp(m.body), null);
    }
  });

  it('every activation resolves (VSTP merged first) and nothing is malformed', () => {
    const m = p.metrics.snapshot();
    assert.ok((m['trust.activations'] ?? 0) > 100);
    assert.equal(m['trust.activation_resolved'], m['trust.activations']);
    assert.equal(m['trust.malformed'] ?? 0, 0);
    assert.equal(m['td.malformed'] ?? 0, 0);
    assert.equal(m['trust.movement_off_schedule'] ?? 0, 0);
  });

  it('TD steps in the pilot area match without ambiguity or false matches', () => {
    const m = p.metrics.snapshot();
    assert.ok((m['td.headcode_steps'] ?? 0) > 100);
    assert.equal(m['td.ambiguous'] ?? 0, 0);
    assert.equal(m['td.check_false'] ?? 0, 0);
    assert.ok((m['td.check_confirmed'] ?? 0) > 0);
    const stats = p.stats(tick.rows);
    assert.ok(stats.td_match_pct! >= 90, `match ${stats.td_match_pct}%`);
  });

  it('positions agree with the stateless demo engine used by the web app', () => {
    const web = new Map(mockSnapshot(T).trains.map((t) => [t.serviceId, t]));
    assert.ok(tick.rows.length >= 50, `${tick.rows.length} positioned`);
    let close = 0;
    for (const r of tick.rows) {
      const w = web.get(r.serviceId);
      if (w && distanceM(r, w) < 3000) close++;
    }
    // same timetable and reports; TD placement differs (SMART location vs berth fraction)
    assert.ok(close / tick.rows.length > 0.8, `${close}/${tick.rows.length} within 3 km`);
    assert.ok(tick.rows.some((r) => r.method === 'td_berth'));
    assert.ok(tick.rows.some((r) => r.method === 'trust_interp'));
  });

  it('records cancellations in the local store', () => {
    const n = (db.prepare("SELECT count(*) AS n FROM service WHERE status = 'cancelled'").get() as { n: number }).n;
    assert.ok(n >= 1);
  });

  it('is deterministic', () => {
    const again = run(T);
    assert.deepEqual(again.tick.rows, tick.rows);
  });
});

describe('mock reference seeding', () => {
  it('refuses to wipe a database that holds real reference data', () => {
    const db = openDb(':memory:');
    const loc = db.prepare("INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station, coord_source) VALUES (?, ?, NULL, ?, 51.5, -0.1, 0, ?)");
    loc.run('REAL1', '11111', 'Real one', 'naptan');
    loc.run('REAL2', '22222', 'Real two', null);
    db.prepare("INSERT INTO corpus (tiploc, stanox, crs, name) VALUES ('REAL1', '11111', NULL, 'REAL ONE')").run();
    assert.throws(() => new MockFeed().seedReference(db), /real reference data/);
    assert.equal((db.prepare('SELECT count(*) n FROM location').get() as { n: number }).n, 2);
    assert.equal((db.prepare('SELECT count(*) n FROM corpus').get() as { n: number }).n, 1);
  });

  it('re-seeds a database that holds only demo reference data', () => {
    const db = openDb(':memory:');
    const feed = new MockFeed();
    feed.seedReference(db);
    const n = (db.prepare('SELECT count(*) n FROM location').get() as { n: number }).n;
    feed.seedReference(db);
    assert.equal((db.prepare('SELECT count(*) n FROM location').get() as { n: number }).n, n);
  });
});
