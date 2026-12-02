/**
 * npm run check:personal
 *
 * Fails when a tracked file holds personal data: home directory paths, agent
 * thread ids or personal email addresses (scripts/personal/scan.ts). Extra
 * patterns, such as names, places and machine names, go in the git-ignored
 * `.personal-denylist` at the repo root, one regular expression per line, and
 * `skip <path>` lines exclude files (a trailing `*` makes it a prefix). Handoff
 * notes under docs/HANDOFF-* are always skipped. Output names the file, line and pattern,
 * never the matched text.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SKIP, GENERIC_PATTERNS, isSkipped, parseDenylist, scanText } from './personal/scan.ts';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const localFile = join(root, '.personal-denylist');
const local = existsSync(localFile) ? parseDenylist(readFileSync(localFile, 'utf8')) : { patterns: [], skip: [] };
const patterns = [...GENERIC_PATTERNS, ...local.patterns];
const skip = [...DEFAULT_SKIP, ...local.skip];

const MAX_BYTES = 5 * 1024 * 1024;
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const problems: string[] = [];
let scanned = 0;
for (const f of tracked) {
  if (isSkipped(f, skip)) continue;
  const p = join(root, f);
  if (!existsSync(p) || statSync(p).size > MAX_BYTES) continue;
  const buf = readFileSync(p);
  if (buf.subarray(0, 8000).includes(0)) continue;
  scanned++;
  for (const h of scanText(buf.toString('utf8'), patterns)) problems.push(`${f}:${h.line} ${h.label}`);
}

const source = existsSync(localFile) ? `generic and ${local.patterns.length} local patterns` : 'generic patterns only';
if (problems.length) {
  console.error(`check:personal: ${problems.length} finding(s) in ${scanned} files (${source}):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`check:personal: ${scanned} files clean (${source})`);
