/**
 * Worker configuration. Credentials are read ONLY from the environment
 * (`node --env-file-if-exists=.env` loads the git-ignored .env); nothing is
 * read from files or arguments. Milestone 2 adds optional Supabase keys: the
 * publisher's Postgres URL, and the project URL plus secret key for Realtime.
 * Milestone 3 adds the Darwin Push Port consumer, off unless DARWIN_ENABLED is set.
 */
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

export const DEFAULT_TOPICS = ['TRAIN_MVT_ALL_TOC', 'TD_ALL_SIG_AREA', 'VSTP_ALL'] as const;

export const configSchema = z.object({
  DATA_MODE: z.enum(['live', 'mock']).optional(),
  NR_USERNAME: z.string().trim().optional(),
  NR_PASSWORD: z.string().optional(),
  NR_STOMP_HOST: z.string().default('publicdatafeeds.networkrail.co.uk'),
  NR_STOMP_PORT: z.coerce.number().int().positive().default(61618),
  NR_STOMP_TLS: bool,
  NR_STOMP_CLIENT_ID: z.string().optional(),
  NR_TOPICS: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [...DEFAULT_TOPICS])),
  GBTT_DB_PATH: z.string().default('data/gbtt.sqlite'),
  GBTT_LOG_DIR: z.string().default('logs'),
  GBTT_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  GBTT_RECORD_RAW: bool,
  /** TD area ids for the pilot match rate, comma-separated; unset = the areas where SWR trains are most matches */
  GBTT_PILOT_TD_AREAS: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : undefined)),
  GBTT_RECORDINGS_DIR: z.string().default('recordings'),
  /** Supabase session pooler URL (postgres://...:5432/postgres); unset = the publisher is off */
  SUPABASE_DB_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || /^postgres(ql)?:\/\/[^\s]+$/.test(v)),
  /** Supabase project URL (https://<ref>.supabase.co); with the key below, turns on Realtime publishing */
  SUPABASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || /^https?:\/\/[^\s@]+$/.test(v)),
  /** secret (sb_secret_...) or legacy service-role key; never logged */
  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined),
  /** while tabs from before private Realtime channels are open: also serve them over the public `viewers` Presence and public channels */
  GBTT_REALTIME_PUBLIC: bool,
  /** milestone 3: consume Darwin Push Port from Kafka (default off: the worker is unchanged) */
  DARWIN_ENABLED: bool,
  DARWIN_KAFKA_USERNAME: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined),
  DARWIN_KAFKA_PASSWORD: z
    .string()
    .optional()
    .transform((v) => v || undefined),
  /** the consumer group the marketplace subscription allows (its ACL refuses any other group) */
  DARWIN_KAFKA_GROUP: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined),
  /** commit consumer offsets (default on); 0 for a dev run beside production in the same group */
  DARWIN_COMMIT: z
    .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
    .optional()
    .transform((v) => v === undefined || v === '' || v === 'true' || v === '1' || v === 'yes'),
});

export type RawConfig = z.infer<typeof configSchema>;

export interface WorkerConfig {
  mode: 'live' | 'mock';
  nr: { username?: string; password?: string; host: string; port: number; tls: boolean; clientId: string; topics: string[] };
  dbPath: string;
  logDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  recordRaw: boolean;
  recordingsDir: string;
  pilotTdAreas?: string[];
  /** the Supabase publisher's connection string; undefined = publisher off */
  supabaseDbUrl?: string;
  /** Realtime publishing; undefined unless both the project URL and the secret key are set */
  realtime?: { url: string; key: string; legacyPublic: boolean };
  /** Darwin Push Port consumer; undefined = off */
  darwin?: { username: string; password: string; groupId: string; commit: boolean };
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Keys of the schema (used by the M1-AC2 / M1-AC15 tests). */
export const CONFIG_KEYS = Object.keys(configSchema.shape);

export function loadConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const picked: Record<string, string | undefined> = {};
  for (const k of CONFIG_KEYS) picked[k] = env[k];
  const parsed = configSchema.safeParse(picked);
  if (!parsed.success) {
    // Report which keys are wrong, never their values.
    const keys = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(', ');
    throw new ConfigError(`invalid worker configuration for: ${keys}`);
  }
  const c = parsed.data;
  const haveCreds = Boolean(c.NR_USERNAME && c.NR_PASSWORD);
  // Live unless mock is asked for explicitly: a missing .env must stop the
  // service, never turn it into a demo that overwrites the reference data.
  const mode = c.DATA_MODE ?? 'live';
  if (mode === 'live' && !haveCreds) {
    throw new ConfigError('live mode needs NR_USERNAME and NR_PASSWORD in .env; set DATA_MODE=mock for demo data (see docs/runbook.md)');
  }
  let darwin: WorkerConfig['darwin'];
  if (c.DARWIN_ENABLED) {
    if (!c.DARWIN_KAFKA_USERNAME || !c.DARWIN_KAFKA_PASSWORD || !c.DARWIN_KAFKA_GROUP) {
      throw new ConfigError('DARWIN_ENABLED needs DARWIN_KAFKA_USERNAME, DARWIN_KAFKA_PASSWORD and DARWIN_KAFKA_GROUP in .env');
    }
    darwin = { username: c.DARWIN_KAFKA_USERNAME, password: c.DARWIN_KAFKA_PASSWORD, groupId: c.DARWIN_KAFKA_GROUP, commit: c.DARWIN_COMMIT };
  }
  return {
    mode,
    nr: {
      username: c.NR_USERNAME || undefined,
      password: c.NR_PASSWORD || undefined,
      host: c.NR_STOMP_HOST,
      port: c.NR_STOMP_PORT,
      tls: c.NR_STOMP_TLS,
      // one durable subscriber per client-id; derived, not secret-bearing
      clientId: c.NR_STOMP_CLIENT_ID ?? 'gbtt-feed-worker',
      topics: c.NR_TOPICS,
    },
    dbPath: c.GBTT_DB_PATH,
    logDir: c.GBTT_LOG_DIR,
    logLevel: c.GBTT_LOG_LEVEL,
    recordRaw: c.GBTT_RECORD_RAW,
    recordingsDir: c.GBTT_RECORDINGS_DIR,
    pilotTdAreas: c.GBTT_PILOT_TD_AREAS,
    supabaseDbUrl: c.SUPABASE_DB_URL,
    realtime: c.SUPABASE_URL && c.SUPABASE_SERVICE_ROLE_KEY ? { url: c.SUPABASE_URL, key: c.SUPABASE_SERVICE_ROLE_KEY, legacyPublic: c.GBTT_REALTIME_PUBLIC } : undefined,
    darwin,
  };
}
