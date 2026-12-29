/**
 * Output redaction (SPEC §9): strips secrets before anything reaches the model, the UI, the audit or Jira/Slack.
 * Two layers: exact values we know (the task's minted credentials), then patterns for well-known secret shapes.
 */
const PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'aws-secret', re: /(aws_secret_access_key|AWS_SECRET_ACCESS_KEY|SecretAccessKey)(["'\s:=]+)[A-Za-z0-9/+=]{40}/g },
  { name: 'aws-session', re: /(aws_session_token|AWS_SESSION_TOKEN|SessionToken)(["'\s:=]+)[A-Za-z0-9/+=]{100,}/g },
  { name: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { name: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'atlassian-token', re: /\bATATT[A-Za-z0-9_\-=]{20,}\b/g },
  { name: 'gcp-token', re: /\bya29\.[A-Za-z0-9_-]{20,}\b/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'bearer', re: /(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: 'url-password', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]{3,}(@)/gi },
  { name: 'assignment', re: /(\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi },
];

export interface Redactor {
  (text: string): string;
  /** Add exact values (minted credentials) that must never leave the worker. */
  add(...values: (string | undefined)[]): void;
}

export function makeRedactor(known: string[] = []): Redactor {
  const values = new Set<string>();
  const r = ((text: string) => {
    let out = text;
    // longest first, so a value that contains another is replaced whole
    for (const v of [...values].sort((a, b) => b.length - a.length)) out = out.split(v).join('[REDACTED]');
    for (const p of PATTERNS) {
      out = out.replace(p.re, (...m: string[]) => {
        // keep a captured label and separator, if the pattern has them
        const groups = m.slice(1, -2).filter((g) => typeof g === 'string');
        if (p.name === 'url-password') return `${groups[0]}[REDACTED:${p.name}]${groups[1]}`;
        if (groups.length >= 1 && ['aws-secret', 'aws-session', 'bearer', 'assignment'].includes(p.name)) {
          return `${groups.slice(0, p.name === 'bearer' || p.name === 'assignment' ? 1 : 2).join('')}[REDACTED:${p.name}]`;
        }
        return `[REDACTED:${p.name}]`;
      });
    }
    return out;
  }) as Redactor;
  r.add = (...vs) => {
    for (const v of vs) if (v && v.length >= 6) values.add(v);
  };
  r.add(...known);
  return r;
}

/** The names of the well-known secret shapes a text holds (discover's secret scan): nothing of the value itself. */
export function secretKinds(text: string): string[] {
  const out: string[] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    if (p.re.test(text)) out.push(p.name);
    p.re.lastIndex = 0;
  }
  return out;
}

/**
 * The placeholder redaction leaves where a secret was: `[REDACTED]` (a known value) or `[REDACTED:<kind>]`. The model
 * reads files through redaction, so a passage it copies back can carry one in place of the file's real text (MCP-13:
 * code lines like `{ token: tok.value.trim() }` came back as `{ token: [REDACTED:assignment] }`).
 */
export const REDACTED_MARK = /\[REDACTED(?::[a-z0-9-]+)?\]/;
const PLACEHOLDERS = /\[REDACTED(?::([a-z0-9-]+))?\]/g;

const linesOf = (text: string) => text.split('\n');

/** Lines (1 = the first) of `next` that hold a placeholder and are not, as they are, a line of `before`. */
export function newPlaceholders(next: string, before: string): number[] {
  if (!REDACTED_MARK.test(next)) return [];
  const had = new Set(linesOf(before));
  const out: number[] = [];
  linesOf(next).forEach((l, i) => { if (REDACTED_MARK.test(l) && !had.has(l)) out.push(i + 1); });
  return out;
}

/** How many placeholders of each kind a text holds (`known` for a known value). */
function placeholderKinds(text: string): Map<string, number> {
  const n = new Map<string, number>();
  for (const m of text.matchAll(PLACEHOLDERS)) { const k = m[1] ?? 'known'; n.set(k, (n.get(k) ?? 0) + 1); }
  return n;
}

export interface NewSecrets {
  /** Lines holding a placeholder that the base does not have: text copied from a redacted read. */
  placeholders: number[];
  /** Secret-looking texts the base does not have: on a new or changed line, or (a key over several lines) by kind only. */
  secrets: { line?: number; kind: string }[];
}

/**
 * What a file core writes to a repository (a pull request) adds that redaction would hide, compared with its base
 * (`before`, empty for a new file). A secret-looking text the base already has, on a line left as it is, is not new: the
 * file goes as it is, never with a placeholder in place of that text.
 */
export function newSecrets(next: string, before: string, redact: (s: string) => string): NewSecrets {
  const placeholders = newPlaceholders(next, before);
  const secrets: NewSecrets['secrets'] = [];
  if (redact(next) === next) return { placeholders, secrets };
  const had = new Set(linesOf(before));
  const skip = new Set(placeholders);
  const seen = new Map<string, number>();
  linesOf(next).forEach((l, i) => {
    if (had.has(l) || skip.has(i + 1)) return;
    const r = redact(l);
    if (r === l) return;
    for (const [k, c] of placeholderKinds(r)) {
      const raw = placeholderKinds(l).get(k) ?? 0;
      if (c > raw) { secrets.push({ line: i + 1, kind: k }); seen.set(k, (seen.get(k) ?? 0) + c - raw); }
    }
  });
  // a secret over several lines (a private key) is no match on any one line: count the kinds of the whole texts
  const added = (t: string) => { const a = placeholderKinds(redact(t)); for (const [k, c] of placeholderKinds(t)) a.set(k, (a.get(k) ?? 0) - c); return a; };
  const base = added(before);
  for (const [k, c] of added(next)) if (c - (seen.get(k) ?? 0) > (base.get(k) ?? 0)) secrets.push({ kind: k });
  return { placeholders, secrets };
}

const lineList = (ns: number[]) => `line${ns.length === 1 ? '' : 's'} ${ns.slice(0, 10).join(', ')}${ns.length > 10 ? ` and ${ns.length - 10} more` : ''}`;

/** Why core does not write this file into a pull request, or undefined when it adds nothing redaction would hide. */
export function secretRefusal(path: string, r: NewSecrets): string | undefined {
  const why: string[] = [];
  if (r.placeholders.length) {
    why.push(`${path} holds the placeholder "[REDACTED…]" on ${lineList(r.placeholders)}, where its base has other text: read_file and find_in_files show it in place of a text that looks like a secret, and it was copied into the file. Put those lines back as they are in the base (with edit_file, change a smaller passage that leaves them out), then stage the file again`);
  }
  if (r.secrets.length) {
    const at = r.secrets.map((s) => (s.line ? `${s.kind} on line ${s.line}` : `${s.kind}, over several lines or repeated`)).slice(0, 10).join(', ');
    why.push(`${path} adds a text that looks like a secret (${at}): core puts no new secret into a pull request. Remove it or write it so it does not look like one (a secret belongs in a secret store or a variable, not in the repository)`);
  }
  return why.length ? why.join('. ') : undefined;
}
