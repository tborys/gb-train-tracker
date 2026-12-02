/**
 * Darwin Push Port Kafka consumer (milestone 3).
 *
 * - Confluent Cloud, SASL PLAIN over TLS; credentials only from the env, never logged
 * - offsets are committed in the configured consumer group only by `commit()`, which the
 *   worker calls after the store has flushed: a crash replays a few seconds of messages
 *   (the writes are idempotent) rather than losing them. `commit: false` never commits
 *   (dev runs share the one consumer group the marketplace ACL allows)
 * - batches go to `onBatch` as plain strings; the handler is synchronous and
 *   the consumer yields to the event loop between chunks, so TRUST/TD keep flowing
 * - a crash the client does not retry itself restarts the consumer with
 *   exponential backoff and jitter (the STOMP client's backoff, capped at 60 s)
 * - kafkajs log lines go through our redacting logger
 */
import { Kafka, logLevel, type Consumer, type EachBatchPayload, type LogEntry } from 'kafkajs';
import type { Logger } from '../log/logger.ts';
import { backoffDelay } from '../stomp/backoff.ts';

export const DARWIN_BROKERS = ['pkc-z3p1v0.europe-west2.gcp.confluent.cloud:9092'];
export const DARWIN_TOPIC = 'prod-1010-Darwin-Train-Information-Push-Port-IIII2_0-JSON';
/** messages handled per synchronous chunk before yielding to the event loop */
export const DARWIN_CHUNK = 200;

export interface KafkaAuth {
  brokers: string[];
  username: string;
  password: string;
  clientId: string;
  logger?: Logger;
}

export function darwinKafka(a: KafkaAuth): Kafka {
  const log = a.logger;
  return new Kafka({
    clientId: a.clientId,
    brokers: a.brokers,
    ssl: true,
    sasl: { mechanism: 'plain', username: a.username, password: a.password },
    connectionTimeout: 10_000,
    retry: { retries: 8, initialRetryTime: 500, maxRetryTime: 30_000 },
    logLevel: log ? logLevel.WARN : logLevel.NOTHING,
    logCreator: () => (e: LogEntry) => {
      if (!log) return;
      const { message, ...rest } = e.log;
      const fields = { kafka: e.namespace, ...rest };
      if (e.level === logLevel.ERROR) log.error(`kafka: ${message}`, fields);
      else log.warn(`kafka: ${message}`, fields);
    },
  });
}

export type DarwinState = 'idle' | 'connecting' | 'running' | 'waiting' | 'stopped';

export interface DarwinConsumerOptions {
  auth: KafkaAuth;
  groupId: string;
  topic?: string;
  logger: Logger;
  /** synchronous handler for one chunk of message values (Push Port envelopes as text); `now` is wall time */
  onBatch: (values: string[], now: number) => void;
  /** false = never commit offsets (default true) */
  commit?: boolean;
  /** test hook */
  kafka?: Pick<Kafka, 'consumer'>;
}

export class DarwinConsumer {
  private readonly o: DarwinConsumerOptions;
  private consumer: Consumer | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lagByPartition = new Map<number, number>();
  /** next offset to commit per partition, for messages already handed to onBatch */
  private handled = new Map<number, string>();
  private topic: string;
  state: DarwinState = 'idle';
  starts = 0;
  restarts = 0;
  /** Kafka timestamp of the newest message handled (ms) */
  newestMessageAt = 0;

  constructor(o: DarwinConsumerOptions) {
    this.o = o;
    this.topic = o.topic ?? DARWIN_TOPIC;
  }

  /** messages behind the high watermark, summed over partitions (as of each partition's last batch) */
  get lag(): number {
    let n = 0;
    for (const v of this.lagByPartition.values()) n += v;
    return n;
  }

  start(): void {
    if (this.state === 'stopped') return;
    void this.connect();
  }

  private async connect(): Promise<void> {
    this.state = 'connecting';
    this.starts++;
    const kafka = this.o.kafka ?? darwinKafka({ ...this.o.auth, logger: this.o.logger });
    const consumer = kafka.consumer({ groupId: this.o.groupId, sessionTimeout: 45_000, heartbeatInterval: 3_000 });
    this.consumer = consumer;
    consumer.on(consumer.events.CRASH, (ev) => {
      const { error, restart } = ev.payload as { error: Error; restart: boolean };
      this.o.logger.warn('darwin consumer crashed', { err: error, kafkaRestarts: restart });
      // kafkajs restarts retriable crashes itself; anything else we restart with backoff
      if (!restart) this.scheduleRestart();
    });
    consumer.on(consumer.events.GROUP_JOIN, () => {
      this.state = 'running';
      this.o.logger.info('darwin consumer joined group', { commit: this.o.commit !== false });
    });
    try {
      await consumer.connect();
      await consumer.subscribe({ topic: this.topic, fromBeginning: false });
      await consumer.run({ autoCommit: false, eachBatchAutoResolve: false, eachBatch: (p) => this.eachBatch(p) });
      this.attempt = 0;
    } catch (err) {
      this.o.logger.warn('darwin consumer failed to start', { err });
      this.scheduleRestart();
    }
  }

  private async eachBatch({ batch, resolveOffset, heartbeat, isRunning, isStale }: EachBatchPayload): Promise<void> {
    const msgs = batch.messages;
    for (let i = 0; i < msgs.length; i += DARWIN_CHUNK) {
      if (!isRunning() || isStale()) return;
      const chunk = msgs.slice(i, i + DARWIN_CHUNK);
      const values: string[] = [];
      for (const m of chunk) if (m.value) values.push(m.value.toString('utf8'));
      try {
        this.o.onBatch(values, Date.now());
      } catch (err) {
        // a handler bug must not stop the feed; the handler counts its own errors
        this.o.logger.error('darwin batch handler failed', { err });
      }
      const last = chunk[chunk.length - 1]!;
      resolveOffset(last.offset);
      this.handled.set(batch.partition, String(BigInt(last.offset) + 1n));
      this.newestMessageAt = Math.max(this.newestMessageAt, Number(last.timestamp) || 0);
      await heartbeat();
      await new Promise<void>((r) => setImmediate(r));
    }
    this.lagByPartition.set(batch.partition, Number(batch.offsetLag()) || 0);
  }

  /** Commit the offsets of every message handled so far. Call only after its data is written. */
  async commit(): Promise<void> {
    if (this.o.commit === false || !this.consumer || this.state !== 'running' || !this.handled.size) return;
    const offsets = [...this.handled].map(([partition, offset]) => ({ topic: this.topic, partition, offset }));
    this.handled.clear();
    try {
      await this.consumer.commitOffsets(offsets);
    } catch (err) {
      // after a rebalance the partition may be someone else's; the next commit or a replay covers it
      this.o.logger.warn('darwin offset commit failed', { err });
    }
  }

  private scheduleRestart(): void {
    if (this.state === 'stopped' || this.timer) return;
    this.state = 'waiting';
    const delay = backoffDelay(this.attempt++);
    this.restarts++;
    this.o.logger.info('darwin consumer restarting', { inMs: delay, attempt: this.attempt });
    const old = this.consumer;
    this.consumer = null;
    this.handled.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      void (async () => {
        await old?.disconnect().catch(() => undefined);
        if (this.state !== 'stopped') await this.connect();
      })();
    }, delay);
  }

  async stop(): Promise<void> {
    this.state = 'stopped';
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.consumer?.disconnect().catch(() => undefined);
    this.consumer = null;
  }
}
