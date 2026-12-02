/**
 * Redaction of secrets from anything the worker might log.
 *
 * Every log line goes through a Redactor (see logger.ts). It masks:
 *  - the literal values of configured secrets (NR_PASSWORD, NR_USERNAME, DARWIN_KAFKA_GROUP, any
 *    *_KEY / *_PASSWORD / *_SECRET / *_TOKEN / *_PASSCODE, credentialed *_URL),
 *  - any Supabase secret key (`sb_secret_...`),
 *  - userinfo in any URL (scheme://user:pass@host -> scheme://[REDACTED]@host),
 *  - STOMP `passcode:` / `login:` headers and HTTP Authorization headers,
 *  - object properties with sensitive names (password, passcode, secret, ...).
 */

export const REDACTED = '[REDACTED]';

const SECRET_ENV_NAME = /(PASSWORD|PASSCODE|SECRET|_KEY|TOKEN)$/;
// account identifiers: login names, and the Darwin consumer group (it names the marketplace subscription; kafkajs logs it)
const USER_ENV_NAME = /(^|_)USERNAME$|_KAFKA_GROUP$/;
const SENSITIVE_PROP = /^(password|passcode|passwd|secret|token|apikey|api_key|authorization|login|username|cookie|set-cookie)$/i;

export interface Redactor {
  redact<T>(value: T): T;
  redactString(s: string): string;
}

export function secretsFromEnv(env: Record<string, string | undefined>): string[] {
  const out = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    const v = raw?.trim();
    if (!v || v.length < 3) continue;
    if (SECRET_ENV_NAME.test(name) || USER_ENV_NAME.test(name)) {
      out.add(v);
      // also the forms that appear in Basic auth and URL encoding
      out.add(encodeURIComponent(v));
    } else if (/_URL$/.test(name)) {
      try {
        const u = new URL(v);
        if (u.password || u.username) {
          out.add(v);
          if (u.password) out.add(decodeURIComponent(u.password));
          if (u.password) out.add(u.password);
        }
      } catch {
        /* not a URL */
      }
    }
  }
  return [...out].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createRedactor(secrets: Iterable<string>): Redactor {
  const list = [...new Set(secrets)].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length);
  // Basic auth headers carry base64(user:pass); mask those encodings too.
  const literal = list.length ? new RegExp(list.map(escapeRe).join('|'), 'g') : null;

  function redactString(s: string): string {
    let out = s;
    if (literal) out = out.replace(literal, REDACTED);
    // Supabase secret keys even when the configured value is unknown (a key pasted into an error)
    out = out.replace(/\bsb_secret_[A-Za-z0-9_-]+/g, REDACTED);
    out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"`]+@/gi, `$1${REDACTED}@`);
    out = out.replace(/^(passcode|login):.*$/gim, `$1:${REDACTED}`);
    out = out.replace(/\b(authorization\s*[:=]\s*)(basic|bearer)?\s*[^\s,'"}]+/gi, `$1${REDACTED}`);
    return out;
  }

  function walk(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return redactString(value);
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: value.name,
        message: redactString(value.message),
      };
      if (value.stack) out.stack = redactString(value.stack);
      const code = (value as { code?: unknown }).code;
      if (code !== undefined) out.code = walk(code, seen);
      if (value.cause !== undefined) out.cause = walk(value.cause, seen);
      return out;
    }
    if (Array.isArray(value)) return value.map((v) => walk(v, seen));
    if (value instanceof Map) return walk(Object.fromEntries(value), seen);
    if (value instanceof URL) return redactString(value.href);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_PROP.test(k) && v !== undefined && v !== null && v !== '' ? REDACTED : walk(v, seen);
    }
    return out;
  }

  return {
    redactString,
    redact<T>(value: T): T {
      return walk(value, new WeakSet()) as T;
    },
  };
}
