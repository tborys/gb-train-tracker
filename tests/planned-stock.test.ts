/**
 * The planned train type from the timetable to the card: SCHEDULE (CIF) and
 * VSTP fixtures through the worker into SQLite, read by the local source; and
 * the mock source. The Supabase source on the same data is covered by
 * tests/db/read-api.test.ts and the publisher test.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MIN } from '@gbtt/shared';
import { mockCard, mockSnapshot, activeInstances } from '@gbtt/shared/mock';
import { openDb } from '../apps/worker/src/db.ts';
import { Pipeline } from '../apps/worker/src/pipeline.ts';
import type { TrustEvent } from '../apps/worker/src/parse/trust.ts';
import { sqliteSource } from '../apps/web/lib/sqlite-source.ts';

const fx = (f: string) => readFileSync(new URL(`../apps/worker/fixtures/${f}`, import.meta.url), 'utf8');
const MON = Date.UTC(2026, 10, 16, 8, 0);
const WED = Date.UTC(2026, 10, 18, 8, 0);

function world() {
  const db = openDb(':memory:');
  const loc = db.prepare('INSERT INTO location (tiploc, stanox, crs, name, lat, lon, is_station) VALUES (?, ?, ?, ?, ?, ?, 1)');
  loc.run('WATRLMN', '87701', 'WAT', 'London Waterloo', 51.5031, -0.1132);
  loc.run('CLPHMJM', '87219', 'CLJ', 'Clapham Junction', 51.4642, -0.1703);
  loc.run('YORK', '86101', 'YRK', 'York', 51.3185, -0.557);
  const p = new Pipeline(db);
  p.store.loadLines(fx('schedule.jsonl').split('\n'));
  return { db, p };
}

const activation = (trainId: string, uid: string, originDep: number): TrustEvent => ({
  type: 'activation', trainId, trainUid: uid, scheduleStartDate: '2026-11-01', scheduleType: 'P', scheduleSource: 'C', originStanox: '87701', originDep, tocId: '84', msgTime: originDep - 30 * MIN,
});

describe('planned train type, timetable to card (local SQLite source)', () => {
  it('CIF: an activated train carries the overlay\'s stock on its card and on the map', async () => {
    const { db, p } = world();
    p.trust.handle(activation('872D10MV16', 'C10001', MON), MON - 5 * MIN);
    p.trust.handle({ type: 'movement', trainId: '872D10MV16', eventType: 'DEPARTURE', stanox: '87701', actual: MON + 5 * MIN, planned: MON + 5 * MIN, terminated: false, offRoute: false, correction: false, msgTime: MON + 5 * MIN }, MON + 5 * MIN);
    p.tick(MON + 6 * MIN);
    const src = sqliteSource(db);
    const card = (await src.card('C10001:2026-11-16', MON + 6 * MIN))!;
    assert.equal(card.powerType, 'EMU');
    assert.equal(card.plannedClass, '444');
    assert.equal(card.position?.plannedClass, '444');
    const t = (await src.snapshot(MON + 6 * MIN)).trains.find((x) => x.serviceId === 'C10001:2026-11-16')!;
    assert.deepEqual([t.powerType, t.plannedClass], ['EMU', '444']);
  });

  it('CIF: a not yet activated train from the departure window has it too', async () => {
    const { db, p } = world();
    assert.ok(p.trust.materialiseScheduled('C10001', '2026-11-18', WED - 60 * MIN, WED + 60 * MIN, WED - 60 * MIN));
    const card = (await sqliteSource(db).card('C10001:2026-11-18', WED - 60 * MIN))!;
    assert.deepEqual([card.status, card.powerType, card.plannedClass], ['scheduled', 'EMU', '450']);
  });

  it('VSTP: a same day schedule carries its stock to the card', async () => {
    const { db, p } = world();
    p.handle('VSTP_ALL', fx('vstp-create.json'), MON);
    const dep = Date.UTC(2026, 10, 16, 9, 15);
    p.trust.handle(activation('872Q99MV16', 'Y12345', dep), dep - 10 * MIN);
    const card = (await sqliteSource(db).card('Y12345:2026-11-16', dep - 5 * MIN))!;
    assert.deepEqual([card.powerType, card.plannedClass], ['EMU', '701']);
  });

  it('a train with no stock in its schedule has neither field', async () => {
    const { db, p } = world();
    db.exec("UPDATE schedule SET power_type = NULL, timing_load = NULL WHERE uid = 'C10001'");
    p.trust.handle(activation('872D10MV16', 'C10001', MON), MON - 5 * MIN);
    const card = (await sqliteSource(db).card('C10001:2026-11-16', MON))!;
    assert.equal('powerType' in card, false);
    assert.equal('plannedClass' in card, false);
  });
});

describe('planned train type in the mock source', () => {
  it('every mock card and train has a power type; a DMU on a letter code has no class', () => {
    const now = Date.UTC(2026, 10, 16, 12, 0);
    const trains = mockSnapshot(now).trains;
    assert.ok(trains.length > 0 && trains.every((t) => t.powerType), 'power type on every train');
    const lner = trains.find((t) => t.operator === 'LNER')!;
    assert.deepEqual([lner.powerType, lner.plannedClass], ['EMU', '801']);
    const gap = activeInstances(now).find((i) => i.pattern.id === 'sr-eg-gap')!;
    const card = mockCard(gap.serviceId, now)!;
    assert.equal(card.powerType, 'DMU');
    assert.equal(card.plannedClass, undefined);
  });
});
