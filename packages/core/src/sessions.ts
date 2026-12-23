/**
 * Worker sessions (SPEC §5.13): the screen of a task's worker. Everything the worker and its agent did, in order: the
 * model's visible text, each tool call and its result, every command with its output as it comes, checkouts, file
 * writes, pull requests and step boundaries. Kept in the state store per task, read in the dashboard (Fleet → Workers,
 * the task's page), live over SSE.
 *
 * - Every text goes through the task's Redactor (and the values of the command's env) BEFORE it is stored, so neither
 *   the store nor the stream ever holds a secret the redactor knows.
 * - Output is buffered and written by whole lines, at most every `flushMs`: a secret is never split over two chunks
 *   (and a private key block is held until its end), and a chatty command makes a few writes a second, not thousands.
 * - Caps: a chunk, a command's output per stream (the worker's own cap), the session (oldest output trimmed first).
 * - Logging never fails a task: a store error is swallowed.
 */
import type { SessionEvent, SessionEventInput, SessionSummary, StateStore } from '@devops-operator/state';
import type { Redactor } from './redact.js';

export interface SessionLogOptions {
  store: StateStore;
  workspace: string;
  redact: Redactor;
  /** Retention in days (Workspace `spec.sessions.keepDays`); default 30. */
  keepDays?: () => number | undefined;
  /** Per task; the oldest output chunks are trimmed past it. Default 5 MiB. */
  maxTaskBytes?: number;
  /** One text (a chunk, a tool result, the model's text). Default 16 KiB. */
  maxChunk?: number;
  /** A command's output per stream; past it a marker. Default 64 KiB, the worker's cap. */
  maxCommandBytes?: number;
  /** How long output may wait in the buffer before it is written. Default 250 ms. */
  flushMs?: number;
  now?: () => number;
}

/** What the worker hands a command's output to. */
export interface CommandSink {
  out(stream: 'stdout' | 'stderr', chunk: Buffer | string): void;
  /** Values that must not show (the command's env values). */
  hide(values: string[]): void;
}

export interface CommandLog extends CommandSink {
  /** The command ended: its exit code, whether it timed out, how long it took. */
  end(r: { code: number | null; timedOut?: boolean; ms?: number; truncated?: boolean; error?: string }): void;
}

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Terminal escapes and control characters out: the screen shows text, never colours or cursor moves. */
export function plainText(s: string): string {
  return s.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(CONTROL, '');
}

function cut(s: string, max: number): string {
  if (Buffer.byteLength(s) <= max) return s;
  let b = Buffer.from(s).subarray(0, max).toString('utf8');
  if (b.endsWith('\uFFFD')) b = b.slice(0, -1);
  return `${b}… [cut at ${max} bytes]`;
}

export class SessionLog {
  private readonly now: () => number;
  private readonly maxChunk: number;
  private readonly maxCmd: number;
  private readonly flushMs: number;

  constructor(private readonly o: SessionLogOptions) {
    this.now = o.now ?? Date.now;
    this.maxChunk = o.maxChunk ?? 16 * 1024;
    this.maxCmd = o.maxCommandBytes ?? 64 * 1024;
    this.flushMs = o.flushMs ?? 250;
  }

  get keepDays(): number {
    const d = this.o.keepDays?.();
    return d && d > 0 ? d : 30;
  }

  private safe(text: string, extra: string[] = []): string {
    let t = text;
    for (const v of [...extra].sort((a, b) => b.length - a.length)) if (v.length >= 6) t = t.split(v).join('[REDACTED]');
    return this.o.redact(plainText(t));
  }

  private clean(x: unknown, extra: string[]): unknown {
    if (typeof x === 'string') return this.safe(x, extra);
    if (Array.isArray(x)) return x.map((v) => this.clean(v, extra));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, this.clean(v, extra)]));
    return x;
  }

  /** Add one event; its text and data are redacted and capped here. Undefined when the store refused (never thrown). */
  add(e: Omit<SessionEventInput, 'workspace'>, extra: string[] = []): SessionEvent | undefined {
    return this.put({ ...e, text: this.safe(e.text, extra), ...(e.data ? { data: this.clean(e.data, extra) as Record<string, unknown> } : {}) });
  }

  /** Text and data already redacted. */
  private put(e: Omit<SessionEventInput, 'workspace'>): SessionEvent | undefined {
    try {
      return this.o.store.appendSession({ ...e, workspace: this.o.workspace, text: cut(e.text, this.maxChunk) }, { maxBytes: this.o.maxTaskBytes ?? 5 * 1024 * 1024 });
    } catch { return undefined; }
  }

  // ---------------------------------------------------------------- what core writes
  worker(task: string, name: string): void { this.add({ task, kind: 'worker', text: name }); }

  stepStart(task: string, step: string, d: { does?: string; by: 'agent' | 'core' | 'change'; agent?: string; model?: string; tier?: string }): void {
    this.add({ task, step, kind: 'step', text: d.does ? `${step}: ${d.does}` : step, data: { phase: 'start', by: d.by, ...(d.agent ? { agent: d.agent } : {}), ...(d.model ? { model: d.model } : {}), ...(d.tier ? { tier: d.tier } : {}) } });
  }

  stepEnd(task: string, step: string, state: string, reason?: string): void {
    this.add({ task, step, kind: 'step', text: `${step} ${state}${reason ? `: ${reason}` : ''}`, data: { phase: 'end', state } });
  }

  text(task: string, step: string | undefined, text: string): void {
    if (text.trim()) this.add({ task, ...(step ? { step } : {}), kind: 'text', text });
  }

  toolCall(task: string, step: string | undefined, tool: string, input: Record<string, unknown>): number | undefined {
    const shown = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === 'string' ? cut(v, 2000) : v]));
    // a file the agent writes: its size, not its content (it may hold a secret the redactor does not know)
    if (typeof shown.content === 'string') shown.content = `[${Buffer.byteLength(String(input.content))} bytes]`;
    return this.add({ task, ...(step ? { step } : {}), kind: 'tool', text: tool, data: { input: shown } })?.seq;
  }

  toolResult(task: string, step: string | undefined, tool: string, r: { text: string; isError?: boolean; ms?: number }, ref?: number): void {
    this.add({ task, ...(step ? { step } : {}), kind: 'result', text: r.text, ...(ref ? { ref } : {}), data: { tool, ...(r.isError ? { error: true } : {}), ...(r.ms !== undefined ? { ms: r.ms } : {}) } });
  }

  denied(task: string, step: string | undefined, tool: string, reason: string): void {
    this.add({ task, ...(step ? { step } : {}), kind: 'denied', text: `${tool}: ${reason}`, data: { tool } });
  }

  note(task: string, step: string | undefined, kind: 'checkout' | 'file' | 'pr' | 'note', text: string, data?: Record<string, unknown>): void {
    this.add({ task, ...(step ? { step } : {}), kind, text, ...(data ? { data } : {}) });
  }

  /** The task ended (Done, Failed, Blocked): its session is history now. */
  end(task: string, outcome: string): void {
    try { if (this.o.store.getSession(task)) this.o.store.endSession(task, this.o.redact(outcome)); } catch { /* never fails the task */ }
  }

  has(task: string): boolean {
    try { return !!this.o.store.getSession(task); } catch { return false; }
  }

  /**
   * A command starts: its line is written now, its output as it comes (whole lines, every `flushMs`), its exit at the end.
   */
  command(task: string, step: string | undefined, c: { argv: string[]; dir?: string; by: 'agent' | 'core'; phase?: string }): CommandLog {
    const hidden: string[] = [];
    const line = c.argv.map((a) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
    const head = this.add({ task, ...(step ? { step } : {}), kind: 'cmd', text: line, data: { by: c.by, dir: c.dir ?? '.', ...(c.phase ? { phase: c.phase } : {}) } });
    const ref = head?.seq;
    const t0 = this.now();
    const buf: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
    const sent: Record<'stdout' | 'stderr', number> = { stdout: 0, stderr: 0 };
    const cutOff: Record<'stdout' | 'stderr', boolean> = { stdout: false, stderr: false };
    const decoders = { stdout: new TextDecoder('utf-8'), stderr: new TextDecoder('utf-8') };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const write = (stream: 'stdout' | 'stderr', raw: string) => {
      if (!raw || cutOff[stream]) return;
      // redacted whole (the buffer holds whole lines), then cut and split: a secret is never split before it is redacted
      let t = this.safe(raw, hidden);
      const room = this.maxCmd - sent[stream];
      if (Buffer.byteLength(t) > room) {
        t = Buffer.from(t).subarray(0, Math.max(0, room)).toString('utf8').replace(/\uFFFD$/, '');
        cutOff[stream] = true;
      }
      for (let i = 0; i < t.length; i += this.maxChunk) {
        const part = t.slice(i, i + this.maxChunk);
        sent[stream] += Buffer.byteLength(part);
        this.put({ task, ...(step ? { step } : {}), kind: 'out', stream, text: part, ...(ref ? { ref } : {}) });
      }
      if (cutOff[stream]) this.put({ task, ...(step ? { step } : {}), kind: 'note', text: `[${stream} cut at ${this.maxCmd} bytes]`, ...(ref ? { ref } : {}) });
    };
    /** Write what is complete: whole lines, never part of a private key block; everything at the end. */
    const flush = (all: boolean) => {
      timer = undefined;
      for (const s of ['stdout', 'stderr'] as const) {
        const b = buf[s];
        if (!b) continue;
        let upTo = all ? b.length : b.lastIndexOf('\n') + 1;
        if (!all) {
          const open = KEY_BEGIN.exec(b);
          if (open && open.index < upTo) {
            const close = KEY_END.exec(b.slice(open.index));
            if (close) upTo = Math.max(upTo, open.index + close.index + close[0].length);
            else if (b.length < 256 * 1024) upTo = open.index; // held until the block ends
          } else if (upTo === 0 && b.length >= this.maxChunk) upTo = b.length; // a line longer than a chunk goes without its end
        }
        if (upTo <= 0) continue;
        write(s, b.slice(0, upTo));
        buf[s] = b.slice(upTo);
      }
    };
    const schedule = () => { if (!timer && !ended) timer = setTimeout(() => flush(false), this.flushMs); };
    return {
      out: (stream, chunk) => {
        if (ended) return;
        buf[stream] += typeof chunk === 'string' ? chunk : decoders[stream].decode(chunk, { stream: true });
        if (buf[stream].length >= this.maxChunk * 4) flush(false); else schedule();
      },
      hide: (values) => { for (const v of values) if (v && v.length >= 6) hidden.push(v); },
      end: (r) => {
        if (ended) return;
        if (timer) clearTimeout(timer);
        for (const s of ['stdout', 'stderr'] as const) buf[s] += decoders[s].decode();
        flush(true);
        ended = true;
        const ms = r.ms ?? this.now() - t0;
        this.add({ task, ...(step ? { step } : {}), kind: 'exit', text: r.error ? r.error : r.timedOut ? `timed out after ${Math.round(ms / 1000)} s` : `exit ${r.code ?? '?'}`, ...(ref ? { ref } : {}),
          data: { code: r.code, ms, ...(r.timedOut ? { timedOut: true } : {}), ...(r.truncated ? { truncated: true } : {}) } }, hidden);
      },
    };
  }

  // ---------------------------------------------------------------- what the dashboard reads
  get(task: string): SessionSummary | undefined { return this.o.store.getSession(task); }
  events(task: string, o: { after?: number; limit?: number; step?: string } = {}): SessionEvent[] { return this.o.store.sessionEvents(task, o); }
  running(): SessionSummary[] { return this.o.store.listSessions({ workspace: this.o.workspace, running: true, limit: 200 }); }
  history(o: { limit?: number; before?: number } = {}): SessionSummary[] { return this.o.store.listSessions({ workspace: this.o.workspace, running: false, ...o }); }

  /** Retention: sessions that ended more than keepDays ago go, and open ones untouched for three times that. */
  cleanup(): number {
    const day = 86_400_000;
    const now = this.now();
    return this.o.store.sweepSessions(now - this.keepDays * day, now - 3 * this.keepDays * day);
  }
}
