/**
 * Secret scanning helpers used by `npm run check:secrets`.
 *
 * Findings never carry the matched text: only the kind of secret and where it
 * was found. This is deliberate, so the scanner itself can never leak a value
 * into a terminal, CI log or evidence file.
 */

export interface SecretPattern {
  kind: string;
  regex: RegExp;
  /** Optional extra check on the match; return false to ignore it. */
  accept?: (match: RegExpExecArray) => boolean;
}

export interface Finding {
  kind: string;
  line: number;
}

/** Marker that suppresses findings on a line (for documented test fixtures). */
export const ALLOW_MARKER = 'check-secrets:allow';

const PLACEHOLDER_PASSWORD =
  /^(\*+|x+|\.{3}|<[^>]*>|\[REDACTED\]|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|password|pass|passwd|secret|changeme)$/i;

const RESERVED_HOST = /(^|\.)(example(\.(com|org|net))?|invalid|test|localhost)$/i;
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/;

export const SECRET_PATTERNS: SecretPattern[] = [
  { kind: 'private-key', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: 'aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { kind: 'slack-token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'stripe-key', regex: /\b[sr]k_live_[A-Za-z0-9]{20,}/g },
  { kind: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'supabase-secret-key', regex: /\bsb_secret_[A-Za-z0-9_-]{16,}/g },
  {
    kind: 'url-with-password',
    regex: /\b[a-z][a-z0-9+.-]*:\/\/([^\s:@/'"`]+):([^\s@/'"`]+)@([^\s:/'"`]+)[^\s'"`]*/gi,
    // placeholders, RFC 2606 reserved hosts (example.*, *.invalid, *.test, localhost) and loopback addresses are never real
    accept: (m) =>
      !PLACEHOLDER_PASSWORD.test(m[2] ?? '') && !RESERVED_HOST.test(m[3] ?? '') && !LOOPBACK_IPV4.test(m[3] ?? '') && !m[0].includes('@[::1]'),
  },
  {
    // dotenv-style assignment of a credential-looking variable with a real value
    kind: 'env-assignment',
    regex: /^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:PASSWORD|PASSCODE|SECRET|_KEY|TOKEN)[ \t]*=[ \t]*['"]?([^\s'"#]{6,})/gm,
    accept: (m) => !PLACEHOLDER_PASSWORD.test(m[1] ?? ''),
  },
  {
    kind: 'stomp-passcode',
    regex: /^passcode:(?![ \t]*\[REDACTED\])[ \t]*\S+/gm,
  },
];

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lineText(text: string, line: number): string {
  return text.split('\n')[line - 1] ?? '';
}

/**
 * Scan text for known credential patterns and for any of the given literal
 * secret values. Returns one finding per (kind, line), without the value.
 */
export function scanText(
  text: string,
  secretValues: ReadonlyArray<{ name: string; value: string }> = [],
  patterns: ReadonlyArray<SecretPattern> = SECRET_PATTERNS,
): Finding[] {
  const found = new Map<string, Finding>();
  const add = (kind: string, line: number) => {
    if (lineText(text, line).includes(ALLOW_MARKER)) return;
    found.set(`${kind}:${line}`, { kind, line });
  };
  for (const p of patterns) {
    const re = new RegExp(p.regex.source, p.regex.flags.includes('g') ? p.regex.flags : p.regex.flags + 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (!p.accept || p.accept(m)) add(p.kind, lineOf(text, m.index));
    }
  }
  for (const s of secretValues) {
    if (s.value.length < 6) continue;
    let idx = text.indexOf(s.value);
    while (idx !== -1) {
      add(`value-of-${s.name}`, lineOf(text, idx));
      idx = text.indexOf(s.value, idx + s.value.length);
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

/** Paths that must never be tracked: `.env`, `.env.*` except `.env.example`. */
export function isForbiddenEnvPath(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  if (base === '.env.example') return false;
  return base === '.env' || base.startsWith('.env.');
}

const SECRET_NAME = /(PASSWORD|PASSCODE|SECRET|_KEY|TOKEN)$/;

/**
 * Collect the current values of configured secrets from an environment, for
 * literal matching. `includeUsernames` adds NR_USERNAME (used for log scans,
 * where even the account name should not appear).
 */
export function secretValuesFromEnv(
  env: Record<string, string | undefined>,
  opts: { includeUsernames?: boolean } = {},
): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim();
    if (!value) continue;
    if (SECRET_NAME.test(name)) out.push({ name, value });
    else if (opts.includeUsernames && /(^NR_USERNAME$|_USERNAME$)/.test(name)) out.push({ name, value });
    else if (/_URL$/.test(name)) {
      try {
        const u = new URL(value);
        if (u.password) {
          out.push({ name, value });
          out.push({ name: `${name}_password`, value: decodeURIComponent(u.password) });
        }
      } catch {
        /* not a URL */
      }
    }
  }
  return out;
}

export interface DiffLine {
  commit: string;
  file: string;
  line: number;
  text: string;
}

/** Parse `git log -p --unified=0 --format=commit:%H` output into added lines. */
export function parseAddedLines(gitLog: string): DiffLine[] {
  const out: DiffLine[] = [];
  let commit = '';
  let file = '';
  let line = 0;
  for (const raw of gitLog.split('\n')) {
    if (raw.startsWith('commit:')) {
      commit = raw.slice(7).trim();
      continue;
    }
    if (raw.startsWith('+++ ')) {
      file = raw.startsWith('+++ b/') ? raw.slice(6) : raw.slice(4);
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+') && file) {
      out.push({ commit, file, line, text: raw.slice(1) });
      line++;
    }
  }
  return out;
}
