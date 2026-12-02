/** STOMP 1.2 frame encoding and an incremental parser. */

export interface Frame {
  command: string;
  headers: Record<string, string>;
  body: string;
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/:/g, '\\c');
const unesc = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 'c' ? ':' : c === '\\' ? '\\' : c));

export function encodeFrame(command: string, headers: Record<string, string | number> = {}, body = ''): Buffer {
  const lines = [command];
  for (const [k, v] of Object.entries(headers)) lines.push(`${esc(k)}:${esc(String(v))}`);
  return Buffer.concat([Buffer.from(lines.join('\n') + '\n\n' + body, 'utf8'), Buffer.from([0])]);
}

/**
 * Feed raw bytes; get complete frames. Heart-beat EOLs between frames are
 * skipped. A protocol error (a content-length that is not a non-negative
 * integer) drops the buffer and sets `error`; the caller should reconnect.
 */
export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);
  error?: string;

  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Frame[] = [];
    for (;;) {
      // skip heart-beats / EOLs between frames
      let i = 0;
      while (i < this.buf.length && (this.buf[i] === 0x0a || this.buf[i] === 0x0d)) i++;
      if (i) this.buf = this.buf.subarray(i);
      if (!this.buf.length) break;
      const headEnd = this.buf.indexOf('\n\n');
      const headEndCr = this.buf.indexOf('\r\n\r\n');
      let sepLen = 2;
      let he = headEnd;
      if (headEndCr !== -1 && (headEnd === -1 || headEndCr < headEnd)) {
        he = headEndCr;
        sepLen = 4;
      }
      if (he === -1) break;
      const head = this.buf.subarray(0, he).toString('utf8').split(/\r?\n/);
      const command = head[0]!.trim();
      const headers: Record<string, string> = {};
      for (const h of head.slice(1)) {
        const k = h.indexOf(':');
        if (k <= 0) continue;
        const key = unesc(h.slice(0, k));
        if (!(key in headers)) headers[key] = command === 'CONNECTED' ? h.slice(k + 1) : unesc(h.slice(k + 1));
      }
      const bodyStart = he + sepLen;
      let bodyEnd: number;
      if (headers['content-length'] !== undefined) {
        if (!/^\d+$/.test(headers['content-length'].trim())) {
          this.error = 'malformed content-length header';
          this.buf = Buffer.alloc(0);
          break;
        }
        const len = Number(headers['content-length']);
        if (this.buf.length < bodyStart + len + 1) break;
        bodyEnd = bodyStart + len;
      } else {
        bodyEnd = this.buf.indexOf(0, bodyStart);
        if (bodyEnd === -1) break;
      }
      out.push({ command, headers, body: this.buf.subarray(bodyStart, bodyEnd).toString('utf8') });
      this.buf = this.buf.subarray(bodyEnd + 1);
    }
    return out;
  }
}
