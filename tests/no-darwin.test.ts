/**
 * M1-AC2, narrowed in milestone 3: Darwin (National Rail) data is read only by
 * the worker. Its Kafka client (kafkajs) is a worker dependency; the web app
 * and the shared package have no Kafka / Rail Data Marketplace / Darwin client
 * dependency, never import one, and never see the Darwin credentials.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const FORBIDDEN = /darwin|kafka|\brdm\b|rail-?data-?marketplace|stomp-?darwin/i;
/** the only Darwin-related dependency allowed, and only in the worker */
const WORKER = 'apps/worker';
const WORKER_ALLOWED = new Set(['kafkajs']);
/** workspaces that must stay free of Darwin clients */
const GUARDED = ['apps/web', 'packages/shared'];

function packageJsons(): string[] {
  const out = [join(root, 'package.json')];
  for (const dir of ['apps', 'packages']) {
    for (const ent of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = join(root, dir, ent.name, 'package.json');
      if (ent.isDirectory() && existsSync(p)) out.push(p);
    }
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next', '.vercel', 'out'].includes(ent.name)) continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(ent.name) && statSync(p).size < 2_000_000) out.push(p);
  }
  return out;
}

describe('M1-AC2 Darwin/Kafka/RDM stay in the worker', () => {
  it('only the worker depends on a Kafka client, and only on kafkajs', () => {
    const files = packageJsons();
    assert.ok(files.length >= 4, 'root + 3 workspaces expected');
    for (const f of files) {
      const isWorker = relative(root, f) === `${WORKER}/package.json`;
      const pkg = JSON.parse(readFileSync(f, 'utf8')) as Record<string, Record<string, string> | undefined>;
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const name of Object.keys(pkg[field] ?? {})) {
          if (isWorker && field === 'dependencies' && WORKER_ALLOWED.has(name)) continue;
          assert.doesNotMatch(name, FORBIDDEN, `${f} ${field} contains ${name}`);
        }
      }
    }
  });

  it('the lockfile has no other Kafka client (e.g. node-rdkafka), and kafkajs comes only from the worker', () => {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
    };
    // "darwin" is also macOS's platform name: native binaries such as
    // @next/swc-darwin-arm64 are fine, a Darwin (National Rail) client is not.
    const offenders = Object.keys(lock.packages)
      .map((p) => p.replace(/^.*node_modules\//, ''))
      .filter((name) => !WORKER_ALLOWED.has(name))
      .filter((name) => /kafka|\brdm\b/i.test(name) || (/darwin/i.test(name) && !/-darwin-(arm64|x64)$/.test(name)));
    assert.deepEqual(offenders, []);
    const dependsOnKafka = Object.entries(lock.packages)
      .filter(([, p]) => Object.keys({ ...p.dependencies, ...p.devDependencies }).some((d) => /kafka/i.test(d)))
      .map(([path]) => path);
    assert.deepEqual(dependsOnKafka, [WORKER]);
  });

  it('the web app and the shared package never import Kafka or the worker Darwin module, nor read Darwin credentials', () => {
    const files = GUARDED.flatMap((d) => sourceFiles(join(root, d)));
    assert.ok(files.length > 20);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      assert.doesNotMatch(src, /from\s+['"](kafkajs|node-rdkafka|@confluentinc\/[^'"]+)['"]|require\(\s*['"]kafkajs['"]\s*\)/, f);
      assert.doesNotMatch(src, /worker\/src\/darwin\//, f);
      assert.doesNotMatch(src, /DARWIN_KAFKA_/, f);
    }
  });
});
