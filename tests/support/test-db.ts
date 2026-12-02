/**
 * A throwaway Supabase Postgres for integration tests: one Docker container
 * per caller on a random local port, with every migration in
 * `supabase/migrations/` applied in file-name order. Each test file gets its
 * own database, so test files and worktrees never share state.
 *
 * Needs Docker. Set GBTT_SKIP_DB_TESTS=1 to skip the database suites.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

export const TEST_DB_IMAGE = 'supabase/postgres:17.12.0.000';
const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url).pathname;

/**
 * The plain Postgres image has no `realtime` schema (the Realtime service
 * creates it on a real project). This is the part the policies in
 * 20261120100000_private_realtime.sql use, with the same columns, RLS and
 * grants as the local stack's Realtime v2.167. The schema belongs to
 * supabase_admin, so it runs as that role; postgres owns the table, as it
 * effectively does on a real project, so a migration can add policies.
 */
const REALTIME_STUB = `
set client_min_messages = warning;
do $$ begin
  if to_regclass('realtime.messages') is null then
    create schema if not exists realtime;
    create table realtime.messages (
      topic text not null, extension text not null, payload jsonb, event text, private boolean default false,
      inserted_at timestamp not null default now(), id uuid not null default gen_random_uuid(), primary key (id)
    );
    alter table realtime.messages enable row level security;
    alter table realtime.messages owner to postgres;
    create function realtime.topic() returns text language sql stable
      as 'select nullif(current_setting(''realtime.topic'', true), '''')::text';
    grant usage on schema realtime to anon, authenticated, service_role;
    grant select, insert, update on realtime.messages to anon, authenticated, service_role;
  end if;
end $$;
`;

export interface TestDb {
  url: string;
  /** connection as `postgres`, the role the worker uses (bypasses RLS) */
  sql: postgres.Sql;
  stop(): Promise<void>;
}

/** Why the database suites cannot run here, or null when they can. */
export function dbTestsUnavailable(): string | null {
  if (process.env.GBTT_SKIP_DB_TESTS === '1') return 'GBTT_SKIP_DB_TESTS=1';
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore', timeout: 10_000 });
    return null;
  } catch {
    return 'Docker is not running';
  }
}

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => join(MIGRATIONS, f));
}

export async function startTestDb(): Promise<TestDb> {
  const id = execFileSync('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=postgres', TEST_DB_IMAGE], { encoding: 'utf8' }).trim();
  const stopContainer = () => {
    try {
      execFileSync('docker', ['stop', '-t', '1', id], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  };
  try {
    const port = execFileSync('docker', ['port', id, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop();
    const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
    await waitUntilReady(id, url);
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    execFileSync('docker', ['exec', id, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-c', REALTIME_STUB], { stdio: ['ignore', 'ignore', 'inherit'] });
    for (const f of migrationFiles()) await sql.unsafe(readFileSync(f, 'utf8'));
    return {
      url,
      sql,
      async stop() {
        await sql.end({ timeout: 1 });
        stopContainer();
      },
    };
  } catch (e) {
    stopContainer();
    throw e;
  }
}

/** The image runs its init scripts on a temporary server, then restarts; wait for the real one. */
async function waitUntilReady(id: string, url: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const logs = execFileSync('docker', ['logs', id], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (logs.includes('init process complete')) {
      const probe = postgres(url, { max: 1, connect_timeout: 2, onnotice: () => {} });
      try {
        await probe`select 1`;
        return;
      } catch {
        // still starting
      } finally {
        await probe.end({ timeout: 1 });
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`test database ${id.slice(0, 12)} did not become ready`);
}

/**
 * Run `fn` as a Supabase API role (`anon` or `authenticated`) inside a
 * transaction that is always rolled back, the way PostgREST does it.
 */
export async function asRole<T>(sql: postgres.Sql, role: 'anon' | 'authenticated', fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let out: T | undefined;
  const rollback = new Error('rollback');
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`set local role ${role}`);
      out = await fn(tx);
      throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
  }
  return out as T;
}
