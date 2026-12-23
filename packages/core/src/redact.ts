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
