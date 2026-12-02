/** STOMP client against an in-memory fake broker (no sockets, no network). M1-AC3/AC4 logic. */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { duplexPair, type Duplex } from 'node:stream';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { StompClient } from './client.ts';
import { encodeFrame, FrameParser, type Frame } from './frame.ts';
import { backoffDelay } from './backoff.ts';
import { TopicCounters } from './counters.ts';
import { RawRecorder } from './recorder.ts';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { memoryLogger } from '../log/logger.ts';

const PASS = ['fake', 'stomp', 'pass', '77'].join('-');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeBroker {
  conns: Array<{ side: Duplex; frames: Frame[] }> = [];
  autoConnect = true;
  /** simulate an unreachable host: every new connection is closed at once */
  refuse = false;
  heartBeat = '0,0';
  /** answer CONNECTED, then an ERROR frame shortly after (e.g. a client-id clash) */
  errorAfterConnect = false;
  transport = (): Duplex => {
    const [client, server] = duplexPair();
    const conn = { side: server, frames: [] as Frame[] };
    this.conns.push(conn);
    const parser = new FrameParser();
    server.on('data', (c: Buffer) => {
      for (const f of parser.push(c)) {
        conn.frames.push(f);
        if (f.command === 'CONNECT' && this.autoConnect)
          server.write(encodeFrame('CONNECTED', { version: '1.2', server: 'fake', 'heart-beat': this.heartBeat }));
        if (f.command === 'CONNECT' && this.errorAfterConnect)
          setTimeout(() => server.write(encodeFrame('ERROR', { message: 'Only one connection per client-id' })), 2);
      }
    });
    server.on('error', () => {});
    if (this.refuse) setTimeout(() => server.end(), 1);
    return client;
  };
  send(topic: string, body: string, i = this.conns.length - 1) {
    this.conns[i]!.side.write(encodeFrame('MESSAGE', { destination: `/topic/${topic}`, 'message-id': 'm1', subscription: '1' }, body));
  }
  drop(i = this.conns.length - 1) {
    const side = this.conns[i]!.side;
    side.end();
    setTimeout(() => side.destroy(), 5);
  }
}

const live: StompClient[] = [];
afterEach(async () => {
  while (live.length) await live.pop()!.stop();
});

function setup(over: Partial<ConstructorParameters<typeof StompClient>[0]> = {}) {
  const broker = new FakeBroker();
  const redactor = createRedactor(secretsFromEnv({ NR_USERNAME: 'user@example.invalid', NR_PASSWORD: PASS }));
  const { logger, lines } = memoryLogger(redactor);
  const got: Array<[string, string]> = [];
  const client = new StompClient({
    host: 'publicdatafeeds.networkrail.co.uk',
    port: 61618,
    tls: false,
    login: 'user@example.invalid',
    passcode: PASS,
    clientId: 'gbtt-test',
    topics: ['TRAIN_MVT_ALL_TOC', 'TD_ALL_SIG_AREA', 'VSTP_ALL'],
    backoffBaseMs: 20,
    backoffCapMs: 80,
    heartbeatMs: 40,
    logger,
    onMessage: (t, b) => got.push([t, b]),
    transport: broker.transport,
    ...over,
  });
  live.push(client);
  return { broker, client, got, lines };
}

describe('STOMP frames', () => {
  it('round-trips frames, handles heart-beats, split chunks and content-length', () => {
    const p = new FrameParser();
    const a = encodeFrame('MESSAGE', { destination: '/topic/X', 'content-length': 5 }, 'he\u0000lo');
    const b = encodeFrame('MESSAGE', { destination: '/topic/Y' }, '[{"a":1}]');
    const all = Buffer.concat([Buffer.from('\n\n'), a, Buffer.from('\n'), b]);
    const frames = [...p.push(all.subarray(0, 10)), ...p.push(all.subarray(10, 30)), ...p.push(all.subarray(30))];
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.body, 'he\u0000lo');
    assert.equal(frames[1]!.headers.destination, '/topic/Y');
    assert.equal(frames[1]!.body, '[{"a":1}]');
  });
  it('a non-numeric or negative content-length is a protocol error: buffer dropped, no hang', () => {
    for (const bad of ['abc', '-3', '1.5', '']) {
      const p = new FrameParser();
      const frames = p.push(Buffer.from(`MESSAGE\ndestination:/topic/X\ncontent-length:${bad}\n\nhello\0`));
      assert.equal(frames.length, 0, bad);
      assert.match(p.error ?? '', /content-length/, bad);
    }
    const p = new FrameParser();
    assert.equal(p.push(encodeFrame('MESSAGE', { destination: '/topic/X', 'content-length': 5 }, 'hello')).length, 1);
    assert.equal(p.error, undefined);
  });
  it('escapes header values', () => {
    const [f] = new FrameParser().push(encodeFrame('SEND', { 'x:y': 'a\nb:c' }));
    assert.equal(f!.headers['x:y'], 'a\nb:c');
  });
});

describe('STOMP client', () => {
  it('connects with client-id and heart-beat, subscribes durably to all three topics, dispatches messages', async () => {
    const { broker, client, got } = setup();
    client.start();
    await wait(30);
    const frames = broker.conns[0]!.frames;
    const connect = frames[0]!;
    assert.equal(connect.command, 'CONNECT');
    assert.equal(connect.headers['client-id'], 'gbtt-test');
    assert.equal(connect.headers['heart-beat'], '40,40');
    const subs = frames.filter((f) => f.command === 'SUBSCRIBE');
    assert.deepEqual(subs.map((s) => s.headers.destination), ['/topic/TRAIN_MVT_ALL_TOC', '/topic/TD_ALL_SIG_AREA', '/topic/VSTP_ALL']);
    assert.deepEqual(subs.map((s) => s.headers['activemq.subscriptionName']), ['gbtt-test-TRAIN_MVT_ALL_TOC', 'gbtt-test-TD_ALL_SIG_AREA', 'gbtt-test-VSTP_ALL']);
    broker.send('TD_ALL_SIG_AREA', '[{"CT_MSG":{}}]');
    await wait(10);
    assert.deepEqual(got, [['TD_ALL_SIG_AREA', '[{"CT_MSG":{}}]']]);
    await client.stop();
    assert.equal(broker.conns[0]!.frames.at(-1)!.command, 'DISCONNECT');
  });

  it('reconnects with backoff after a drop, resubscribes, never holds two connections (M1-AC4)', async () => {
    const { broker, client, got } = setup();
    client.start();
    await wait(30);
    broker.drop();
    await wait(150);
    assert.equal(broker.conns.length, 2);
    assert.equal(broker.conns[1]!.frames.filter((f) => f.command === 'SUBSCRIBE').length, 3);
    assert.equal(client.reconnects, 1);
    broker.send('TRAIN_MVT_ALL_TOC', '[]');
    await wait(10);
    assert.equal(got.length, 1);
    await client.stop();
  });

  it('keeps retrying while the broker is unreachable, with growing capped delays', async () => {
    const { broker, client, lines } = setup();
    client.start();
    await wait(30);
    broker.refuse = true;
    broker.drop();
    await wait(400);
    assert.ok(broker.conns.length >= 3, `${broker.conns.length} attempts`);
    const delays = lines.map((l) => JSON.parse(l) as { msg: string; delayMs?: number }).filter((r) => r.msg.startsWith('stomp disconnected')).map((r) => r.delayMs!);
    assert.ok(delays.every((d) => d <= 80));
    await client.stop();
  });

  it('backoff keeps growing when the broker accepts CONNECT and then errors every time', async () => {
    const { broker, client, lines } = setup({ backoffBaseMs: 10, backoffCapMs: 160, stableMs: 1000 });
    broker.errorAfterConnect = true;
    client.start();
    await wait(600);
    await client.stop();
    const fails = lines.map((l) => JSON.parse(l) as { msg: string; attempt?: number; delayMs?: number }).filter((r) => r.msg.startsWith('stomp disconnected'));
    assert.ok(fails.length >= 4, `${fails.length} reconnects`);
    assert.deepEqual(fails.map((r) => r.attempt), fails.map((_, i) => i + 1));
    assert.ok(fails.at(-1)!.delayMs! >= 80, `last delay ${fails.at(-1)!.delayMs}`);
    assert.ok(broker.conns.length <= 12, `${broker.conns.length} connections in 600 ms`);
  });

  it('resets the backoff once a connection has been stable', async () => {
    const { broker, client, lines } = setup({ stableMs: 50 });
    client.start();
    await wait(30);
    broker.drop(); // unstable: attempt 1
    await wait(100);
    broker.drop(); // reconnected and stable for 80+ ms: attempt counter starts again
    await wait(100);
    await client.stop();
    const fails = lines.map((l) => JSON.parse(l) as { msg: string; attempt?: number }).filter((r) => r.msg.startsWith('stomp disconnected'));
    assert.deepEqual(fails.map((r) => r.attempt), [1, 1]);
  });

  it('reconnects after a frame with a malformed content-length', async () => {
    const { broker, client, lines } = setup();
    client.start();
    await wait(30);
    broker.conns[0]!.side.write(Buffer.from('MESSAGE\ndestination:/topic/X\ncontent-length:abc\n\nhello\0'));
    await wait(100);
    assert.equal(broker.conns.length, 2);
    assert.ok(lines.some((l) => (JSON.parse(l) as { msg: string }).msg === 'stomp protocol error'));
    await client.stop();
  });

  it('drops a silent connection after missed heart-beats', async () => {
    const { broker, client } = setup();
    broker.heartBeat = '40,40';
    client.start();
    await wait(250);
    assert.ok(broker.conns.length >= 2, 'reconnected after heartbeat timeout');
    await client.stop();
  });

  it('never logs the passcode, even when an ERROR frame echoes it', async () => {
    const { broker, client, lines } = setup();
    client.start();
    await wait(30);
    broker.conns[0]!.side.write(encodeFrame('ERROR', { message: 'auth failed' }, `CONNECT\nlogin:user@example.invalid\npasscode:${PASS}\n`));
    await wait(30);
    await client.stop();
    const out = lines.join('\n');
    assert.ok(out.includes('stomp error frame'));
    assert.ok(!out.includes(PASS));
    assert.ok(!out.includes('user@example.invalid'));
  });
});

describe('backoff and counters', () => {
  it('backoff grows exponentially with jitter and caps at 60 s', () => {
    assert.equal(backoffDelay(0, 1000, 60_000, () => 1), 1000);
    assert.equal(backoffDelay(3, 1000, 60_000, () => 1), 8000);
    assert.equal(backoffDelay(20, 1000, 60_000, () => 1), 60_000);
    assert.equal(backoffDelay(3, 1000, 60_000, () => 0), 4000);
  });
  it('counts per topic per minute, reporting zero minutes too', () => {
    const t0 = Date.UTC(2026, 10, 16, 8, 0, 5);
    const c = new TopicCounters(['A', 'B'], t0);
    c.inc('A');
    c.inc('A');
    assert.equal(c.roll(t0 + 10_000), null);
    assert.deepEqual(c.roll(t0 + 60_000), { minute: '2026-11-16T08:00Z', counts: { A: 2, B: 0 } });
    assert.deepEqual(c.total(), { A: 2 });
  });
});

describe('raw recorder', () => {
  it('writes hourly gzip JSON lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbtt-rec-'));
    const r = new RawRecorder(dir);
    r.write('TD_ALL_SIG_AREA', '[1]', Date.UTC(2026, 10, 16, 8, 1));
    r.write('TD_ALL_SIG_AREA', '[2]', Date.UTC(2026, 10, 16, 8, 2));
    await r.close();
    const files = readdirSync(dir);
    assert.deepEqual(files, ['raw-2026111608.jsonl.gz']);
    const lines = gunzipSync(readFileSync(join(dir, files[0]!))).toString().trim().split('\n');
    assert.equal(lines.length, 2);
  });
});
