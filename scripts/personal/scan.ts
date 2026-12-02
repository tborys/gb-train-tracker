/**
 * Finds personal data in text: home directory paths, agent thread ids, personal
 * email addresses, plus any extra patterns from a git-ignored local denylist.
 * The public repo carries only the generic patterns, so the denylist never has
 * to name anyone.
 */

export interface Pattern {
  label: string;
  re: RegExp;
}

export interface Denylist {
  patterns: Pattern[];
  /** Path prefixes (repo relative) that are not scanned. */
  skip: string[];
}

export interface Hit {
  line: number;
  label: string;
}

export const GENERIC_PATTERNS: Pattern[] = [
  { label: 'macOS home path', re: /\/Users\/[A-Za-z0-9._-]+\//g },
  { label: 'Linux home path', re: /\/home\/[a-z_][a-z0-9_-]*\//g },
  { label: 'Windows home path', re: /[A-Za-z]:\\Users\\[A-Za-z0-9._ -]+\\/g },
  { label: 'agent thread id', re: /\bthr_[a-z0-9]{6,}\b/g },
  { label: 'personal email address', re: /[A-Za-z0-9._%+-]+@(gmail|googlemail|hotmail|outlook|icloud|me|yahoo|proton|protonmail)\.[a-z.]+/gi },
];

/**
 * Parses the local denylist. One case-insensitive regular expression per line.
 * `skip <path prefix>` excludes paths, `#` starts a comment, blank lines are ignored.
 */
export function parseDenylist(text: string): Denylist {
  const patterns: Pattern[] = [];
  const skip: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (line.startsWith('skip ')) {
      skip.push(line.slice(5).trim());
      return;
    }
    try {
      patterns.push({ label: `local pattern on line ${i + 1}`, re: new RegExp(line, 'gi') });
    } catch {
      throw new Error(`local denylist line ${i + 1} is not a valid regular expression`);
    }
  });
  return { patterns, skip };
}

/**
 * Handoff notes are working notes between agent sessions. They name the build
 * machine and threads, and are left out of the public copy.
 */
export const DEFAULT_SKIP = ['docs/HANDOFF-*'];

/** A skip entry is a file, a directory, or a prefix ending in `*`. */
export function isSkipped(path: string, skip: string[]): boolean {
  return skip.some((s) =>
    s.endsWith('*') ? path.startsWith(s.slice(0, -1)) : path === s || path.startsWith(s.endsWith('/') ? s : `${s}/`),
  );
}

/** Returns one hit per line and pattern. Never returns the matched text. */
export function scanText(text: string, patterns: Pattern[]): Hit[] {
  const hits: Hit[] = [];
  text.split('\n').forEach((line, i) => {
    for (const p of patterns) {
      p.re.lastIndex = 0;
      if (p.re.test(line)) hits.push({ line: i + 1, label: p.label });
    }
  });
  return hits;
}
