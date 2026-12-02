/**
 * npm run refdata  — download and load reference data into the local store.
 *
 * Needs NR_USERNAME / NR_PASSWORD in .env for CORPUS, SMART and SCHEDULE
 * (read from the environment only). NaPTAN is a public download. BPLAN is
 * loaded from data/raw/bplan.txt if you have placed it there.
 *
 * Options: --skip-download (load files already in data/raw), --no-schedule
 */
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { createLogger } from '../log/logger.ts';
import { openDb } from '../db.ts';
import { downloadToFile, NAPTAN_STOPS_CSV, NR_FILES } from '../refdata/download.ts';
import { parseBplan, parseCorpus, parseNaptan, parseSmart } from '../refdata/parsers.ts';
import { buildLocations, coverageReport, loadBplan, loadCorpus, loadNaptan, loadSmart } from '../refdata/build.ts';
import { BULK, ScheduleStore } from '../schedule/store.ts';
import { recordScheduleHeader } from '../schedule/update.ts';

const { values } = parseArgs({ options: { 'skip-download': { type: 'boolean' }, 'no-schedule': { type: 'boolean' } } });
const redactor = createRedactor(secretsFromEnv(process.env));
const cfg = loadConfig({ ...process.env, DATA_MODE: process.env.DATA_MODE ?? 'live' });
const logger = createLogger({ redactor, level: cfg.logLevel, file: join(cfg.logDir, `refdata-${new Date().toISOString().slice(0, 10)}.jsonl`) });
const raw = join('data', 'raw');
const creds = cfg.nr.username && cfg.nr.password ? { username: cfg.nr.username, password: cfg.nr.password } : null;

const read = (p: string) => {
  const b = readFileSync(p);
  return (b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b).toString('utf8');
};

try {
  if (!values['skip-download']) {
    if (!creds) throw new Error('NR_USERNAME / NR_PASSWORD are not set in .env (see docs/runbook.md)');
    logger.info('downloading CORPUS');
    await downloadToFile(NR_FILES.CORPUS, join(raw, 'corpus.json.gz'), creds);
    logger.info('downloading SMART');
    await downloadToFile(NR_FILES.SMART, join(raw, 'smart.json.gz'), creds);
    if (!values['no-schedule']) {
      logger.info('downloading SCHEDULE full extract (large)');
      await downloadToFile(NR_FILES.SCHEDULE_FULL, join(raw, 'schedule-full.json.gz'), creds);
    }
    logger.info('downloading NaPTAN stops (public)');
    await downloadToFile(NAPTAN_STOPS_CSV, join(raw, 'naptan-stops.csv'), null);
  }
  const db = openDb(cfg.dbPath);
  const counts: Record<string, number> = {};
  counts.corpus = loadCorpus(db, parseCorpus(read(join(raw, 'corpus.json.gz'))));
  counts.smart = loadSmart(db, parseSmart(read(join(raw, 'smart.json.gz'))));
  counts.naptan = loadNaptan(db, parseNaptan(read(join(raw, 'naptan-stops.csv'))));
  const bplanPath = join(raw, 'bplan.txt');
  if (existsSync(bplanPath)) {
    const b = parseBplan(read(bplanPath));
    counts.bplan = loadBplan(db, b.locs, b.links);
    counts.bplanMalformed = b.malformed;
  } else logger.warn('BPLAN not found; place the Network Rail BPLAN file at data/raw/bplan.txt for timing-point coordinates');
  if (!values['no-schedule'] && existsSync(join(raw, 'schedule-full.json.gz'))) {
    db.exec('DELETE FROM schedule');
    const s = await new ScheduleStore(db).loadFile(join(raw, 'schedule-full.json.gz'), BULK);
    // the daily updates (npm run schedule:update) continue from this sequence
    if (s.header) recordScheduleHeader(db, s.header, Date.now());
    else logger.warn('SCHEDULE full extract has no header; the next daily update cannot check for a missed day');
    Object.assign(counts, { schedules: s.schedules, scheduleMalformed: s.malformed });
  }
  counts.locations = buildLocations(db);
  const coverage = coverageReport(db);
  logger.info('reference data loaded', { counts, coverage });
  process.stdout.write(`\nloaded: ${JSON.stringify(counts)}\npassenger stations with coordinates + TIPLOC: ${coverage.passengerStationPct}% (${coverage.passengerStationsResolved}/${coverage.passengerStations})\n`);
  db.close();
} catch (err) {
  logger.error('refdata failed', { err });
  process.exit(1);
}
