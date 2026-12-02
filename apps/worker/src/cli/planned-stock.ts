/**
 * npm run schedule:planned-stock [file ...]  — one-off backfill of the planned
 * stock (power type, timing load) into a store loaded before it was kept, then
 * onto the services already materialised. Safe while the worker runs (see
 * schedule/planned-stock.ts); running it twice changes nothing.
 *
 * Files default to data/raw/schedule-full.json.gz. If daily updates were
 * applied after that extract, list them after it, oldest first.
 * VSTP schedules received before the upgrade stay without stock.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { londonParts } from '@gbtt/shared';
import { loadConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { createLogger } from '../log/logger.ts';
import { openDb } from '../db.ts';
import { backfillServiceStock, loadPlannedStock } from '../schedule/planned-stock.ts';
import { readScheduleHeader, ScheduleStore } from '../schedule/store.ts';
import { lastSequence } from '../schedule/update.ts';

const { positionals } = parseArgs({ allowPositionals: true });
const redactor = createRedactor(secretsFromEnv(process.env));
const cfg = loadConfig({ ...process.env, DATA_MODE: 'mock' });
const logger = createLogger({ redactor, level: cfg.logLevel, file: join(cfg.logDir, `planned-stock-${londonParts(Date.now()).date}.jsonl`) });
const out = (s: string) => process.stdout.write(s + '\n');

let code = 0;
try {
  const files = positionals.length ? positionals : [join('data', 'raw', 'schedule-full.json.gz')];
  const db = openDb(cfg.dbPath);
  const applied = lastSequence(db);
  const newest = Math.max(...(await Promise.all(files.map(async (f) => (await readScheduleHeader(f))?.sequence ?? -1))));
  if (applied !== null && newest < applied) {
    out(`warning: the store is at schedule sequence ${applied} but the newest file given is ${newest}; pass the daily updates applied since, oldest first`);
  }
  const t0 = Date.now();
  for (const f of files) {
    const c = await loadPlannedStock(db, f);
    logger.info('planned stock loaded', { file: f, ...c });
    out(`${f}: ${c.schedules} schedules read, ${c.updated} stored rows updated`);
  }
  const s = await backfillServiceStock(db, new ScheduleStore(db), Date.now());
  logger.info('planned stock copied to services', { ...s });
  out(`services: ${s.missing} without stock, ${s.updated} filled from their schedule`);
  out(`done in ${Math.round((Date.now() - t0) / 1000)} s`);
  db.close();
} catch (err) {
  code = 1;
  logger.error('planned stock backfill failed', { err });
  out(`failed: ${err instanceof Error ? err.message : String(err)}`);
}
process.exit(code);
