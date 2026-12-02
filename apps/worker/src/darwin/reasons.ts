/**
 * Darwin reason texts (milestone 3, M3-AC3). Push Port sends delay and
 * cancellation reasons as numeric codes; their passenger text is in Darwin's
 * reference data, the `*_ref_v*.xml.gz` file of the "Darwin Timetable Files"
 * product (Rail Data Marketplace). That file holds, among other lists:
 *
 *   <LateRunningReasons>
 *     <Reason code="100" reasontext="This train has been delayed by ..."/>
 *   </LateRunningReasons>
 *   <CancellationReasons>
 *     <Reason code="100" reasontext="This train has been cancelled because of ..."/>
 *   </CancellationReasons>
 *
 * Only those two lists are read. The texts go into the worker's SQLite table
 * `darwin_reason` (kind 'late' | 'cancel', code, text), which the publisher
 * copies to Supabase. A code without a text is never shown.
 * Elements may carry a namespace prefix; attributes may come in any order.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';

export type ReasonKind = 'late' | 'cancel';
export interface Reason {
  kind: ReasonKind;
  code: number;
  text: string;
}

export const REASON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS darwin_reason (
  kind TEXT NOT NULL,
  code INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (kind, code)
) WITHOUT ROWID;`;

/** Darwin reference data file names, e.g. 20261118020500_ref_v99.xml.gz */
export const REF_FILE = /_ref_v\d+\.xml(\.gz)?$/;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()]!,
  );

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]!.replace(/^.*:/, '')] = unescape(m[3] ?? m[4] ?? '');
  return out;
}

/** The late running and cancellation reasons in a Darwin reference XML document. */
export function parseReasonXml(xml: string): Reason[] {
  const out: Reason[] = [];
  const lists: Array<[string, ReasonKind]> = [
    ['LateRunningReasons', 'late'],
    ['CancellationReasons', 'cancel'],
  ];
  for (const [el, kind] of lists) {
    const block = new RegExp(`<(?:[\\w-]+:)?${el}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${el}>`).exec(xml);
    if (!block) continue;
    for (const m of block[1]!.matchAll(/<(?:[\w-]+:)?Reason\b([^>]*?)\/?>/g)) {
      const a = attrs(m[1]!);
      const code = Number(a.code);
      const text = (a.reasontext ?? '').trim();
      if (Number.isInteger(code) && code >= 0 && code < 10000 && text) out.push({ kind, code, text });
    }
  }
  return out;
}

/** A reference file's text; `.gz` is unzipped. */
export function readRefFile(path: string): string {
  const buf = readFileSync(path);
  return (path.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
}

/** The file itself, or the newest reference file (by name, which starts with its timestamp) in a directory. */
export function pickRefFile(path: string): string {
  if (!statSync(path).isDirectory()) return path;
  const files = readdirSync(path).filter((f) => REF_FILE.test(f)).sort();
  if (!files.length) throw new Error(`no Darwin reference file (*_ref_v*.xml.gz) in ${path}`);
  return join(path, files.at(-1)!);
}

/** Replace the stored reasons with these, in one short transaction. */
export function storeReasons(db: DatabaseSync, reasons: readonly Reason[]): number {
  db.exec(REASON_SCHEMA_SQL);
  const ins = db.prepare('INSERT OR REPLACE INTO darwin_reason (kind, code, text) VALUES (?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM darwin_reason');
    for (const r of reasons) ins.run(r.kind, r.code, r.text);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return reasons.length;
}
