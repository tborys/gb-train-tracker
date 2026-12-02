import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { parseReasonXml, pickRefFile, readRefFile, storeReasons } from './reasons.ts';

// The shape of Darwin's reference data (ref_v3/v4 schema); texts made up for the test.
const XML = `<?xml version="1.0" encoding="utf-8"?>
<PportTimetableRef timetableId="20261118020500" xmlns="http://www.thalesgroup.com/rtti/XmlRefData/v3">
  <LocationRef tpl="WATRLMN" crs="WAT" toc="NR" locname="London Waterloo" />
  <TocRef toc="SW" tocname="South Western Railway" url="" />
  <LateRunningReasons>
    <Reason code="100" reasontext="This train has been delayed by a test &amp; check" />
    <Reason reasontext='This train has been delayed by "quotes"' code="101"/>
  </LateRunningReasons>
  <CancellationReasons>
    <Reason code="100" reasontext="This train has been cancelled because of a test" />
    <Reason code="x" reasontext="bad code" />
    <Reason code="102" reasontext="" />
  </CancellationReasons>
  <Via at="WAT" dest="GLD" loc1="YORK" viatext="via York" />
</PportTimetableRef>`;

describe('Darwin reason texts (M3-AC3)', () => {
  it('reads both lists, unescapes, skips bad rows, ignores everything else', () => {
    assert.deepEqual(parseReasonXml(XML), [
      { kind: 'late', code: 100, text: 'This train has been delayed by a test & check' },
      { kind: 'late', code: 101, text: 'This train has been delayed by "quotes"' },
      { kind: 'cancel', code: 100, text: 'This train has been cancelled because of a test' },
    ]);
  });

  it('accepts namespace prefixes', () => {
    const r = parseReasonXml('<ns:LateRunningReasons><ns:Reason code="7" reasontext="T"/></ns:LateRunningReasons>');
    assert.deepEqual(r, [{ kind: 'late', code: 7, text: 'T' }]);
  });

  it('a gzipped file, or the newest ref file in a directory; stores replace the old set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbtt-ref-'));
    writeFileSync(join(dir, '20261117020500_ref_v99.xml.gz'), gzipSync('<LateRunningReasons><Reason code="1" reasontext="old"/></LateRunningReasons>'));
    writeFileSync(join(dir, '20261118020500_ref_v99.xml.gz'), gzipSync(XML));
    writeFileSync(join(dir, '20261119020500_v8.xml.gz'), 'timetable, not ref');
    const f = pickRefFile(dir);
    assert.match(f, /20261118020500_ref_v99\.xml\.gz$/);
    const db = new DatabaseSync(':memory:');
    storeReasons(db, [{ kind: 'late', code: 1, text: 'old' }]);
    assert.equal(storeReasons(db, parseReasonXml(readRefFile(f))), 3);
    assert.deepEqual(db.prepare('SELECT kind, code FROM darwin_reason ORDER BY kind, code').all().map((r) => `${r.kind}${r.code}`), ['cancel100', 'late100', 'late101']);
    assert.throws(() => pickRefFile(mkdtempSync(join(tmpdir(), 'gbtt-empty-'))), /no Darwin reference file/);
  });
});
