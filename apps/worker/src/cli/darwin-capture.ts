/**
 * Capture a short sample of Darwin Push Port messages for building test fixtures.
 *
 *   node --env-file=.env apps/worker/src/cli/darwin-capture.ts [seconds=30] [out=recordings/darwin-sample.jsonl]
 *
 * Writes one line per message: the inner Push Port JSON (the envelope's `bytes`
 * field), never the envelope's headers. Output goes to the git-ignored
 * recordings directory; pick a few small messages from it by hand for
 * fixtures. The marketplace ACL allows only the one assigned consumer group, so
 * this joins it with auto-commit off: the group's committed offsets never move.
 * Do not run it while the production worker consumes Darwin (they would split
 * the partitions between them).
 */
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRedactor, secretsFromEnv } from '../log/redact.ts';
import { DARWIN_BROKERS, DARWIN_TOPIC, darwinKafka } from '../darwin/consumer.ts';

const secs = Number(process.argv[2] ?? 30);
const out = process.argv[3] ?? 'recordings/darwin-sample.jsonl';
const redactor = createRedactor(secretsFromEnv(process.env));
const { DARWIN_KAFKA_USERNAME: username, DARWIN_KAFKA_PASSWORD: password, DARWIN_KAFKA_GROUP: group } = process.env;
if (!username || !password || !group) {
  process.stderr.write('needs DARWIN_KAFKA_USERNAME, DARWIN_KAFKA_PASSWORD and DARWIN_KAFKA_GROUP\n');
  process.exit(2);
}
mkdirSync(dirname(out), { recursive: true });
const file = createWriteStream(out);
const kafka = darwinKafka({ brokers: DARWIN_BROKERS, username, password, clientId: 'gbtt-darwin-capture' });
const consumer = kafka.consumer({ groupId: group });
let n = 0;
try {
  await consumer.connect();
  await consumer.subscribe({ topic: DARWIN_TOPIC, fromBeginning: false });
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ message }) => {
      if (!message.value) return;
      n++;
      try {
        const env = JSON.parse(message.value.toString()) as { bytes?: string };
        file.write((env.bytes ?? '') + '\n');
      } catch {
        file.write('\n');
      }
    },
  });
  setTimeout(async () => {
    await consumer.disconnect();
    file.end();
    process.stdout.write(`captured ${n} messages to ${out}\n`);
    process.exit(0);
  }, secs * 1000);
} catch (err) {
  process.stderr.write(`capture failed: ${redactor.redactString(String((err as Error).message))}\n`);
  process.exit(1);
}
