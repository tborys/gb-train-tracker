import type { ShareConfig } from './share-client.ts';
import { dataMode } from './source.ts';

/**
 * What the browser needs to share: the mode, and in Supabase mode the public
 * URL and anon key. GBTT_REALTIME=off is the Realtime kill switch
 * (docs/security.md): the map and share pages poll the CDN cached API instead
 * of opening Realtime sockets, so no Realtime connections or messages are used.
 */
export function shareConfig(env: Record<string, string | undefined> = process.env): ShareConfig {
  const mode = dataMode(env);
  if (mode === 'mock') return { mode: 'mock' };
  if (mode === 'supabase') {
    const url = env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL;
    const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.SUPABASE_ANON_KEY;
    if (url && anonKey) return realtimeOff(env) ? { mode: 'supabase', url, anonKey, realtime: false } : { mode: 'supabase', url, anonKey };
  }
  return { mode: 'off' };
}

export function realtimeOff(env: Record<string, string | undefined> = process.env): boolean {
  return ['off', '0', 'false'].includes((env.GBTT_REALTIME ?? '').trim().toLowerCase());
}
