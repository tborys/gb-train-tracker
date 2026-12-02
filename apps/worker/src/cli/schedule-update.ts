/**
 * npm run schedule:update  — download today's SCHEDULE update file and apply it
 * to the local store. Safe to run while the worker is running (see
 * schedule/update.ts). launchd runs it daily at 05:30 (uk.gbtt.schedule-update).
 *
 * Options:
 *   --day mon..sun   which weekday's file (default: today, UK time)
 *   --file <path>    apply a file already on disk instead of downloading
 *
 * Exit codes: 0 applied or already applied; 2 a day was missed (run a full
 * `npm run refdata`); 3 the file is older than the store (today's file is not
 * published yet; try again later); 1 any other error.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { londonParts } from '@gbtt/shared';
import { loadConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { createLogger } from '../log/logger.ts';
import { openDb } from '../db.ts';
import { downloadToFile, NR_FILES } from '../refdata/download.ts';
import { readScheduleHeader } from '../schedule/store.ts';
import { applyScheduleUpdate, isUpdateDay, lastSequence, updateDayFor } from '../schedule/update.ts';

const { values } = parseArgs({ options: { day: { type: 'string' }, file: { type: 'string' } } });
const redactor = createRedactor(secretsFromEnv(process.env));
// credentials are only needed to download; --file works without them
const cfg = loadConfig({ ...process.env, DATA_MODE: values.file ? 'mock' : 'live' });
const logger = createLogger({ redactor, level: cfg.logLevel, file: join(cfg.logDir, `schedule-update-${londonParts(Date.now()).date}.jsonl`) });
const raw = join('data', 'raw');
const out = (s: string) => process.stdout.write(s + '\n');

let code = 0;
try {
  const day = values.day ?? updateDayFor(Date.now());
  if (!isUpdateDay(day)) throw new Error(`--day must be one of mon..sun, not ${day}`);
  let path = values.file;
  if (!path) {
    if (!cfg.nr.username || !cfg.nr.password) throw new Error('NR_USERNAME / NR_PASSWORD are not set in .env (see docs/runbook.md)');
    path = join(raw, `schedule-update-${day}.json.gz`);
    logger.info('downloading SCHEDULE update', { day });
    await downloadToFile(NR_FILES.scheduleUpdate(day), path, { username: cfg.nr.username, password: cfg.nr.password });
  }
  const db = openDb(cfg.dbPath);
  // Stores loaded before sequences were recorded: the full extract they were loaded from is the baseline.
  let baselineSequence: number | null = null;
  const full = join(raw, 'schedule-full.json.gz');
  if (lastSequence(db) === null && existsSync(full)) {
    baselineSequence = (await readScheduleHeader(full))?.sequence ?? null;
    logger.warn('no schedule sequence recorded yet; using the full extract on disk as the baseline', { baselineSequence });
  }
  const r = await applyScheduleUpdate(db, path, { baselineSequence });
  db.close();
  switch (r.status) {
    case 'applied':
      if (r.previous === null) logger.warn('SCHEDULE update applied without a previous sequence to check against; a missed day would not be detected this time', { sequence: r.sequence });
      logger.info('SCHEDULE update applied', { day, sequence: r.sequence, previous: r.previous, counts: r.counts });
      out(`schedule update ${r.sequence} (${day}) applied: ${r.counts.schedules} schedules, ${r.counts.deletes} deletes, ${r.counts.malformed} malformed`);
      break;
    case 'already-applied':
      logger.info('SCHEDULE update already applied; nothing to do', { day, sequence: r.sequence });
      out(`schedule update ${r.sequence} (${day}) was already applied`);
      break;
    case 'stale':
      code = 3;
      logger.error('SCHEDULE update file is older than the store: today\'s file is probably not published yet; run npm run schedule:update again later', { day, sequence: r.sequence, last: r.last });
      out(`schedule update file ${r.sequence} is older than the store (${r.last}); not applied. Try again later.`);
      break;
    case 'gap':
      code = 2;
      logger.error('SCHEDULE UPDATE MISSED: a daily file was skipped, the store is out of date. Run a full reload: npm run refdata', { day, sequence: r.sequence, last: r.last, missed: r.missed });
      out(`MISSED ${r.missed} daily schedule update(s): store has ${r.last}, file is ${r.sequence}. Not applied. Run a full reload: npm run refdata`);
      break;
    case 'bad-file':
      code = 1;
      logger.error('SCHEDULE update file rejected', { day, reason: r.reason });
      out(`schedule update file rejected: ${r.reason}`);
      break;
  }
} catch (err) {
  code = 1;
  logger.error('schedule update failed', { err });
}
process.exit(code);
