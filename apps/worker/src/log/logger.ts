/**
 * Structured JSON-lines logger. Every record passes through the Redactor
 * before it is serialised, so secrets cannot reach stdout or the log file.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Redactor } from './redact.ts';

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  redactor: Redactor;
  level?: Level;
  /** Append JSON lines here (directory is created); a function is re-evaluated per line, for daily files. */
  file?: string | (() => string);
  /** Write to stdout (default true). */
  stdout?: boolean;
  /** Test hook: receives every serialised line. */
  sink?: (line: string) => void;
  now?: () => Date;
}

export function createLogger(opts: LoggerOptions, base: Record<string, unknown> = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const fileFor = typeof opts.file === 'function' ? opts.file : opts.file ? () => opts.file as string : null;
  if (fileFor) mkdirSync(dirname(fileFor()), { recursive: true });
  const write = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < min) return;
    const rec = opts.redactor.redact({
      t: (opts.now?.() ?? new Date()).toISOString(),
      level,
      msg,
      ...base,
      ...fields,
    });
    const line = JSON.stringify(rec);
    if (opts.sink) opts.sink(line);
    if (opts.stdout !== false) process.stdout.write(line + '\n');
    if (fileFor) appendFileSync(fileFor(), line + '\n');
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (f) => createLogger(opts, { ...base, ...f }),
  };
}

/** A logger that records lines in memory (for tests). */
export function memoryLogger(redactor: Redactor): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger({ redactor, stdout: false, sink: (l) => lines.push(l), level: 'debug' }), lines };
}
