/**
 * The local Supabase stack from `supabase/config.toml` (ports 554xx): its URL,
 * keys and database URL, read from `supabase status`. These are the CLI's
 * shared local defaults, never the hosted project's.
 */
import { execFileSync } from 'node:child_process';

export interface Stack {
  apiUrl: string;
  dbUrl: string;
  anonKey: string;
  /** what the worker publishes Realtime with */
  serviceKey: string;
}

function status(): Record<string, string> | null {
  try {
    const out = execFileSync('npx', ['supabase', 'status', '-o', 'env'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const env: Record<string, string> = {};
    for (const m of out.matchAll(/^([A-Z_]+)="(.*)"$/gm)) env[m[1]!] = m[2]!;
    return env.API_URL ? env : null;
  } catch {
    return null;
  }
}

/** Starts the stack when it is not running (the first start pulls images and takes a few minutes). */
export function ensureStack(): Stack {
  let env = status();
  if (!env) {
    execFileSync('npx', ['supabase', 'start'], { stdio: 'inherit' });
    env = status();
  }
  if (!env?.ANON_KEY || !env.DB_URL) throw new Error('local Supabase stack did not report its keys; try `npx supabase stop && npx supabase start`');
  // a stack restarted from its saved volume keeps the migrations it had: apply newer ones (local stack only, idempotent)
  execFileSync('npx', ['supabase', 'migration', 'up'], { stdio: ['ignore', 'ignore', 'inherit'] });
  return { apiUrl: env.API_URL!, dbUrl: env.DB_URL, anonKey: env.ANON_KEY, serviceKey: env.SERVICE_ROLE_KEY ?? env.SECRET_KEY! };
}

/** The stack as the config passed it to the test workers. */
export function stack(): Stack {
  const raw = process.env.GBTT_E2E_STACK;
  if (!raw) throw new Error('GBTT_E2E_STACK is not set: run the suite with `npm run e2e`');
  return JSON.parse(raw) as Stack;
}
