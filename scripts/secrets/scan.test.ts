import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isForbiddenEnvPath, parseAddedLines, scanText, secretValuesFromEnv } from './scan.ts';

// Fake secrets are assembled at runtime so this file never contains one literally.
const fakeJwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'yb2xlIjoic2VydmljZSJ9', '.', 'c2lnbmF0dXJlc2lnbmF0dXJl'].join('');
const fakeAws = 'AKIA' + 'ABCDEFGHIJKLMNOP';

describe('scanText', () => {
  it('finds known credential patterns and reports only kind + line', () => {
    const text = ['ok line', `key=${fakeJwt}`, `aws ${fakeAws}`].join('\n');
    const f = scanText(text);
    assert.deepEqual(
      f.map((x) => `${x.kind}@${x.line}`),
      ['jwt@2', 'aws-access-key@3'],
    );
    for (const x of f) assert.equal(Object.keys(x).sort().join(','), 'kind,line');
  });

  it('flags URLs with real passwords but not placeholders', () => {
    const real = 'postgres' + '://worker:' + 'S3cr3tValue' + '@db.internal-host.net:5432/postgres';
    assert.equal(scanText(real)[0]?.kind, 'url-with-password');
    assert.equal(scanText('postgres://user:<password>@host/db').length, 0);
    assert.equal(scanText('postgres://user:[REDACTED]@host/db').length, 0);
    // reserved example hosts are test data, real hosts are not
    assert.equal(scanText('https://u:' + 'pw12345@example.org/x').length, 0);
    assert.equal(scanText('postgresql://w:' + 'pw12345@db.example.invalid:5432/p').length, 0);
    // loopback addresses only reach this machine (local Docker test databases)
    assert.equal(scanText('postgres://postgres:' + 'postgres@127.0.0.1:54329/postgres').length, 0);
    assert.equal(scanText('postgres://u:' + 'pw12345@[::1]:5432/p').length, 0);
    assert.equal(scanText('postgres://u:' + 'pw12345@127.0.0.1.evil.net/p')[0]?.kind, 'url-with-password');
    assert.equal(scanText('postgresql://w:' + 'pw12345@aws-0-eu-west-2.pooler.supabase.com:5432/p')[0]?.kind, 'url-with-password');
  });

  it('flags dotenv assignments with values, not empty template keys', () => {
    assert.equal(scanText('NR_PASSWORD=\nSUPABASE_SERVICE_ROLE_KEY=').length, 0);
    assert.equal(scanText('NR_' + 'PASSWORD=abcdefgh123')[0]?.kind, 'env-assignment');
  });

  it('flags an unredacted STOMP passcode header', () => {
    assert.equal(scanText('CONNECT\nlogin:x\npass' + 'code:hunter22\n')[0]?.kind, 'stomp-passcode');
    assert.equal(scanText('CONNECT\npasscode:[REDACTED]\n').length, 0);
  });

  it('finds literal configured values without revealing them', () => {
    const value = 'my-very-' + 'private-pw';
    const f = scanText(`line1\nerror: auth failed for ${value}\n`, [{ name: 'NR_PASSWORD', value }]);
    assert.deepEqual(f, [{ kind: 'value-of-NR_PASSWORD', line: 2 }]);
    assert.ok(!JSON.stringify(f).includes(value));
  });

  it('honours the allow marker', () => {
    assert.equal(scanText(`${fakeAws} // check-secrets:allow`).length, 0);
  });
});

describe('secretValuesFromEnv', () => {
  it('picks passwords, keys and credentialed URLs; usernames only on request', () => {
    const env = {
      NR_USERNAME: 'someone@example.org',
      NR_PASSWORD: 'pw-123456',
      SUPABASE_URL: 'https://abc.supabase.co',
      SUPABASE_DB_URL: 'postgresql://u:p%40ss-word@host:5432/db', // check-secrets:allow (fake)
      SUPABASE_SERVICE_ROLE_KEY: 'k'.repeat(20),
      EMPTY_KEY: '',
      PATH: '/usr/bin',
    };
    const names = secretValuesFromEnv(env).map((v) => v.name).sort();
    assert.deepEqual(names, ['NR_PASSWORD', 'SUPABASE_DB_URL', 'SUPABASE_DB_URL_password', 'SUPABASE_SERVICE_ROLE_KEY']);
    const withUser = secretValuesFromEnv(env, { includeUsernames: true }).map((v) => v.name);
    assert.ok(withUser.includes('NR_USERNAME'));
    assert.equal(
      secretValuesFromEnv(env).find((v) => v.name === 'SUPABASE_DB_URL_password')?.value,
      'p@ss-word',
    );
  });
});

describe('isForbiddenEnvPath', () => {
  it('blocks .env and variants but allows .env.example', () => {
    assert.ok(isForbiddenEnvPath('.env'));
    assert.ok(isForbiddenEnvPath('apps/web/.env.local'));
    assert.ok(!isForbiddenEnvPath('.env.example'));
    assert.ok(!isForbiddenEnvPath('docs/env.md'));
  });
});

describe('parseAddedLines', () => {
  it('tracks commit, file and new line numbers', () => {
    const log = [
      'commit:abc123',
      'diff --git a/x.txt b/x.txt',
      '--- a/x.txt',
      '+++ b/x.txt',
      '@@ -0,0 +5,2 @@',
      '+first',
      '+second',
    ].join('\n');
    assert.deepEqual(parseAddedLines(log), [
      { commit: 'abc123', file: 'x.txt', line: 5, text: 'first' },
      { commit: 'abc123', file: 'x.txt', line: 6, text: 'second' },
    ]);
  });
});
