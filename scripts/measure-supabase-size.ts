/**
 * Supabase size check for M2-AC21: publishes a copy of the worker's SQLite
 * into a throwaway Docker Postgres (all migrations applied) and prints the
 * size per table and of the database, before and after the retention job.
 *
 *   sqlite3 -readonly "file:data/gbtt.sqlite?mode=ro" ".backup /tmp/gbtt-copy.sqlite"
 *   node scripts/measure-supabase-size.ts /tmp/gbtt-copy.sqlite
 *
 * Never point it at the live file: it writes the scheduled window and meta rows.
 */
import { startTestDb } from '../tests/support/test-db.ts';
import { openDb } from '../apps/worker/src/db.ts';
import { Pipeline } from '../apps/worker/src/pipeline.ts';
import { londonParts } from '@gbtt/shared';
import { createLogger } from '../apps/worker/src/log/logger.ts';
import { createRedactor } from '../apps/worker/src/log/redact.ts';
import { materialiseWindow } from '../apps/worker/src/engine/scheduled-window.ts';
import { SupabasePublisher } from '../apps/worker/src/publish/supabase.ts';

const path = process.argv[2];
if (!path || path.includes('/gb-train-tracker/data/')) {
  process.stderr.write('usage: node scripts/measure-supabase-size.ts <copy of gbtt.sqlite>\n');
  process.exit(2);
}
const now = Date.now();
const db = openDb(path);
const pipeline = new Pipeline(db);
pipeline.trust.restore(londonParts(now).date);
const rows = pipeline.tick(now).rows;
const window = await materialiseWindow(db, pipeline.trust, now);
const tdb = await startTestDb();
const [base] = await tdb.sql`select pg_size_pretty(pg_database_size(current_database())) as db`;
const logger = createLogger({ redactor: createRedactor([]), stdout: false, sink: () => {}, level: 'info' });
const pub = new SupabasePublisher({
  url: tdb.url,
  db,
  logger,
  mode: 'live',
  positions: () => ({ rows, at: now }),
  heartbeat: () => ({ stats: pipeline.stats(rows), lastFeedAt: now }),
  stepTimeoutMs: 600_000,
});
const t0 = Date.now();
const ok = await pub.tick(now, { force: true });
const syncMs = Date.now() - t0;
await pub.stop();

const sizes = async (label: string) => {
  await tdb.sql`vacuum analyze`;
  const t = await tdb.sql`
    select c.relname as table, c.reltuples::bigint as rows, pg_size_pretty(pg_total_relation_size(c.oid)) as total, pg_total_relation_size(c.oid) as bytes
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' order by bytes desc`;
  const [d] = await tdb.sql`select pg_size_pretty(pg_database_size(current_database())) as db, pg_database_size(current_database()) as bytes`;
  process.stdout.write(`\n== ${label} ==\n`);
  for (const r of t) process.stdout.write(`${String(r.table).padEnd(18)} ${String(r.rows).padStart(8)} rows  ${String(r.total).padStart(8)}\n`);
  process.stdout.write(`pg_database_size   ${d!.db}\n`);
};
process.stdout.write(`published ok=${ok} in ${Math.round(syncMs / 1000)} s; ${pub.counters.rowsSent} rows; scheduled window added ${window.added} of ${window.candidates}; positions ${rows.length}\n`);
process.stdout.write(`empty database with all migrations: ${base!.db}\n`);
await sizes('after the first full publish');
await tdb.sql`select public.gbtt_retention()`;
await sizes('after gbtt_retention() (what pg_cron keeps)');
await tdb.sql`vacuum full`;
await sizes('after vacuum full');
await tdb.stop();
db.close();
