/**
 * Optional raw-message recorder (GBTT_RECORD_RAW=true): hourly gzip JSON-lines
 * files under recordings/ (git-ignored), files older than 24 h are deleted.
 * Used to build sanitised fixtures. Raw feeds are never sent anywhere.
 */
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { createGzip, type Gzip } from 'node:zlib';

export class RawRecorder {
  private readonly dir: string;
  private hour = '';
  private gz: Gzip | null = null;
  private file: WriteStream | null = null;
  private readonly keepMs: number;

  constructor(dir: string, keepMs = 24 * 3600_000) {
    this.dir = dir;
    this.keepMs = keepMs;
    mkdirSync(dir, { recursive: true });
  }

  write(topic: string, body: string, at: number): void {
    const hour = new Date(at).toISOString().slice(0, 13).replace(/[-T:]/g, '');
    if (hour !== this.hour) this.rotate(hour, at);
    this.gz!.write(JSON.stringify({ t: at, topic, body }) + '\n');
  }

  private rotate(hour: string, now: number): void {
    this.gz?.end();
    this.hour = hour;
    this.gz = createGzip();
    this.file = createWriteStream(join(this.dir, `raw-${hour}.jsonl.gz`), { flags: 'a' });
    this.gz.pipe(this.file);
    for (const f of readdirSync(this.dir)) {
      const p = join(this.dir, f);
      if (f.startsWith('raw-') && now - statSync(p).mtimeMs > this.keepMs) unlinkSync(p);
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.gz || !this.file) return resolve();
      this.file.on('close', () => resolve());
      this.gz.end();
    });
  }
}
