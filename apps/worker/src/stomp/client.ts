/**
 * Minimal STOMP 1.2 client for the Network Rail feeds.
 *
 * - CONNECT with login/passcode (never logged), heart-beat and client-id
 * - one durable SUBSCRIBE per topic (activemq.subscriptionName)
 * - heart-beats out; inbound silence > 3 x interval -> reconnect
 * - reconnect with exponential backoff + jitter, capped at 60 s; at most one
 *   connection at a time. The backoff resets only after a connection has been
 *   stable for `stableMs` (60 s), so a broker that accepts CONNECT and then
 *   drops or errors still sees growing delays
 * - outbound only: the transport factory opens a client socket; nothing listens
 */
import type { Duplex } from 'node:stream';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Logger } from '../log/logger.ts';
import { backoffDelay } from './backoff.ts';
import { encodeFrame, FrameParser, type Frame } from './frame.ts';

export interface StompOptions {
  host: string;
  port: number;
  tls: boolean;
  login: string;
  passcode: string;
  clientId: string;
  topics: readonly string[];
  heartbeatMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  connectTimeoutMs?: number;
  /** a connection that lasts this long resets the backoff (default 60 s) */
  stableMs?: number;
  logger: Logger;
  onMessage: (topic: string, body: string, headers: Record<string, string>) => void;
  onConnected?: () => void;
  /** test hook: provide the transport instead of a TCP/TLS socket */
  transport?: () => Duplex;
}

export type StompState = 'idle' | 'connecting' | 'connected' | 'waiting' | 'stopped';

export class StompClient {
  private readonly o: Required<Omit<StompOptions, 'transport' | 'onConnected'>> & Pick<StompOptions, 'transport' | 'onConnected'>;
  private sock: Duplex | null = null;
  private parser = new FrameParser();
  private attempt = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private hbOut: ReturnType<typeof setInterval> | null = null;
  private hbIn: ReturnType<typeof setInterval> | null = null;
  private lastIn = 0;
  private connectedAt = 0;
  state: StompState = 'idle';
  connects = 0;
  reconnects = 0;

  constructor(opts: StompOptions) {
    this.o = { heartbeatMs: 15_000, backoffBaseMs: 1000, backoffCapMs: 60_000, connectTimeoutMs: 20_000, stableMs: 60_000, ...opts };
  }

  start(): void {
    if (this.state !== 'idle') return;
    this.open();
  }

  private open(): void {
    if (this.state === 'stopped') return;
    this.teardown();
    this.state = 'connecting';
    this.parser = new FrameParser();
    const { host, port } = this.o;
    const sock = this.o.transport
      ? this.o.transport()
      : this.o.tls
        ? tlsConnect({ host, port, servername: host })
        : netConnect({ host, port });
    this.sock = sock;
    this.o.logger.info('stomp connecting', { host, port, tls: this.o.tls, attempt: this.attempt });
    const connectTimer = this.later(() => {
      if (this.state === 'connecting' && this.sock === sock) {
        this.o.logger.warn('stomp connect timeout');
        this.fail(sock);
      }
    }, this.o.connectTimeoutMs);
    const sendConnect = () => {
      this.write(
        encodeFrame('CONNECT', {
          'accept-version': '1.2',
          host,
          login: this.o.login,
          passcode: this.o.passcode,
          'heart-beat': `${this.o.heartbeatMs},${this.o.heartbeatMs}`,
          'client-id': this.o.clientId,
        }),
      );
    };
    if (this.o.transport) queueMicrotask(sendConnect);
    else sock.once(this.o.tls ? 'secureConnect' : 'connect', sendConnect);
    sock.on('data', (chunk: Buffer) => {
      if (this.sock !== sock) return;
      this.lastIn = Date.now();
      const parser = this.parser;
      for (const f of parser.push(chunk)) this.onFrame(f, connectTimer);
      if (parser.error && this.sock === sock) {
        this.o.logger.warn('stomp protocol error', { error: parser.error });
        this.fail(sock);
      }
    });
    sock.on('error', (err: Error) => {
      if (this.sock === sock) this.o.logger.warn('stomp socket error', { err });
    });
    // remote end closed (FIN) or socket closed: both mean reconnect
    sock.on('end', () => {
      if (this.sock === sock) this.fail(sock);
    });
    sock.on('close', () => {
      if (this.sock === sock) this.fail(sock);
    });
  }

  private onFrame(f: Frame, connectTimer: ReturnType<typeof setTimeout>): void {
    switch (f.command) {
      case 'CONNECTED': {
        clearTimeout(connectTimer);
        this.timers.delete(connectTimer);
        this.state = 'connected';
        this.connects++;
        if (this.connects > 1) this.reconnects++;
        this.connectedAt = Date.now();
        this.o.logger.info('stomp connected', { server: f.headers.server, version: f.headers.version, reconnects: this.reconnects });
        this.startHeartbeats(f.headers['heart-beat']);
        this.o.topics.forEach((topic, i) =>
          this.write(
            encodeFrame('SUBSCRIBE', {
              destination: `/topic/${topic}`,
              id: String(i + 1),
              ack: 'auto',
              'activemq.subscriptionName': `${this.o.clientId}-${topic}`,
            }),
          ),
        );
        this.o.logger.info('stomp subscribed', { topics: this.o.topics });
        this.o.onConnected?.();
        break;
      }
      case 'MESSAGE': {
        const dest = f.headers.destination ?? '';
        this.o.onMessage(dest.replace(/^\/topic\//, ''), f.body, f.headers);
        break;
      }
      case 'ERROR':
        // the body may echo request data; the logger's redactor masks credentials
        this.o.logger.error('stomp error frame', { message: f.headers.message, body: f.body.slice(0, 300) });
        if (this.sock) this.fail(this.sock);
        break;
      default:
        break;
    }
  }

  private startHeartbeats(serverHb: string | undefined): void {
    const [sx, sy] = (serverHb ?? '0,0').split(',').map(Number);
    const out = sy ? Math.max(this.o.heartbeatMs, sy) : 0;
    const inn = sx ? Math.max(this.o.heartbeatMs, sx) : 0;
    if (out) this.hbOut = setInterval(() => this.write(Buffer.from('\n')), out);
    if (inn) {
      this.lastIn = Date.now();
      this.hbIn = setInterval(() => {
        if (Date.now() - this.lastIn > inn * 3 && this.sock) {
          this.o.logger.warn('stomp heartbeat timeout', { silentMs: Date.now() - this.lastIn });
          this.fail(this.sock);
        }
      }, inn);
    }
  }

  private write(buf: Buffer): void {
    if (this.sock && !this.sock.destroyed) this.sock.write(buf);
  }

  private fail(sock: Duplex): void {
    if (this.sock !== sock) return;
    if (this.state === 'connected' && Date.now() - this.connectedAt >= this.o.stableMs) this.attempt = 0;
    this.teardown();
    if (this.state === 'stopped') return;
    this.state = 'waiting';
    const delay = backoffDelay(this.attempt++, this.o.backoffBaseMs, this.o.backoffCapMs);
    this.o.logger.warn('stomp disconnected, reconnecting', { delayMs: delay, attempt: this.attempt });
    this.later(() => this.open(), delay);
  }

  private teardown(): void {
    if (this.hbOut) clearInterval(this.hbOut);
    if (this.hbIn) clearInterval(this.hbIn);
    this.hbOut = this.hbIn = null;
    const s = this.sock;
    this.sock = null;
    s?.destroy();
  }

  private later(f: () => void, ms: number) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      f();
    }, ms);
    this.timers.add(t);
    return t;
  }

  async stop(): Promise<void> {
    const wasConnected = this.state === 'connected';
    this.state = 'stopped';
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (wasConnected && this.sock) {
      this.write(encodeFrame('DISCONNECT', { receipt: 'bye' }));
      await new Promise((r) => setTimeout(r, 100));
    }
    this.teardown();
    this.o.logger.info('stomp stopped');
  }
}
