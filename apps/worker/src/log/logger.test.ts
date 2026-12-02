import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from './logger.ts';
import { createRedactor } from './redact.ts';

describe('logger file rotation', () => {
  it('writes each line to the file the function names at that moment (daily files)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbtt-log-'));
    let day = '2026-11-16';
    const log = createLogger({ redactor: createRedactor([]), stdout: false, file: () => join(dir, `worker-${day}.jsonl`) });
    log.info('before midnight');
    day = '2026-11-17';
    log.info('after midnight');
    assert.match(readFileSync(join(dir, 'worker-2026-11-16.jsonl'), 'utf8'), /before midnight/);
    const second = readFileSync(join(dir, 'worker-2026-11-17.jsonl'), 'utf8');
    assert.match(second, /after midnight/);
    assert.doesNotMatch(second, /before midnight/);
  });
});
