/** Milestone 3 (M3-T1, M3-T2): Darwin parser, store and RID join on real Push Port fixtures, and the consumer. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../db.ts';
import { Metrics } from '../engine/metrics.ts';
import { createLogger } from '../log/logger.ts';
import { createRedactor } from '../log/redact.ts';
import { parseEnvelope, parsePushPort, type DarwinSchedule, type DarwinStatus } from './parse.ts';
import { DarwinStore } from './store.ts';
import { DarwinFeed } from './feed.ts';
import { DarwinConsumer } from './consumer.ts';

const fixtures = new Map(
  readFileSync(new URL('../../fixtures/darwin-pushport.jsonl', import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { name: string; message: unknown })
    .map((f) => [f.name, JSON.stringify(f.message)]),
);
const fx = (name: string): string => {
  const m = fixtures.get(name);
  assert.ok(m, name);
  return m;
};
/** a Kafka value as it arrives: the JSON envelope with the Push Port text in `bytes` */
const envelope = (inner: string) => JSON.stringify({ destination: { name: 'x' }, messageType: 'bytes', bytes: inner, timestamp: 0 });
const NOW = Date.parse('2026-11-18T17:47:00Z');
const utc = (s: string) => Date.parse(`${s}Z`); // November: London is on UTC
const ts = (rid: string, uid: string, ssd: string, at: string, Location: unknown, extra: object = {}) =>
  JSON.stringify({ ts: at, version: '18.0', uR: { TS: { rid, uid, ssd, ...extra, Location } } });

describe('Darwin parser', () => {
  it('train status with several locations: public calls only, actual and forecast times, platform, late reason', () => {
    const r = parsePushPort(fx('ts_array_late_platsup'), NOW);
    assert.equal(r.malformed, 0);
    const e = r.events[0] as DarwinStatus;
    assert.equal(e.kind, 'ts');
    assert.deepEqual([e.rid, e.uid, e.ssd, e.lateReason], ['202611187115142', 'G15142', '2026-11-18', 895]);
    // ERLY and RDNGSJN are passing points: not on the card or the boards
    assert.deepEqual(e.calls, [
      { tpl: 'SNDHRST', wt: '17:43', arrEt: null, arrAt: utc('2026-11-18T17:46'), depEt: utc('2026-11-18T17:47'), depAt: null, delayed: false, plat: '2', platHidden: false },
    ]);
  });

  it('a single location arrives as an object, and a bare platform as a string', () => {
    const e = parsePushPort(fx('ts_single_location'), NOW).events[0] as DarwinStatus;
    assert.equal(e.calls.length, 1);
    assert.equal(e.calls[0]!.tpl, 'DALMUIR');
    assert.equal(e.calls[0]!.plat, '5');
    assert.equal(e.calls[0]!.depEt, utc('2026-11-18T17:58'));
  });

  it('suppressed platforms, "Delayed" estimates and reason codes with attributes', () => {
    const loc = [
      { tpl: 'MNCRPIC', wta: '17:50', wtd: '17:51', pta: '17:50', ptd: '17:51', arr: { et: '17:58', delayed: 'true' }, plat: { platsup: 'true', '': '4' } },
      { tpl: 'GUILDFD', wta: '18:00', pta: '18:00', arr: { etUnknown: 'true' }, plat: { cisPlatsup: 'true', '': '2' } },
    ];
    const e = parsePushPort(ts('r1', 'W12345', '2026-11-18', '2026-11-18T17:40:00Z', loc, { LateReason: { tiploc: 'MNCRPIC', '': '104' } }), NOW).events[0] as DarwinStatus;
    assert.equal(e.lateReason, 104);
    assert.deepEqual(
      e.calls.map((c) => [c.tpl, c.wt, c.plat, c.platHidden, c.delayed]),
      [
        ['MNCRPIC', '17:51', '4', true, true],
        ['GUILDFD', '18:00', '2', true, true],
      ],
    );
  });

  it('status times after midnight land on the right day, from either side of it', () => {
    const loc = { tpl: 'MNCRVIC', wta: '00:16', wtd: '00:18', pta: '00:16', ptd: '00:18', arr: { et: '23:59' }, dep: { et: '00:20' } };
    // sent before midnight for a train that started on the 18th
    let c = (parsePushPort(ts('r2', 'C1', '2026-11-18', '2026-11-18T23:50:00Z', loc), NOW).events[0] as DarwinStatus).calls[0]!;
    assert.equal(c.arrEt, utc('2026-11-18T23:59'));
    assert.equal(c.depEt, utc('2026-11-19T00:20'));
    // sent after midnight
    c = (parsePushPort(ts('r2', 'C1', '2026-11-18', '2026-11-19T00:10:00Z', loc), NOW).events[0] as DarwinStatus).calls[0]!;
    assert.equal(c.arrEt, utc('2026-11-18T23:59'));
    assert.equal(c.depEt, utc('2026-11-19T00:20'));
  });

  it('times follow British Summer Time', () => {
    const loc = { tpl: 'MNCRPIC', wtd: '08:00', ptd: '08:00', dep: { et: '08:05' } };
    const c = (parsePushPort(ts('r3', 'W1', '2026-07-01', '2026-07-01T06:50:00Z', loc), NOW).events[0] as DarwinStatus).calls[0]!;
    assert.equal(c.depEt, Date.parse('2026-07-01T07:05:00Z'));
  });

  it('schedule: ids, cancel reason, public calls with cancelled flags, passing points dropped', () => {
    const e = parsePushPort(fx('schedule_cancelled'), NOW).events[0] as DarwinSchedule;
    assert.deepEqual([e.rid, e.uid, e.ssd, e.trainId, e.toc, e.cancelReason, e.passenger], ['202611187139841', 'G39841', '2026-11-18', '2L36', 'AW', 519, true]);
    assert.equal(e.calls.length, 19); // 2 origins (one cancelled, one new) + 16 intermediate + destination
    assert.deepEqual(
      e.calls.filter((c) => c.cancelled).map((c) => c.tpl),
      ['EBWVTN', 'EBWVPWY'],
    );
    assert.deepEqual(e.calls[0], { tpl: 'EBWVTN', wt: '16:07', pta: null, ptd: utc('2026-11-18T16:07'), cancelled: true });
    assert.equal(e.calls.at(-1)!.tpl, 'MAESTGW');
  });

  it('schedule crossing midnight: calls after midnight are on the next day', () => {
    const e = parsePushPort(fx('schedule_midnight'), NOW).events[0] as DarwinSchedule;
    assert.deepEqual(
      e.calls.map((c) => [c.tpl, new Date(c.ptd ?? c.pta!).toISOString().slice(0, 16)]),
      [
        ['SCARBRO', '2026-11-18T22:43'],
        ['SEAMER', '2026-11-18T22:49'],
        ['MALTON', '2026-11-18T23:08'],
        ['YORK', '2026-11-18T23:41'],
        ['BRHOUSE', '2026-11-19T00:39'],
        ['MNCRVIC', '2026-11-19T01:18'],
        ['MNCRPIC', '2026-11-19T01:24'],
      ],
    );
  });

  it('deactivated, status responses, and malformed input never throw', () => {
    assert.deepEqual(parsePushPort(fx('deactivated'), NOW).events, [{ kind: 'deactivated', rid: '202611188961921' }]);
    assert.deepEqual(parsePushPort(fx('status_response'), NOW), { events: [], malformed: 0, ignored: 1 });
    assert.equal(parsePushPort('{nope', NOW).malformed, 1);
    assert.equal(parsePushPort('[]', NOW).malformed, 1);
    assert.equal(parsePushPort(JSON.stringify({ uR: { TS: { uid: 'X', ssd: '2026-11-18' } } }), NOW).malformed, 1);
    assert.equal(parsePushPort(JSON.stringify({ uR: { schedule: [{ rid: 'r' }, 'junk'] } }), NOW).malformed, 2);
    assert.deepEqual(parsePushPort(JSON.stringify({ uR: { OW: {} } }), NOW), { events: [], malformed: 0, ignored: 1 });
  });

  it('reads the Kafka envelope; an envelope without the Push Port text is malformed', () => {
    assert.equal(parseEnvelope(envelope(fx('deactivated')), NOW).events.length, 1);
    assert.equal(parseEnvelope('{"bytes":1}', NOW).malformed, 1);
    assert.equal(parseEnvelope('not json', NOW).malformed, 1);
  });
});

function dbWithService(...serviceIds: string[]) {
  const db = openDb(':memory:');
  const ins = db.prepare("INSERT INTO service (service_id, train_uid, run_date, status, last_report_at) VALUES (?, ?, ?, 'running', ?)");
  for (const id of serviceIds) ins.run(id, id.split(':')[0]!, id.split(':')[1]!, NOW - 60_000);
  // running on paper, but silent for an hour: left out of the RID share
  ins.run('S99999:2026-11-18', 'S99999', '2026-11-18', NOW - 3_600_000);
  return db;
}

describe('Darwin store and RID join', () => {
  it('joins train status to our service by uid + ssd and counts the join', () => {
    const db = dbWithService('G15142:2026-11-18');
    const m = new Metrics();
    const store = new DarwinStore(db, m);
    store.add(parsePushPort(fx('ts_array_late_platsup'), NOW).events, NOW);
    store.add(parsePushPort(fx('ts_single_location'), NOW).events, NOW); // L88719: not a service we hold
    assert.equal(m.get('darwin.ts'), 2);
    assert.equal(m.get('darwin.ts_joined'), 1);
    assert.equal(store.flush(), 2);
    const svc = db.prepare('SELECT rid, service_id, late_reason FROM darwin_service ORDER BY rid').all();
    assert.deepEqual(svc.map((r) => ({ ...r })), [
      { rid: '202611187115142', service_id: 'G15142:2026-11-18', late_reason: 895 },
      { rid: '202611187688719', service_id: 'L88719:2026-11-18', late_reason: null },
    ]);
    assert.deepEqual(store.runningWithRid(NOW - 30 * 60_000), { running: 1, withRid: 1 });
    assert.deepEqual(store.runningWithRid(0), { running: 2, withRid: 1 });
  });

  it('a later status keeps what it does not mention (platform, actual times)', () => {
    const db = dbWithService();
    const store = new DarwinStore(db, new Metrics());
    store.add(parsePushPort(fx('ts_array_late_platsup'), NOW).events, NOW);
    const later = ts('202611187115142', 'G15142', '2026-11-18', '2026-11-18T17:48:00Z', { tpl: 'SNDHRST', wta: '17:42', wtd: '17:43', pta: '17:42', ptd: '17:43', dep: { at: '17:48' } });
    store.add(parsePushPort(later, NOW).events, NOW);
    store.flush();
    const c = { ...db.prepare('SELECT arr_at, dep_et, dep_at, plat FROM darwin_call').get() };
    assert.deepEqual(c, { arr_at: utc('2026-11-18T17:46'), dep_et: utc('2026-11-18T17:47'), dep_at: utc('2026-11-18T17:48'), plat: '2' });
  });

  it('a schedule replaces the call list but keeps forecasts on calls that stay; deactivation resolves through the RID map', () => {
    const db = dbWithService('G39841:2026-11-18');
    const m = new Metrics();
    const store = new DarwinStore(db, m);
    const sched = fx('schedule_cancelled');
    store.add(parsePushPort(sched, NOW).events, NOW);
    store.add(parsePushPort(ts('202611187139841', 'G39841', '2026-11-18', '2026-11-18T17:00:00Z', { tpl: 'SARN', wta: '17:45', wtd: '17:46', pta: '17:45', ptd: '17:46', dep: { et: '17:50' }, plat: '1' }), NOW).events, NOW);
    store.flush();
    assert.equal(m.get('darwin.schedules_joined'), 1);
    const reason = db.prepare('SELECT cancel_reason, train_id FROM darwin_service').get();
    assert.deepEqual({ ...reason }, { cancel_reason: 519, train_id: '2L36' });
    assert.equal((db.prepare('SELECT count(*) AS n FROM darwin_call').get() as { n: number }).n, 19);
    // the same schedule again without its cancelled origin
    const o = JSON.parse(sched) as { uR: { schedule: { OR: unknown[] } } };
    o.uR.schedule.OR = o.uR.schedule.OR.slice(1);
    store.add(parsePushPort(JSON.stringify(o), NOW).events, NOW);
    store.add(parsePushPort(JSON.stringify({ uR: { deactivated: [{ rid: '202611187139841' }, { rid: 'never-seen' }] } }), NOW).events, NOW);
    store.flush();
    assert.equal((db.prepare('SELECT count(*) AS n FROM darwin_call').get() as { n: number }).n, 18);
    assert.equal((db.prepare("SELECT dep_et FROM darwin_call WHERE tpl = 'SARN'").get() as { dep_et: number }).dep_et, utc('2026-11-18T17:50'));
    assert.equal((db.prepare('SELECT deactivated FROM darwin_service').get() as { deactivated: number }).deactivated, 1);
    assert.equal(m.get('darwin.deactivated'), 2);
    assert.equal(m.get('darwin.deactivated_known'), 1);
  });

  it('a failed write keeps the queue for the next flush', () => {
    const db = dbWithService();
    const m = new Metrics();
    const store = new DarwinStore(db, m);
    store.add(parsePushPort(fx('ts_single_location'), NOW).events, NOW);
    db.exec('ALTER TABLE darwin_call RENAME TO darwin_call_away');
    assert.throws(() => store.flush());
    assert.equal(store.pending, 1);
    assert.equal(m.get('darwin.flush_errors'), 1);
    db.exec('ALTER TABLE darwin_call_away RENAME TO darwin_call');
    assert.equal(store.flush(), 1);
    assert.deepEqual(store.counts(), { services: 1, calls: 1 });
  });

  it('prunes run dates before the given day', () => {
    const db = dbWithService();
    const store = new DarwinStore(db, new Metrics());
    store.add(parsePushPort(fx('ts_single_location'), NOW).events, NOW);
    store.add(parsePushPort(ts('old', 'O1', '2026-11-16', '2026-11-16T10:00:00Z', { tpl: 'X', wtd: '10:00', ptd: '10:00' }), NOW).events, NOW);
    store.flush();
    assert.equal(store.prune('2026-11-17'), 1);
    assert.deepEqual(store.counts(), { services: 1, calls: 1 });
  });

  it('feed: counts messages, parse errors and the per-minute figures', () => {
    const db = dbWithService('G15142:2026-11-18');
    const feed = new DarwinFeed(db, new Metrics());
    feed.roll(NOW);
    feed.handle([envelope(fx('ts_array_late_platsup')), envelope(fx('ts_single_location')), envelope(fx('status_response')), 'garbage'], NOW);
    feed.store.flush();
    feed.roll(NOW + 60_000, { lag: 12, newestAt: NOW + 55_000 });
    const s = feed.stats();
    assert.equal(s['darwin.msgs_per_min'], 4);
    assert.equal(s['darwin.ts_join_pct_min'], 50);
    assert.equal(s['darwin.parse_errors'], 1);
    assert.equal(s['darwin.running_with_rid_pct'], 100);
    assert.equal(s['darwin.lag'], 12);
    assert.equal(s['darwin.age_s'], 5);
    feed.roll(NOW + 120_000);
    assert.equal(feed.stats()['darwin.msgs_per_min'], 0);
  });
});

/** A stand-in for a kafkajs consumer: records commits and lets the test feed batches. */
function fakeKafka() {
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  const state = {
    commits: [] as unknown[],
    consumers: 0,
    eachBatch: null as null | ((p: unknown) => Promise<void>),
    listeners,
    failConnect: false,
  };
  const kafka = {
    consumer: () => {
      state.consumers++;
      return {
        events: { CRASH: 'crash', GROUP_JOIN: 'join' },
        on: (ev: string, f: (e: { payload: unknown }) => void) => listeners.set(ev, f),
        connect: async () => {
          if (state.failConnect) throw new Error('boom');
        },
        subscribe: async () => undefined,
        run: async (o: { eachBatch: (p: unknown) => Promise<void> }) => {
          state.eachBatch = o.eachBatch;
          listeners.get('join')?.({ payload: {} });
        },
        commitOffsets: async (x: unknown) => void state.commits.push(x),
        disconnect: async () => undefined,
      };
    },
  };
  return { kafka, state };
}

const quiet = createLogger({ redactor: createRedactor([]), stdout: false });

function batch(partition: number, offsets: number[], lag = 0) {
  const resolved: string[] = [];
  return {
    resolved,
    payload: {
      batch: {
        partition,
        messages: offsets.map((o) => ({ offset: String(o), value: Buffer.from(`m${o}`), timestamp: String(NOW + o) })),
        offsetLag: () => String(lag),
      },
      resolveOffset: (o: string) => void resolved.push(o),
      heartbeat: async () => undefined,
      isRunning: () => true,
      isStale: () => false,
    },
  };
}

describe('Darwin consumer', () => {
  it('hands messages over in chunks, then commits only what was handled when asked', async () => {
    const { kafka, state } = fakeKafka();
    const got: string[][] = [];
    const c = new DarwinConsumer({ auth: { brokers: [], username: 'u', password: 'p', clientId: 'c' }, groupId: 'g', logger: quiet, kafka: kafka as never, onBatch: (v) => void got.push(v) });
    c.start();
    await new Promise((r) => setImmediate(r));
    assert.equal(c.state, 'running');
    await c.commit();
    assert.equal(state.commits.length, 0, 'nothing handled, nothing committed');
    const offsets = Array.from({ length: 450 }, (_, i) => i + 1000);
    const b = batch(3, offsets, 7);
    await state.eachBatch!(b.payload);
    assert.deepEqual(got.map((g) => g.length), [200, 200, 50]);
    assert.equal(got[0]![0], 'm1000');
    assert.deepEqual(b.resolved, ['1199', '1399', '1449']);
    assert.equal(c.lag, 7);
    assert.equal(c.newestMessageAt, NOW + 1449);
    await c.commit();
    assert.deepEqual(state.commits, [[{ topic: 'prod-1010-Darwin-Train-Information-Push-Port-IIII2_0-JSON', partition: 3, offset: '1450' }]]);
    await c.commit();
    assert.equal(state.commits.length, 1, 'no new messages, no second commit');
    await c.stop();
  });

  it('never commits with commit: false; a handler error does not stop the feed', async () => {
    const { kafka, state } = fakeKafka();
    let calls = 0;
    const c = new DarwinConsumer({
      auth: { brokers: [], username: 'u', password: 'p', clientId: 'c' },
      groupId: 'g',
      commit: false,
      logger: quiet,
      kafka: kafka as never,
      onBatch: () => {
        calls++;
        throw new Error('bug');
      },
    });
    c.start();
    await new Promise((r) => setImmediate(r));
    const b = batch(0, [1, 2]);
    await state.eachBatch!(b.payload);
    await c.commit();
    assert.equal(calls, 1);
    assert.deepEqual(b.resolved, ['2']);
    assert.equal(state.commits.length, 0);
    await c.stop();
  });

  it('restarts with backoff after a crash kafkajs will not retry, or a failed start', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { kafka, state } = fakeKafka();
    const c = new DarwinConsumer({ auth: { brokers: [], username: 'u', password: 'p', clientId: 'c' }, groupId: 'g', logger: quiet, kafka: kafka as never, onBatch: () => undefined });
    c.start();
    await Promise.resolve();
    await Promise.resolve();
    state.listeners.get('crash')!({ payload: { error: new Error('x'), restart: false } });
    assert.equal(c.state, 'waiting');
    assert.equal(c.restarts, 1);
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(state.consumers, 2);
    // a crash kafkajs restarts itself is left to kafkajs
    state.listeners.get('crash')!({ payload: { error: new Error('y'), restart: true } });
    assert.equal(c.restarts, 1);
    await c.stop();
    assert.equal(c.state, 'stopped');
  });
});
