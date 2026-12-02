/**
 * The worker's real Realtime publisher (apps/worker/src/publish/realtime.ts)
 * on its real supabase-js transport, pointed at the local stack. The test
 * sets the positions it publishes; everything else (reading what browsers
 * announced through `live_watched`, private channels, per-channel deltas,
 * the `pos` payload) is the worker's own code.
 */
import { openDb } from '../../apps/worker/src/db.ts';
import { memoryLogger } from '../../apps/worker/src/log/logger.ts';
import { createRedactor } from '../../apps/worker/src/log/redact.ts';
import type { PositionRow } from '../../apps/worker/src/engine/positions.ts';
import { RealtimePublisher, supabaseTransport, type ServiceInfo } from '../../apps/worker/src/publish/realtime.ts';
import type { Stack } from './stack.ts';

export interface TestPublisher {
  pub: RealtimePublisher;
  rows: PositionRow[];
  info: Map<string, ServiceInfo>;
  /** wait until browsers have announced all of these channels and the worker has read them */
  watching(channels: string[], timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

export async function startPublisher(stack: Stack, rows: PositionRow[], info: Map<string, ServiceInfo>): Promise<TestPublisher> {
  const log = memoryLogger(createRedactor([stack.serviceKey]));
  const transport = await supabaseTransport(stack.apiUrl, stack.serviceKey, log.logger);
  let watched = new Set<string>();
  const read = transport.watched.bind(transport);
  transport.watched = async (since) => {
    const ans = await read(since);
    if (ans?.channels) watched = new Set(ans.channels);
    return ans;
  };
  const db = openDb(':memory:');
  const t: TestPublisher = {
    rows,
    info,
    pub: null as unknown as RealtimePublisher,
    async watching(channels, timeoutMs = 15_000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        if (channels.every((c) => watched.has(c))) return;
        if (Date.now() > end) throw new Error(`publisher never saw viewers on ${channels.join(', ')}; watching ${[...watched].join(', ') || 'nothing'}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async stop() {
      await t.pub.stop();
      db.close();
    },
  };
  t.pub = new RealtimePublisher({
    transport,
    db,
    logger: log.logger,
    positions: () => ({ rows: t.rows, at: Date.now() }),
    serviceInfo: (id) => t.info.get(id) ?? null,
    // the worker reads every 5 s; faster here so a test does not wait for it
    watchPollMs: 1000,
  });
  t.pub.start();
  const end = Date.now() + 15_000;
  while (t.pub.stats()['realtime.connected'] !== 1) {
    if (Date.now() > end) throw new Error('worker publisher could not join the local Realtime');
    await new Promise((r) => setTimeout(r, 100));
  }
  return t;
}
