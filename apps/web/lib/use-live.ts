'use client';

/** The thin React side of the live layer: one {@link LiveClient} per tab, channels debounced. */
import { useEffect, useRef, useState } from 'react';
import type { PosPayload } from '@gbtt/shared';
import { LiveClient, type LiveStatus } from './live-client.ts';
import { LatencyLog } from './live.ts';
import type { ShareConfig } from './share-client.ts';

const DEBOUNCE_MS = 400;
const OFF: LiveStatus = { connected: false, joined: new Set() };

const latency = new LatencyLog();

/**
 * Client debug log. Quiet unless `localStorage.gbttDebug = '1'`; the live
 * latency is always readable from the console as `gbttLive.latency()`.
 */
export function liveDebug(msg: string, data?: Record<string, unknown>): void {
  try {
    if (globalThis.localStorage?.getItem('gbttDebug') === '1') console.debug(`[gbtt live] ${msg}`, data ?? '');
  } catch {
    /* storage blocked */
  }
}

if (typeof window !== 'undefined') (window as unknown as { gbttLive: unknown }).gbttLive = { latency: () => latency.stats() };

/**
 * Watch `channels` over Realtime while `config` is a Supabase config with Realtime on.
 * Returns which channels are joined; anything not joined should keep polling.
 */
export function useLiveChannels(config: ShareConfig | undefined, channels: readonly string[], onPos: (channel: string, p: PosPayload) => void): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>(OFF);
  const clientRef = useRef<LiveClient | null>(null);
  const onPosRef = useRef(onPos);
  useEffect(() => {
    onPosRef.current = onPos;
  }, [onPos]);

  // No socket until there is something to watch: the national view polls the
  // CDN cached snapshot, so most visitors never use a Realtime connection
  // (free tier: 200 concurrent connections, docs/security.md).
  const live = config?.mode === 'supabase' && config.realtime !== false && channels.length > 0;
  const url = live ? config.url : null;
  const anonKey = live ? config.anonKey : null;
  useEffect(() => {
    if (!url || !anonKey) return;
    let wasConnected = false;
    const client = new LiveClient({
      url,
      anonKey,
      onPos: (ch, p) => {
        if (typeof p?.t === 'number') {
          const ms = Date.now() - p.t;
          latency.add(ms);
          liveDebug('pos', { ch, ms, trains: p.trains?.length ?? 0, gone: p.gone?.length ?? 0 });
        }
        onPosRef.current(ch, p);
      },
      onStatus: (s) => {
        if (s.connected !== wasConnected) liveDebug(s.connected ? 'socket up' : 'socket down, polling instead', { joined: s.joined.size, latency: latency.stats() });
        wasConnected = s.connected;
        setStatus(s);
      },
    });
    clientRef.current = client;
    return () => {
      clientRef.current = null;
      setStatus(OFF);
      void client.close();
    };
  }, [url, anonKey]);

  const key = channels.join(',');
  useEffect(() => {
    const t = setTimeout(() => clientRef.current?.setChannels(key ? key.split(',') : []), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [key, url, anonKey]);

  return status;
}
