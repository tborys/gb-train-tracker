import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_SKIP, GENERIC_PATTERNS, isSkipped, parseDenylist, scanText } from './scan.ts';

// Built from parts so this file does not trip the check itself.
const home = ['', 'Users', 'someone', 'code'].join('/');
const thread = 'thr' + '_abc123xyz';
const mail = 'someone' + '@' + 'gmail.com';

describe('personal data scan', () => {
  it('flags home paths, thread ids and personal email addresses', () => {
    const text = `ok line\nsee ${home}/repo\nthread ${thread}\nmail ${mail}\n`;
    assert.deepEqual(
      scanText(text, GENERIC_PATTERNS).map((h) => [h.line, h.label]),
      [
        [2, 'macOS home path'],
        [3, 'agent thread id'],
        [4, 'personal email address'],
      ],
    );
  });

  it('leaves generic paths and project addresses alone', () => {
    const text = '~/Library/LaunchAgents\n/tmp/gbtt-copy.sqlite\nsecurity@example.org\nthr_short\n';
    assert.deepEqual(scanText(text, GENERIC_PATTERNS), []);
  });

  it('reads local patterns case-insensitively, with skips and comments', () => {
    const list = parseDenylist('# names\nalice\n\nskip docs/private.md\nskip data/\n');
    assert.deepEqual(list.skip, ['docs/private.md', 'data/']);
    assert.deepEqual(scanText('Hello ALICE', list.patterns).map((h) => h.label), ['local pattern on line 2']);
    assert.ok(isSkipped('docs/private.md', list.skip));
    assert.ok(isSkipped('data/x.json', list.skip));
    assert.ok(!isSkipped('docs/private.md.bak', list.skip));
    assert.ok(isSkipped('docs/HANDOFF-milestone-3.md', DEFAULT_SKIP));
    assert.ok(!isSkipped('docs/design.md', DEFAULT_SKIP));
  });

  it('rejects an invalid local pattern without echoing it', () => {
    assert.throws(() => parseDenylist('ok\n(unclosed'), /line 2 is not a valid regular expression/);
  });
});
