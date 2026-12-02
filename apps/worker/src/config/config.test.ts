import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG_KEYS, ConfigError, loadConfig } from './config.ts';
import { createRedactor, secretsFromEnv, REDACTED } from '../log/redact.ts';
import { memoryLogger } from '../log/logger.ts';

// Obviously fake values, built at runtime.
const PW = ['fake', 'Pass', 'word', '-9931'].join('');
const USER = ['someone', '@', 'example.invalid'].join('');
const env = { NR_USERNAME: USER, NR_PASSWORD: PW };
const DB_PW = ['Fake', 'Db', 'Pw', '%24', '77'].join('');
const DB_URL = `postgresql://postgres.fakeref:${DB_PW}@aws-0-eu-west-2.pooler.example.invalid:5432/postgres`;

describe('loadConfig', () => {
  it('defaults to live mode; mock only when DATA_MODE=mock is explicit', () => {
    assert.equal(loadConfig({ DATA_MODE: 'mock' }).mode, 'mock');
    const c = loadConfig(env);
    assert.equal(c.mode, 'live');
    assert.equal(c.nr.port, 61618);
    assert.equal(c.nr.host, 'publicdatafeeds.networkrail.co.uk');
    assert.deepEqual(c.nr.topics, ['TRAIN_MVT_ALL_TOC', 'TD_ALL_SIG_AREA', 'VSTP_ALL']);
  });

  it('pilot TD areas: unset by default (chosen from the data), or a comma-separated list', () => {
    assert.equal(loadConfig(env).pilotTdAreas, undefined);
    assert.deepEqual(loadConfig({ ...env, GBTT_PILOT_TD_AREAS: 'wk, W1,,EH ' }).pilotTdAreas, ['WK', 'W1', 'EH']);
  });

  it('refuses live mode without credentials', () => {
    assert.throws(() => loadConfig({ DATA_MODE: 'live' }), ConfigError);
  });

  it('missing credentials without DATA_MODE is a config error, never a silent mock fallback', () => {
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ NR_USERNAME: USER }), ConfigError);
    try {
      loadConfig({ NR_USERNAME: USER });
      assert.fail('should throw');
    } catch (e) {
      assert.doesNotMatch((e as Error).message, new RegExp(USER.replace(/[.@]/g, '\\$&')));
    }
  });

  it('reports invalid keys without their values', () => {
    try {
      loadConfig({ ...env, NR_STOMP_PORT: 'not-a-port' });
      assert.fail('should throw');
    } catch (e) {
      assert.match((e as Error).message, /NR_STOMP_PORT/);
      assert.doesNotMatch((e as Error).message, /not-a-port/);
    }
  });

  it('Darwin keys are only the milestone 3 DARWIN_* set; the Supabase keys are the publisher URL and the Realtime pair', () => {
    assert.deepEqual(
      CONFIG_KEYS.filter((k) => /darwin|kafka|rdm/i.test(k)),
      ['DARWIN_ENABLED', 'DARWIN_KAFKA_USERNAME', 'DARWIN_KAFKA_PASSWORD', 'DARWIN_KAFKA_GROUP', 'DARWIN_COMMIT'],
    );
    assert.deepEqual(CONFIG_KEYS.filter((k) => /supabase/i.test(k)), ['SUPABASE_DB_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  });

  it('ignores unrelated env vars such as the anon key, and Darwin keys while Darwin is off', () => {
    const c = loadConfig({ ...env, SUPABASE_ANON_KEY: 'anon-zzz', DARWIN_KAFKA_USERNAME: 'u-zzz', DARWIN_KAFKA_PASSWORD: 'zzz', DARWIN_KAFKA_GROUP: 'g-zzz' });
    assert.doesNotMatch(JSON.stringify(c), /zzz/i);
    assert.equal(c.darwin, undefined);
  });

  it('DARWIN_ENABLED turns the consumer on, needs all three Kafka keys and never puts them in the error', () => {
    const d = { DARWIN_KAFKA_USERNAME: 'u-zzz', DARWIN_KAFKA_PASSWORD: 'p-zzz', DARWIN_KAFKA_GROUP: 'g-zzz' };
    assert.deepEqual(loadConfig({ ...env, ...d, DARWIN_ENABLED: '1' }).darwin, { username: 'u-zzz', password: 'p-zzz', groupId: 'g-zzz', commit: true });
    assert.equal(loadConfig({ ...env, ...d, DARWIN_ENABLED: '1', DARWIN_COMMIT: '0' }).darwin?.commit, false);
    assert.equal(loadConfig({ ...env, ...d, DARWIN_ENABLED: '0' }).darwin, undefined);
    try {
      loadConfig({ ...env, DARWIN_ENABLED: 'true', DARWIN_KAFKA_USERNAME: 'u-zzz', DARWIN_KAFKA_GROUP: 'g-zzz' });
      assert.fail('should throw');
    } catch (e) {
      assert.match((e as Error).message, /DARWIN_KAFKA_PASSWORD/);
      assert.doesNotMatch((e as Error).message, /zzz/);
    }
  });

  it('Realtime is on only when both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set', () => {
    const key = ['sb_', 'secret_', 'fake'].join('');
    assert.equal(loadConfig(env).realtime, undefined);
    assert.equal(loadConfig({ ...env, SUPABASE_URL: 'https://x.supabase.co' }).realtime, undefined);
    assert.equal(loadConfig({ ...env, SUPABASE_SERVICE_ROLE_KEY: key }).realtime, undefined);
    assert.deepEqual(loadConfig({ ...env, SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: key }).realtime, { url: 'https://x.supabase.co', key, legacyPublic: false });
    assert.equal(loadConfig({ ...env, SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: key, GBTT_REALTIME_PUBLIC: '1' }).realtime?.legacyPublic, true);
  });

  it('the secret key is redacted wherever it appears, including as a bare sb_secret_ token', () => {
    const key = ['sb_', 'secret_', 'Zx81fakeFAKE0000aaaa'].join('');
    const other = ['sb_', 'secret_', 'notInEnv1234567890'].join('');
    const log = memoryLogger(createRedactor(secretsFromEnv({ SUPABASE_SERVICE_ROLE_KEY: key })));
    log.logger.warn('realtime failed', { err: new Error(`bad apikey ${key}`), url: `wss://x.supabase.co/realtime/v1/websocket?apikey=${key}`, note: other });
    const out = log.lines.join('\n');
    assert.ok(!out.includes(key) && !out.includes(other), out);
  });

  it('SUPABASE_DB_URL is optional: unset or empty means the publisher is off', () => {
    assert.equal(loadConfig(env).supabaseDbUrl, undefined);
    assert.equal(loadConfig({ ...env, SUPABASE_DB_URL: '' }).supabaseDbUrl, undefined);
    assert.equal(loadConfig({ ...env, SUPABASE_DB_URL: DB_URL }).supabaseDbUrl, DB_URL);
  });

  it('a malformed SUPABASE_DB_URL names the key, never the value', () => {
    try {
      loadConfig({ ...env, SUPABASE_DB_URL: `https://${DB_PW}@example.invalid` });
      assert.fail('should throw');
    } catch (e) {
      assert.match((e as Error).message, /SUPABASE_DB_URL/);
      assert.ok(!(e as Error).message.includes(DB_PW));
    }
  });

  it('the redacting logger masks the Supabase URL and its password', () => {
    const redactor = createRedactor(secretsFromEnv({ SUPABASE_DB_URL: DB_URL }));
    const log = memoryLogger(redactor);
    log.logger.error('publisher failed', { url: DB_URL, err: new Error(`connect ${DB_URL} failed`), note: `password ${decodeURIComponent(DB_PW)} rejected` });
    const out = log.lines.join('\n');
    for (const secret of [DB_PW, decodeURIComponent(DB_PW), 'postgres.fakeref:']) assert.ok(!out.includes(secret), out);
    assert.ok(out.includes(REDACTED));
  });
});

describe('redaction', () => {
  const redactor = createRedactor(
    secretsFromEnv({
      ...env,
      SUPABASE_SERVICE_ROLE_KEY: 'svc-' + 'k'.repeat(24),
      SUPABASE_DB_URL: 'postgresql://worker:' + 'dbpw-42xyz' + '@db.example.invalid:5432/postgres',
    }),
  );

  it('a logged config never contains the secret values', () => {
    const { logger, lines } = memoryLogger(redactor);
    logger.info('config loaded', { config: loadConfig(env) });
    const out = lines.join('\n');
    assert.ok(!out.includes(PW));
    assert.ok(!out.includes(USER));
    assert.ok(out.includes(REDACTED));
  });

  it('a logged error never contains the secret values', () => {
    const { logger, lines } = memoryLogger(redactor);
    const err = new Error(`STOMP ERROR for ${USER}: bad passcode ${PW}`, { cause: new Error(`retry ${PW}`) });
    logger.error('connect failed', { err, frame: `CONNECT\nlogin:${USER}\npasscode:${PW}\n\n` });
    const out = lines.join('\n');
    assert.ok(!out.includes(PW), out);
    assert.ok(!out.includes(USER), out);
  });

  it('masks URL credentials, Authorization headers and sensitive property names', () => {
    const s = redactor.redact({
      url: 'postgresql://worker:' + 'dbpw-42xyz' + '@db.example.invalid:5432/postgres',
      other: 'https://u:p@example.org/x',
      headers: { Authorization: 'Basic ' + Buffer.from(`${USER}:${PW}`).toString('base64') },
      passcode: 'anything',
      key: 'svc-' + 'k'.repeat(24),
    });
    const out = JSON.stringify(s);
    assert.doesNotMatch(out, /dbpw-42xyz|u:p@|svc-k|anything|Basic [A-Za-z0-9]/);
  });
});
