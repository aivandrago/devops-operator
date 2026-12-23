/**
 * `dop watch`: what a coding agent's transcript may send to dop, and nothing more (docs/watch.md).
 *
 * An adapter reads a transcript line by line and answers log lines for a work item: the tool an agent called, for a
 * shell command its description and the first line of the command (cut at 200 characters), the exit status, the
 * agent's own short text, and progress steps (`dop work update`, `work.py update`). It never answers what a tool gave
 * back, the contents of a file, a prompt, the agent's thinking or the environment. Every line is redacted here with
 * the same patterns as dop's redactor, and again by dop before it is stored.
 *
 * The first adapter is Claude Code (JSONL transcripts); others (Codex, …) implement `WatchAdapter` the same way.
 */

export type WatchStream = 'cmd' | 'out' | 'note' | 'step';
export interface WatchLine { at: number; stream: WatchStream; text: string }
/** What a transcript told so far: the work item it belongs to (a key or an id), and where it is. */
export interface WatchSource { key?: string; session?: string; project?: string; title?: string }
export interface WatchAdapter {
  readonly name: string;
  /** One line of a transcript: what may be sent of it (often nothing); `src` learns the item the transcript works on. */
  parse(line: string, src: WatchSource): WatchLine[];
}

/** The patterns of dop's redactor (packages/core/src/redact.ts), the same order and the same replacements. */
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
export const REDACT_PATTERNS = PATTERNS.map((p) => p.name);

/** dop's redaction, here: a secret of a well-known shape never leaves this computer. */
export function redact(text: string): string {
  let out = text;
  for (const p of PATTERNS) {
    out = out.replace(p.re, (...m: string[]) => {
      const groups = m.slice(1, -2).filter((g) => typeof g === 'string');
      if (p.name === 'url-password') return `${groups[0]}[REDACTED:${p.name}]${groups[1]}`;
      if (groups.length >= 1 && ['aws-secret', 'aws-session', 'bearer', 'assignment'].includes(p.name)) {
        return `${groups.slice(0, p.name === 'bearer' || p.name === 'assignment' ? 1 : 2).join('')}[REDACTED:${p.name}]`;
      }
      return `[REDACTED:${p.name}]`;
    });
  }
  return out;
}

/** A command that names a secret file or a credential is not shown at all, only that one ran. */
const SECRETISH = /token|secret|\.key\b|\.pem\b|credential|passw|\.env\b|id_rsa|id_ed25519|kubeconfig|\.netrc/i;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n').map((x) => x.trim()).find(Boolean) ?? '';

/** A work item named in a command: `dop work start|update|done <key>`, `work.py start|update|done <key>`. */
const WORK_CMD = /(?:\bwork\.py|\bdop\s+work)\s+(start|update|done)\s+(['"]?)([A-Za-z0-9][\w.:#/@-]{0,119})\2/;
/** The progress of such a command: `--progress "…"` (or '…'). */
const PROGRESS = /--progress\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/;
/** The title of `start <key> "<title>"`. */
const TITLE = /\bstart\s+(['"]?)[\w.:#/@-]+\1\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/;

/** What a command line says about work items: the key, a progress step, the title. */
export function workOf(command: string): { verb: string; key: string; progress?: string; title?: string } | undefined {
  const m = WORK_CMD.exec(command);
  if (!m) return undefined;
  const p = PROGRESS.exec(command.slice(m.index));
  const t = m[1] === 'start' ? TITLE.exec(command.slice(m.index)) : null;
  const progress = p ? (p[1] ?? p[2] ?? '').replace(/\\(.)/g, '$1') : undefined;
  const title = t ? (t[2] ?? t[3] ?? '').replace(/\\(.)/g, '$1') : undefined;
  return { verb: m[1]!, key: m[3]!, ...(progress ? { progress } : {}), ...(title ? { title } : {}) };
}

/** The tools whose results say an exit status worth a line (shell commands). */
const SHELL_TOOLS = new Set(['Bash', 'BashOutput', 'PowerShell']);

/**
 * Claude Code: JSONL, one record a line. Read: `assistant` records (tool_use name and input.description/command,
 * text blocks), `user` records only for a tool_result's is_error flag and an "Exit code N" at its very start (the
 * number, nothing else of it), `sessionId` and `cwd` (the project). Everything else (prompts, thinking, attachments,
 * tool results, request records) is skipped without being looked at further.
 */
export class ClaudeAdapter implements WatchAdapter {
  readonly name = 'claude';
  /** Tool calls seen and not answered yet: their id → whether a shell command (for its exit line). */
  private readonly open = new Map<string, boolean>();

  constructor(private readonly o: { maxNoteLines?: number } = {}) {}

  parse(line: string, src: WatchSource): WatchLine[] {
    let r: Record<string, unknown>;
    try { r = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
    if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
    const type = r.type;
    if (type !== 'assistant' && type !== 'user') return [];
    if (typeof r.sessionId === 'string' && !src.session) src.session = r.sessionId;
    if (typeof r.cwd === 'string' && !src.project) src.project = r.cwd;
    const at = typeof r.timestamp === 'string' && Number.isFinite(Date.parse(r.timestamp)) ? Date.parse(r.timestamp) : Date.now();
    const msg = r.message as { content?: unknown } | undefined;
    const blocks = msg && Array.isArray(msg.content) ? msg.content as Record<string, unknown>[] : [];
    const out: WatchLine[] = [];
    if (type === 'assistant') {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          const name = cut(b.name.replace(/[^\w.:-]/g, ''), 60);
          const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
          if (typeof b.id === 'string') this.open.set(b.id, SHELL_TOOLS.has(name));
          if (SHELL_TOOLS.has(name) && typeof input.command === 'string') {
            const work = workOf(input.command);
            if (work) {
              // a report of the work itself: its progress is a step; its own exit is no line
              if (typeof b.id === 'string') this.open.set(b.id, false);
              if (!src.key) src.key = work.key;
              if (work.verb === 'start' && work.title && !src.title) src.title = cut(oneLine(work.title), 200);
              if (work.key === src.key && work.progress) out.push({ at, stream: 'step', text: redact(cut(oneLine(work.progress), 300)) });
              if (work.key === src.key && work.verb === 'done' && !work.progress) out.push({ at, stream: 'step', text: 'Reported done' });
              continue;
            }
            const desc = typeof input.description === 'string' ? oneLine(input.description) : '';
            const first = oneLine(input.command);
            const shown = SECRETISH.test(input.command) ? '[command not shown: it names a secret or a credential]' : cut(first, 200);
            out.push({ at, stream: 'cmd', text: redact(desc ? `${cut(desc, 200)} · ${shown}` : shown) });
          } else out.push({ at, stream: 'cmd', text: name });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          // the agent's own words: its first few short lines; a long text (a report) gives its first line only
          const lines = b.text.split('\n').map((x) => x.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim()).filter(Boolean);
          const keep = b.text.length > 600 ? 1 : this.o.maxNoteLines ?? 3;
          for (const l of lines.slice(0, keep)) out.push({ at, stream: 'note', text: redact(cut(l, 200)) });
        }
      }
    } else {
      for (const b of blocks) {
        if (!b || typeof b !== 'object' || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
        const shell = this.open.get(b.tool_use_id);
        this.open.delete(b.tool_use_id);
        if (shell === undefined) continue;
        // the exit code only: "Exit code N" at the very start of the result, the number and nothing else
        const head = typeof b.content === 'string' ? b.content.slice(0, 24) : Array.isArray(b.content) && b.content[0] && typeof (b.content[0] as { text?: unknown }).text === 'string' ? ((b.content[0] as { text: string }).text).slice(0, 24) : '';
        const code = /^Exit code (\d{1,3})\b/.exec(head)?.[1];
        if (shell) out.push({ at, stream: 'out', text: code ? `exit ${code}` : b.is_error === true ? 'failed' : 'exit 0' });
        else if (b.is_error === true) out.push({ at, stream: 'out', text: 'failed' });
      }
    }
    return out;
  }
}
