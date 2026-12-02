/**
 * npm run check:secrets            tracked files + full git history + "no .env tracked"
 * npm run check:secrets -- --logs  also scan logs/ for patterns and current secret values
 *
 * Secret values are loaded from the git-ignored .env by `node --env-file-if-exists`
 * (see package.json) and are only ever compared, never printed. Output names the
 * kind of finding and its location only.
 *
 * If gitleaks is installed it is run as well (with --redact).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  isForbiddenEnvPath,
  parseAddedLines,
  scanText,
  secretValuesFromEnv,
  type Finding,
} from './secrets/scan.ts';

const args = process.argv.slice(2);
const scanLogs = args.includes('--logs');
const logDirArg = args.find((a) => a.startsWith('--log-dir='));
const logDir = logDirArg ? logDirArg.slice('--log-dir='.length) : 'logs';
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

const problems: string[] = [];
const report = (where: string, f: Finding) => problems.push(`found ${f.kind} in ${where}:${f.line}`);

const MAX_BYTES = 5 * 1024 * 1024;
function isProbablyBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

// Values to look for literally. Usernames are only checked in logs: the account
// name may legitimately be someone's email address elsewhere.
const trackedValues = secretValuesFromEnv(process.env);
const logValues = secretValuesFromEnv(process.env, { includeUsernames: true });

// 1. No .env file tracked, now or ever.
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
for (const f of tracked) if (isForbiddenEnvPath(f)) problems.push(`tracked env file: ${f}`);
const everAdded = execFileSync('git', ['log', '--all', '--diff-filter=A', '--name-only', '--format='], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\n')
  .filter(Boolean);
for (const f of new Set(everAdded)) if (isForbiddenEnvPath(f)) problems.push(`env file in git history: ${f}`);

// 2. Tracked files (working tree content).
let filesScanned = 0;
for (const f of tracked) {
  const p = join(root, f);
  if (!existsSync(p)) continue;
  const st = statSync(p);
  if (!st.isFile() || st.size > MAX_BYTES) continue;
  const buf = readFileSync(p);
  if (isProbablyBinary(buf)) continue;
  filesScanned++;
  for (const finding of scanText(buf.toString('utf8'), trackedValues)) report(f, finding);
}

// 3. Every line ever added in git history (all refs).
const log = execFileSync(
  'git',
  ['log', '--all', '-p', '--no-color', '--no-ext-diff', '--unified=0', '--format=commit:%H'],
  { cwd: root, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
);
const added = parseAddedLines(log);
const commits = new Set(added.map((a) => a.commit));
const byKey = new Map<string, { commit: string; file: string; lines: string[]; lineNos: number[] }>();
for (const a of added) {
  const key = `${a.commit}\0${a.file}`;
  let e = byKey.get(key);
  if (!e) byKey.set(key, (e = { commit: a.commit, file: a.file, lines: [], lineNos: [] }));
  e.lines.push(a.text);
  e.lineNos.push(a.line);
}
for (const e of byKey.values()) {
  for (const finding of scanText(e.lines.join('\n'), trackedValues)) {
    const realLine = e.lineNos[finding.line - 1] ?? finding.line;
    report(`history ${e.commit.slice(0, 8)} ${e.file}`, { ...finding, line: realLine });
  }
}

// 4. Optional: logs.
let logFiles = 0;
if (scanLogs) {
  const dir = resolve(root, logDir);
  const walk = (d: string): string[] =>
    existsSync(d)
      ? readdirSync(d, { withFileTypes: true }).flatMap((ent) =>
          ent.isDirectory() ? walk(join(d, ent.name)) : ent.isFile() ? [join(d, ent.name)] : [],
        )
      : [];
  for (const p of walk(dir)) {
    let buf = readFileSync(p);
    if (p.endsWith('.gz')) buf = gunzipSync(buf);
    if (isProbablyBinary(buf)) continue;
    logFiles++;
    for (const finding of scanText(buf.toString('utf8'), logValues)) report(relative(root, p), finding);
  }
}

// 5. gitleaks, when available.
let gitleaks = 'not installed (built-in scanner only)';
const which = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
if (which.status === 0) {
  const r = spawnSync('gitleaks', ['git', '--no-banner', '--redact', '--exit-code', '1', root], {
    encoding: 'utf8',
  });
  if (r.status === 0) gitleaks = 'passed';
  else {
    gitleaks = 'FAILED';
    problems.push('gitleaks reported findings (run `gitleaks git --redact -v` to see locations)');
  }
}

const summary = [
  `tracked files scanned: ${filesScanned}`,
  `commits scanned: ${commits.size}`,
  `configured secret values checked: ${trackedValues.length}${scanLogs ? ` (logs: ${logValues.length})` : ''}`,
  scanLogs ? `log files scanned: ${logFiles} (${logDir}/)` : 'logs: not scanned (use --logs)',
  `gitleaks: ${gitleaks}`,
];
console.log(summary.join('\n'));
if (problems.length) {
  console.error(`\ncheck:secrets FAILED (${problems.length} finding(s)):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log('check:secrets OK: no secrets found');
