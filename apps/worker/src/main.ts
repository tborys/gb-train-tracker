/**
 * Feed worker entry point.
 *
 *   npm run worker                 live (exits with a config error without NR credentials)
 *   DATA_MODE=mock npm run worker  demo data through the real pipeline
 *   npm run smoke [-- --minutes 10]  run for N minutes, then print a summary
 *
 * Outbound connections only (STOMP to Network Rail in live mode, one Postgres
 * connection to Supabase when SUPABASE_DB_URL is set, and one Realtime
 * WebSocket, plus a small REST call every 5 s to read what browsers watch, when
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set, and Kafka to
 * the Rail Data Marketplace when DARWIN_ENABLED is set). The worker
 * opens no listening ports. All logging goes through the redacting logger.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { londonParts, MIN } from '@gbtt/shared';
import { loadConfig, type WorkerConfig } from './config/config.ts';
import { createRedactor, secretsFromEnv } from './log/redact.ts';
import { createLogger, type Logger } from './log/logger.ts';
import { openDb } from './db.ts';
import { Pipeline } from './pipeline.ts';
import { HEARTBEAT_INTERVAL_MS, POSITION_INTERVAL_MS } from './engine/writer.ts';
import type { PositionRow } from './engine/positions.ts';
import { StompClient } from './stomp/client.ts';
import { TopicCounters } from './stomp/counters.ts';
import { RawRecorder } from './stomp/recorder.ts';
import { MockFeed } from './mock/feed.ts';
import { SupabasePublisher } from './publish/supabase.ts';
import { RealtimePublisher, supabaseTransport } from './publish/realtime.ts';
import { materialiseWindow, SCHEDULED_INTERVAL_MS } from './engine/scheduled-window.ts';
import { DARWIN_BROKERS, DarwinConsumer } from './darwin/consumer.ts';
import { DarwinFeed } from './darwin/feed.ts';

/** how often queued Darwin updates are written to SQLite (then their offsets are committed) */
export const DARWIN_FLUSH_MS = 2_000;

export interface RunOptions {
  smokeMinutes?: number;
}

export async function run(cfg: WorkerConfig, logger: Logger, opts: RunOptions = {}): Promise<void> {
  const started = Date.now();
  logger.info('worker starting', {
    mode: cfg.mode,
    dbPath: cfg.dbPath,
    topics: cfg.nr.topics,
    host: cfg.mode === 'live' ? cfg.nr.host : undefined,
    smokeMinutes: opts.smokeMinutes,
    darwin: Boolean(cfg.darwin && cfg.mode === 'live'),
    pid: process.pid,
  });
  const db = openDb(cfg.dbPath);
  const feed = cfg.mode === 'mock' ? new MockFeed() : null;
  if (feed) {
    feed.seedReference(db);
    logger.info('mock mode: demo reference data seeded', { smartRows: feed.smartRows.length });
  }
  const pipeline = new Pipeline(db, { pilotTdAreas: cfg.pilotTdAreas, darwin: Boolean(cfg.darwin && cfg.mode === 'live') });
  const restored = pipeline.trust.restore(londonParts(Date.now()).date);
  if (restored) logger.info('live state restored from SQLite', { services: restored });
  pipeline.housekeeping(Date.now()); // drop restored services whose schedule ended long ago
  const counters = new TopicCounters(cfg.nr.topics, started);
  const recorder = cfg.recordRaw ? new RawRecorder(cfg.recordingsDir) : null;
  let lastRows: PositionRow[] = [];
  let lastRowsAt = started;
  let errors = 0;
  // newest feed message (live): the web shows "Live data paused" when it is over 2 min old
  let lastFeedAt = started;

  const onMessage = (topic: string, body: string) => {
    const now = Date.now();
    lastFeedAt = now;
    counters.inc(topic);
    recorder?.write(topic, body, now);
    try {
      pipeline.handle(topic, body, now);
    } catch (err) {
      errors++;
      pipeline.metrics.inc('pipeline.errors');
      if (errors <= 20 || errors % 1000 === 0) logger.error('message processing failed', { topic, err, errors });
    }
  };

  const timers: Array<ReturnType<typeof setInterval>> = [];
  let client: StompClient | null = null;
  // milestone 3: Darwin Push Port; off (the default) leaves the worker exactly as before
  const darwinFeed = cfg.darwin && cfg.mode === 'live' ? new DarwinFeed(db, pipeline.metrics) : null;
  if (cfg.darwin && cfg.mode !== 'live') logger.info('DARWIN_ENABLED ignored in mock mode');
  const darwin: DarwinConsumer | null =
    darwinFeed && cfg.darwin
      ? new DarwinConsumer({
          auth: { brokers: DARWIN_BROKERS, username: cfg.darwin.username, password: cfg.darwin.password, clientId: 'gbtt-feed-worker' },
          groupId: cfg.darwin.groupId,
          commit: cfg.darwin.commit,
          logger: logger.child({ c: 'darwin' }),
          onBatch: (values, now) => {
            counters.inc('DARWIN', values.length);
            darwinFeed.handle(values, now);
          },
        })
      : null;
  if (cfg.mode === 'live') {
    client = new StompClient({
      host: cfg.nr.host,
      port: cfg.nr.port,
      tls: cfg.nr.tls,
      login: cfg.nr.username!,
      passcode: cfg.nr.password!,
      clientId: cfg.nr.clientId,
      topics: cfg.nr.topics,
      logger: logger.child({ c: 'stomp' }),
      onMessage,
    });
    client.start();
  } else if (feed) {
    let last = Date.now();
    const backfill = feed.messagesBetween(last - 8 * 60 * MIN, last, true);
    for (const m of backfill) {
      counters.inc(m.topic, 0);
      pipeline.handle(m.topic, m.body, m.at);
    }
    logger.info('mock mode: replayed backfill', { messages: backfill.length });
    timers.push(
      setInterval(() => {
        const now = Date.now();
        for (const m of feed.messagesBetween(last, now)) onMessage(m.topic, m.body);
        last = now;
      }, 1000),
    );
  }

  const writePositions = () => {
    const t0 = Date.now();
    let r: ReturnType<Pipeline['tick']>;
    try {
      r = pipeline.tick(t0);
    } catch (err) {
      pipeline.metrics.inc('db.batch_errors');
      logger.error('position batch failed', { err });
      return;
    }
    if (r.failed) logger.warn('position rows skipped', { failed: r.failed });
    lastRows = r.rows;
    lastRowsAt = t0;
    void realtime?.onPositions();
    pipeline.metrics.inc('db.batches');
    if (Date.now() - t0 > 1000) logger.warn('slow position batch', { ms: Date.now() - t0, rows: r.rows.length });
  };
  const buildStats = (): Record<string, number> => ({
    ...pipeline.stats(lastRows),
    ...prefixed(counters.total(), 'msgs_total.'),
    ...publisher?.stats(),
    ...realtime?.stats(),
    ...darwinFeed?.stats(),
  });
  // milestone 2: mirror to Supabase when configured; unset keeps the milestone 1 behaviour exactly
  const publisher: SupabasePublisher | null = cfg.supabaseDbUrl
    ? new SupabasePublisher({
        url: cfg.supabaseDbUrl,
        db,
        logger: logger.child({ c: 'supabase' }),
        mode: cfg.mode,
        positions: () => ({ rows: lastRows, at: lastRowsAt }),
        heartbeat: () => ({ stats: buildStats(), lastFeedAt: cfg.mode === 'live' ? lastFeedAt : undefined }),
      })
    : null;
  // Broadcast to open maps, only on channels browsers announced; unset keeps the worker as it was
  const realtime: RealtimePublisher | null = cfg.realtime
    ? new RealtimePublisher({
        transport: await supabaseTransport(cfg.realtime.url, cfg.realtime.key, logger.child({ c: 'realtime' })),
        db,
        logger: logger.child({ c: 'realtime' }),
        positions: () => ({ rows: lastRows, at: lastRowsAt }),
        legacyPublic: cfg.realtime.legacyPublic,
      })
    : null;
  let windowRunning = false;
  const scheduledWindow = async () => {
    if (windowRunning) return;
    windowRunning = true;
    try {
      const r = await materialiseWindow(db, pipeline.trust, Date.now());
      logger.info('scheduled window materialised', r);
    } catch (err) {
      logger.warn('scheduled window failed', { err });
    } finally {
      windowRunning = false;
    }
  };
  const heartbeat = () => {
    darwinFeed?.roll(Date.now(), { lag: darwin?.lag, newestAt: darwin?.newestMessageAt });
    const stats = buildStats();
    pipeline.writer.heartbeat(Date.now(), cfg.mode, stats, cfg.mode === 'live' ? lastFeedAt : undefined);
    logger.info('stats', {
      stats,
      metrics: pipeline.metrics.snapshot(),
      stomp: client ? { state: client.state, reconnects: client.reconnects } : undefined,
      darwin: darwin ? { state: darwin.state, restarts: darwin.restarts, lastFlushMs: darwinFeed?.store.lastFlushMs } : undefined,
    });
  };
  writePositions();
  heartbeat();
  timers.push(setInterval(writePositions, POSITION_INTERVAL_MS));
  timers.push(setInterval(heartbeat, HEARTBEAT_INTERVAL_MS));
  if (publisher) {
    await scheduledWindow();
    timers.push(setInterval(() => void scheduledWindow(), SCHEDULED_INTERVAL_MS));
    publisher.start();
    logger.info('supabase publisher started');
  }
  realtime?.start();
  if (darwin && darwinFeed) {
    darwin.start();
    timers.push(
      setInterval(() => {
        try {
          darwinFeed.store.flush();
        } catch (err) {
          logger.error('darwin flush failed', { err });
          return; // nothing written, so nothing committed: the messages replay after a restart
        }
        void darwin.commit();
      }, DARWIN_FLUSH_MS),
    );
  }
  timers.push(
    setInterval(() => {
      const r = counters.roll(Date.now());
      if (r) logger.info('feed counts per minute', r);
    }, 1000),
  );
  timers.push(
    setInterval(() => {
      pipeline.housekeeping(Date.now());
      if (darwinFeed) {
        try {
          const pruned = darwinFeed.housekeeping(Date.now());
          logger.info('darwin rows', { ...darwinFeed.store.counts(), pruned });
        } catch (err) {
          logger.warn('darwin housekeeping failed', { err });
        }
      }
      // every TD area once an hour (cumulative since start); the heartbeat carries only the pilot areas
      logger.info('td match per area', { pilotAreas: pipeline.pilotAreas(), areas: pipeline.areaStats() });
    }, 60 * MIN),
  );

  await new Promise<void>((resolve) => {
    const stop = (why: string) => {
      logger.info('worker stopping', { why });
      resolve();
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
    if (opts.smokeMinutes) setTimeout(() => stop('smoke duration reached'), opts.smokeMinutes * MIN);
  });

  for (const t of timers) clearInterval(t);
  await client?.stop();
  await darwin?.stop();
  darwinFeed?.store.flush();
  await recorder?.close();
  await realtime?.stop();
  await publisher?.stop();
  writePositions();
  const summary = {
    mode: cfg.mode,
    minutes: Math.round((Date.now() - started) / 600) / 100,
    messagesByTopic: counters.total(),
    positionedTrains: lastRows.length,
    byMethod: pipeline.stats(lastRows),
    reconnects: client?.reconnects ?? 0,
    errors,
  };
  logger.info('worker stopped', { summary });
  db.close();
  if (opts.smokeMinutes !== undefined) {
    process.stdout.write('\n=== smoke test summary ===\n');
    process.stdout.write(`mode: ${summary.mode}, ran ${summary.minutes} min\n`);
    for (const [t, n] of Object.entries(summary.messagesByTopic)) process.stdout.write(`  ${t}: ${n} messages\n`);
    process.stdout.write(`positioned trains: ${summary.positionedTrains} (live TD ${summary.byMethod.td_berth}, estimated ${summary.byMethod.trust_interp! + summary.byMethod.darwin_interp! + summary.byMethod.trust_at!})\n`);
    process.stdout.write(`TD match in the pilot areas (${pipeline.pilotAreas().join(', ') || 'none yet'}) ${summary.byMethod.td_match_pct_pilot}% of ${summary.byMethod.td_headcode_steps_pilot} steps\n`);
    process.stdout.write(`TD match ${summary.byMethod.td_match_pct}%, activations resolved ${summary.byMethod.activation_resolved_pct}%, reconnects ${summary.reconnects}, errors ${summary.errors}\n`);
  }
}

function prefixed(o: Record<string, number>, p: string): Record<string, number> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [p + k, v]));
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { smoke: { type: 'boolean' }, minutes: { type: 'string' } }, allowPositionals: false });
  const redactor = createRedactor(secretsFromEnv(process.env));
  let cfg: WorkerConfig;
  try {
    cfg = loadConfig(process.env);
  } catch (err) {
    process.stderr.write(`${redactor.redactString((err as Error).message)}\n`);
    process.exit(2);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // one worker file per London day, so a long run rotates at midnight
  const file = values.smoke ? join(cfg.logDir, `smoke-${stamp}.jsonl`) : () => join(cfg.logDir, `worker-${londonParts(Date.now()).date}.jsonl`);
  const logger = createLogger({ redactor, level: cfg.logLevel, file });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { err });
    process.exit(1);
  });
  const smokeMinutes = values.smoke ? Math.max(1, Number(values.minutes ?? 10) || 10) : undefined;
  if (values.smoke) process.stdout.write(`smoke test: ${smokeMinutes} min, mode ${cfg.mode}, log ${file}\n`);
  await run(cfg, logger, { smokeMinutes });
  // realtime-js leaves a 10 s timer behind after disconnect(); logs are written synchronously, so do not wait for it
  setTimeout(() => process.exit(0), 1000).unref();
}

if (import.meta.main) await main();
