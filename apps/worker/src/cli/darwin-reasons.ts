/**
 * npm run darwin:reasons -- <file or directory>  — load the delay and
 * cancellation reason texts from Darwin's reference data (the
 * `*_ref_v*.xml.gz` file of the Darwin Timetable Files product) into the
 * worker's store. Given a directory, the newest reference file in it is used.
 * The running worker's publisher copies them to Supabase within the hour
 * (on its next location check), or at once after a restart.
 * Safe while the worker runs: one short transaction.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { londonParts } from '@gbtt/shared';
import { loadConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { createLogger } from '../log/logger.ts';
import { openDb } from '../db.ts';
import { parseReasonXml, pickRefFile, readRefFile, storeReasons } from '../darwin/reasons.ts';

const { positionals } = parseArgs({ allowPositionals: true });
const redactor = createRedactor(secretsFromEnv(process.env));
const cfg = loadConfig({ ...process.env, DATA_MODE: 'mock' });
const logger = createLogger({ redactor, level: cfg.logLevel, file: join(cfg.logDir, `darwin-reasons-${londonParts(Date.now()).date}.jsonl`) });
const out = (s: string) => process.stdout.write(s + '\n');

let code = 0;
try {
  if (positionals.length !== 1) throw new Error('usage: npm run darwin:reasons -- <ref file (.xml or .xml.gz) or a directory holding one>');
  const file = pickRefFile(positionals[0]!);
  const reasons = parseReasonXml(readRefFile(file));
  if (!reasons.length) throw new Error(`${file}: no LateRunningReasons or CancellationReasons found; is this a Darwin reference (ref) file?`);
  const db = openDb(cfg.dbPath);
  storeReasons(db, reasons);
  db.close();
  const late = reasons.filter((r) => r.kind === 'late').length;
  logger.info('darwin reasons loaded', { file, late, cancel: reasons.length - late });
  out(`${file}: ${late} late running and ${reasons.length - late} cancellation reasons stored`);
} catch (err) {
  code = 1;
  logger.error('darwin reasons load failed', { err });
  out(`failed: ${err instanceof Error ? err.message : String(err)}`);
}
process.exit(code);
