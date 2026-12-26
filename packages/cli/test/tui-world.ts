/**
 * A test dop for the terminal client: `serve` with the example agents, one or two people who sign in with a code, a
 * task waiting for approval and a decision in the Inbox; plus a tiny terminal emulator for the pseudo-terminal tests
 * and screenshots.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stepAt, totp } from '@devops-operator/core';
import { RecordProfile, recordMode } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

export interface World {
  base: string;
  dir: string;
  people: Map<string, string>;
  /** A fresh code of a person (a new step each time, as a person waits for the next one). */
  code(name: string): string;
  signIn(name: string): Promise<string>;
  call(method: string, path: string, x?: { token?: string; cookie?: string; body?: unknown }): Promise<{ status: number; json: any }>;
  /** The whole device sign-in for a person; the session as `dop login` keeps it. */
  device(name: string): Promise<{ access: string; refresh: string; session: string; name: string; device: string; accessUntil: number; refreshUntil: number }>;
  mcpToken: string;
  apiToken: string;
  ask(a: Record<string, unknown>): Promise<number>;
  stop(): void;
}

export async function world(o: { people?: string[]; owner?: string; roles?: Record<string, string> } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tui-world-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const people = new Map<string, string>();
  for (const n of o.people ?? ['anna']) {
    const out: string[] = [];
    await run(['api', 'user', 'add', n, '--roles', o.roles?.[n] ?? 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    people.set(n, /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!);
  }
  const t: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => t.push(s), err: () => undefined });
  const m: string[] = [];
  await run(['api', 'token', 'add-mcp', 'helper', '--scopes', 'decisions:ask,decisions:read,work:report', ...common], { out: (s) => m.push(s), err: () => undefined });
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], quiet);
  const ac = new AbortController();
  let port = 0;
  const prev = process.env.DOP_SOLO_OWNER;
  if (o.owner) process.env.DOP_SOLO_OWNER = o.owner;
  await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  if (o.owner) { if (prev === undefined) delete process.env.DOP_SOLO_OWNER; else process.env.DOP_SOLO_OWNER = prev; }
  const base = `http://127.0.0.1:${port}`;
  const call: World['call'] = async (method, path, x = {}) => {
    const r = await fetch(`${base}${path}`, { method,
      headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(x.body !== undefined ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { text }; }
    return { status: r.status, json };
  };
  const w: World = {
    base, dir, people,
    code: (name) => {
      // a person types a new code each time; in a test the steps come faster than 30 s, so the record of the last
      // step used is set back (People keeps it in the profile's config.db)
      const now = stepAt(Date.now());
      if (recordMode(process.env)) {
        // the record mode: the same row in the profile's record (shared with the serve of this process)
        const p = RecordProfile.open(join(dir, 'data', 'acme'), process.env);
        try {
          const t = p.config.t('people');
          const r = t.where((x) => x.name === name)[0];
          if (r) p.config.tx((w) => w.update(t, r, { last_step: now - 2, fails: '[]' }));
        } finally { p.release(); }
      } else {
        const db = new DatabaseSync(join(dir, 'data', 'acme', 'config.db'));
        try { db.prepare("UPDATE people SET last_step = ?, fails = '[]' WHERE name = ?").run(now - 2, name); } finally { db.close(); }
      }
      return totp(people.get(name)!, now);
    },
    signIn: async (name) => {
      const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: w.code(name) }) });
      if (r.status !== 200) throw new Error(`sign-in ${name}: ${r.status} ${await r.text()}`);
      return r.headers.get('set-cookie')!.split(';')[0]!;
    },
    call,
    device: async (name) => {
      const st = (await call('POST', '/api/device/start', { body: { device: `${name}-mac` } })).json;
      const c = await w.signIn(name);
      await call('POST', '/api/device/approve', { cookie: c, body: { code: st.userCode } });
      const tk = (await call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json;
      if (tk.status !== 'ok') throw new Error(JSON.stringify(tk));
      return tk;
    },
    mcpToken: m[0]!.split('\n')[0]!,
    apiToken: t[0]!.split('\n')[0]!,
    ask: async (a) => {
      const r = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${w.mcpToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_decision', arguments: a } }) });
      const j = await r.json() as any;
      const sc = j.result?.structuredContent ?? JSON.parse(j.result.content[0].text);
      return Number(sc.id ?? sc.decision?.id);
    },
    stop: () => ac.abort(),
  };
  return w;
}

/** Wait until `f` is true (or throw after `ms`). */
export async function until(f: () => boolean | Promise<boolean>, ms = 8000, what = 'the condition'): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await f()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

// ---------------------------------------------------------------- a small terminal emulator

export interface Cell { ch: string; fg?: string; bg?: string; bold?: boolean; dim?: boolean; rev?: boolean }

const BASIC = ['#1e2730', '#d23b3b', '#1e9955', '#b98000', '#2d4b66', '#6a55d0', '#0e8f8f', '#c9d0d7'];
const BRIGHT = ['#6b7a90', '#ff6f6f', '#3cc47a', '#e3aa3c', '#5b9bf0', '#9c8cff', '#35c2c2', '#ffffff'];
function x256(n: number): string {
  if (n < 8) return BASIC[n]!;
  if (n < 16) return BRIGHT[n - 8]!;
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  const i = n - 16; const lv = [0, 95, 135, 175, 215, 255];
  return `rgb(${lv[Math.floor(i / 36)]},${lv[Math.floor(i / 6) % 6]},${lv[i % 6]})`;
}

/** Enough of a VT100 for the TUI: cursor moves, erase, SGR colours; everything else is ignored. */
export class Vt {
  grid: Cell[][];
  private r = 0;
  private c = 0;
  private pen: Omit<Cell, 'ch'> = {};
  private rest = '';
  constructor(readonly cols: number, readonly rows: number) { this.grid = Array.from({ length: rows }, () => this.blank()); }
  private blank(): Cell[] { return Array.from({ length: this.cols }, () => ({ ch: ' ' })); }
  write(s: string): void {
    s = this.rest + s;
    this.rest = '';
    for (let i = 0; i < s.length;) {
      if (s[i] === '\x1b') {
        const m = /^\x1b\[([?0-9;]*)([@-~])/.exec(s.slice(i, i + 64));
        if (!m) { if (s.length - i < 64 && /^\x1b(\[[?0-9;]*)?$/.test(s.slice(i))) { this.rest = s.slice(i); return; } i++; continue; }
        this.csi(m[1]!, m[2]!);
        i += m[0].length;
        continue;
      }
      const cp = s.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      i += ch.length;
      if (ch === '\r') { this.c = 0; continue; }
      if (ch === '\n') { this.r = Math.min(this.rows - 1, this.r + 1); continue; }
      if (cp < 32) continue;
      if (this.c < this.cols && this.r < this.rows) this.grid[this.r]![this.c] = { ch, ...this.pen };
      this.c++;
    }
  }
  private csi(p: string, f: string): void {
    const n = p.replace('?', '').split(';').map((x) => Number(x || 0));
    if (f === 'H') { this.r = Math.max(0, (n[0] || 1) - 1); this.c = Math.max(0, (n[1] || 1) - 1); }
    else if (f === 'K') { for (let x = this.c; x < this.cols; x++) this.grid[this.r]![x] = { ch: ' ' }; }
    else if (f === 'J' && n[0] === 2) this.grid = Array.from({ length: this.rows }, () => this.blank());
    else if (f === 'm' && !p.startsWith('?')) {
      for (let i = 0; i < n.length; i++) {
        const v = n[i]!;
        if (v === 0) this.pen = {};
        else if (v === 1) this.pen.bold = true;
        else if (v === 2) this.pen.dim = true;
        else if (v === 22) { this.pen.bold = false; this.pen.dim = false; }
        else if (v === 7) this.pen.rev = true;
        else if (v === 27) this.pen.rev = false;
        else if (v === 39) delete this.pen.fg;
        else if (v === 49) delete this.pen.bg;
        else if ((v === 38 || v === 48) && n[i + 1] === 2) { const col = `rgb(${n[i + 2]},${n[i + 3]},${n[i + 4]})`; if (v === 38) this.pen.fg = col; else this.pen.bg = col; i += 4; }
        else if ((v === 38 || v === 48) && n[i + 1] === 5) { const col = x256(n[i + 2]!); if (v === 38) this.pen.fg = col; else this.pen.bg = col; i += 2; }
        else if (v >= 30 && v <= 37) this.pen.fg = BASIC[v - 30];
        else if (v >= 90 && v <= 97) this.pen.fg = BRIGHT[v - 90];
        else if (v >= 40 && v <= 47) this.pen.bg = BASIC[v - 40];
      }
    }
  }
  text(): string { return this.grid.map((l) => l.map((x) => x.ch).join('').trimEnd()).join('\n'); }
  /** Write `to` over the first match of `re` in a row (right-aligned in the match; the styles stay): a test address as dop.example.com. */
  swap(re: RegExp, to: string, row = 0): void {
    const line = this.grid[row]!.map((x) => x.ch).join('');
    const m = re.exec(line);
    if (!m) return;
    const start = m.index + m[0].length - to.length;
    for (let i = m.index; i < m.index + m[0].length; i++) this.grid[row]![i] = { ...this.grid[row]![i]!, ch: i >= start ? to[i - start]! : ' ' };
    if (start < m.index) for (let i = 0; i < to.length; i++) if (start + i >= 0) this.grid[row]![start + i] = { ...this.grid[row]![Math.max(start + i, 0)]!, ch: to[i]! };
  }
  /** The screen as an HTML page (for a PNG), in a dark or light terminal. */
  html(theme: 'dark' | 'light'): string {
    const bg = theme === 'dark' ? '#11161c' : '#f6f3ee';
    const ink = theme === 'dark' ? '#eceef0' : '#1e2730';
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const rows = this.grid.map((l) => l.map((x) => {
      let fg = x.fg ?? ink; let b = x.bg ?? 'transparent';
      if (x.rev) { const t = fg; fg = x.bg ?? bg; b = t; }
      return `<span style="color:${fg};background:${b};${x.bold ? 'font-weight:700;' : ''}${x.dim ? 'opacity:.7;' : ''}">${esc(x.ch)}</span>`;
    }).join('')).join('\n');
    return `<!doctype html><meta charset="utf-8"><body style="margin:0;background:${bg}"><pre style="margin:0;padding:14px 16px;font:14px/1.32 'DejaVu Sans Mono',Menlo,monospace;color:${ink}">${rows}</pre></body>`;
  }
}

// ---------------------------------------------------------------- a dop with SAMPLE data (snapshots, screenshots)

export interface Sample {
  base: string;
  /** What the terminal sent: method, path, body. */
  sent: { method: string; path: string; body: any }[];
  state: { killed: string | null; mayStart: boolean; quick: any[] };
  stop(): void;
}

/**
 * A stand-in dop that answers the calls of the terminal with fixed SAMPLE data (times relative to now), so that a
 * screen is the same at every run: an Inbox with two decisions and two approvals (one for production), spend at 76 %
 * of the budget, two jobs of three, and seven feeds in every state with their 24 hours of volume. `mayStart: false`
 * refuses turning the kill switch off, as the server does for a person who is not a W1 approver. `quick: true` adds
 * three knowledge quick questions (a conflict, sure learned facts of one task asked together, a starter fact with a
 * blank) and the Inbox line for them; an answer takes the question away, as the server does.
 */
export async function sample(o: { killed?: string | null; mayStart?: boolean; quick?: boolean } = {}): Promise<Sample> {
  const now = Date.now();
  const m = 60_000;
  const H = 3_600_000;
  const SKIP = { id: 'skip', label: 'Not sure — skip', action: 'snooze' };
  const EDIT = { id: 'edit', label: 'Edit…', action: 'edit' };
  const part = (id: string, text: string) => ({ id, kind: 'item', refs: [id], question: `“${text}” — is that right for service:billing?`, detail: [], answers: [{ id: 'accept', label: 'Yes, keep it', action: 'accept', recommended: true }, { id: 'reject', label: 'No, drop it', action: 'reject' }, SKIP, EDIT], why: 'Learned from task globex/billing#25, 92% sure.', sources: [{ label: 'task globex/billing#25' }], confidence: 0.92, by: 'code', stamp: `s${id}` });
  const quick = !o.quick ? [] : [
    { id: 'G:F3,F4', kind: 'conflict', refs: ['F3', 'F4'], question: 'Which is current: CI runs on runner ci-old or on ci-new?', detail: ['F3: CI runs on runner ci-old.', 'F4: CI runs on runner ci-new since the move.'],
      answers: [{ id: 'keep-F4', label: 'ci-new (after the move)', action: 'keep', keep: 'F4', recommended: true }, { id: 'keep-F3', label: 'ci-old (as before)', action: 'keep', keep: 'F3' }, { id: 'distinct', label: 'Both are in use', action: 'distinct' }, SKIP, EDIT],
      why: 'Task globex/billing#25 moved CI to ci-new an hour ago.', sources: [{ label: 'F4 from task globex/billing#25' }], confidence: 0.85, by: 'dop', stamp: 'c0nf' },
    { id: 'B:task:globex/billing#25', kind: 'batch', refs: ['F7', 'F8', 'F9'], question: 'Accept all 3 learned facts from task globex/billing#25?', detail: ['F7: The CI cache lives in /var/cache/ci on the runner.', 'F8: CI jobs time out after 30 minutes.', 'F9: CI images come from the local registry mirror.'],
      answers: [{ id: 'accept', label: 'Yes, accept all 3', action: 'accept', recommended: true }, { id: 'split', label: 'One by one', action: 'split' }, { id: 'reject', label: 'No, drop all 3', action: 'reject' }, SKIP, EDIT],
      why: 'All learned from the same work, each at least 92% sure.', sources: [{ label: 'task globex/billing#25' }], confidence: 0.92, by: 'code', stamp: 'b4tch',
      parts: [part('F7', 'The CI cache lives in /var/cache/ci on the runner.'), part('F8', 'CI jobs time out after 30 minutes.'), part('F9', 'CI images come from the local registry mirror.')] },
    { id: 'F12', kind: 'item', refs: ['F12'], question: 'Incidents are announced in [to fill: the channel]. — can you fill in the blank?', detail: ['org:globex'],
      answers: [{ id: 'fill', label: 'Fill it in…', action: 'edit', recommended: true }, { id: 'reject', label: 'Not true for us — drop it', action: 'reject' }, SKIP],
      why: 'Only a person knows this part.', sources: [], confidence: null, by: 'code', stamp: 'f1ll' },
  ];
  const state = { killed: o.killed ?? null, mayStart: o.mayStart ?? true, quick };
  const sent: Sample['sent'] = [];
  const ops = [
    { kind: 'Intake', name: 'jira-platform', type: 'jira', enabled: true, waiting: [], impact: 'tickets of the PLAT project become tasks', changed: { version: 3, by: 'anna', at: now - 6 * 24 * H, why: 'the platform team works in Jira' } },
    { kind: 'Intake', name: 'slack-ops', type: 'slack', enabled: true, waiting: [], impact: 'questions in #ops become tickets' },
    { kind: 'Intake', name: 'gitea-infra', type: 'gitea', enabled: false, waiting: [] },
    { kind: 'Source', name: 'skt', type: 'skt', enabled: true, waiting: [], impact: 'kernel tuning findings' },
    { kind: 'Source', name: 'alert-prod', type: 'alertmanager', enabled: true, waiting: ['PLAT-9'], impact: 'alerts of production', changed: { version: 2, by: 'boris', at: now - 2 * 24 * H, why: 'production alerts in the Inbox' } },
    { kind: 'Source', name: 'subnet', type: 'subnet-operator', enabled: true, waiting: [] },
    { kind: 'Source', name: 'scout', type: 'scout', enabled: false, waiting: [], changed: { version: 4, by: 'anna', at: now - 3 * 24 * H, why: 'too noisy for now' } },
    { kind: 'Source', name: 'alert-staging', type: 'alertmanager', enabled: false, waiting: [], pending: { id: 21, by: 'boris', at: now - 40 * m, why: 'alerts of staging too' } },
  ];
  const vol = (base: number[]) => base.map((x) => x);
  const comps = [
    { id: 'intake:jira:jira-platform', on: true, last: { at: now - 3 * m, ok: true }, everyMs: 5 * m, kind: 'poll', unit: 'ticket', today: { read: 14 } },
    { id: 'slack:slack-ops', on: true, last: { at: now - 1 * m, ok: true }, kind: 'filter', unit: 'message', today: { read: 52 } },
    { id: 'source:skt', on: true, last: { at: now - 4 * m, ok: true }, everyMs: 10 * m, kind: 'poll', today: { read: 6 } },
    { id: 'source:alert-prod', on: true, last: { at: now - 2 * m, ok: false, error: 'HTTP 401 from the Alertmanager API: the token was rotated' }, everyMs: 1 * m, kind: 'poll', unit: 'alert', today: { read: 9 } },
    { id: 'source:subnet', on: false, warn: true, why: 'Its connection to the cloud account is not set up yet.', kind: 'poll', today: { read: 0 } },
    { id: 'source:scout', on: false, last: { at: now - 3 * 24 * H, ok: true }, kind: 'poll', today: { read: 0 } },
  ];
  const zeros = Array(24).fill(0);
  const history = { range: '24h', step: 'hour', at: Array.from({ length: 24 }, (_, i) => now - (23 - i) * H), total: {}, components: {
    'intake:jira:jira-platform': { read: vol([0, 0, 0, 0, 0, 1, 2, 4, 6, 9, 7, 5, 8, 6, 4, 3, 2, 1, 1, 0, 0, 0, 2, 3]), errors: zeros },
    'slack:slack-ops': { read: vol([1, 0, 0, 0, 0, 0, 3, 8, 12, 15, 11, 9, 14, 13, 10, 7, 5, 4, 2, 1, 1, 0, 3, 6]), errors: zeros },
    'source:skt': { read: vol([1, 0, 1, 0, 1, 0, 1, 0, 1, 2, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1, 0, 1]), errors: zeros },
    'source:alert-prod': { read: vol([2, 1, 0, 0, 3, 5, 2, 1, 0, 0, 4, 6, 3, 2, 1, 0, 0, 2, 3, 1, 0, 0, 0, 0]), errors: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1] },
  } };
  const inbox = () => ({
    decisions: [
      { id: 12, title: 'Make the staging cluster private', urgency: 'high', createdBy: 'mcp:helper', created: now - 25 * m },
      { id: 14, title: 'First team for the pilot', urgency: 'medium', createdBy: 'boris', created: now - 3 * H },
    ],
    approvals: [
      { task: 'PLAT-7', step: 'apply', title: 'Resize the production node group', tier: 'W1', env: 'production', requester: 'boris', fourEyes: true, since: now - 5 * m,
        does: 'terraform apply in acme/infra: the node group of production gets larger instances.', change: { action: 'update', object: 'aws_eks_node_group.main', diff: '  scaling_config { desired_size = 3 }\n- instance_types = ["m7i.large"]\n+ instance_types = ["m7i.xlarge"]' } },
      { task: 'PLAT-9', step: 'rollout', title: 'Restart the ingress pods', tier: 'W2', env: 'staging', requester: 'boris', since: now - 12 * m },
    ],
    blocked: [], config: [], asks: [], outbox: [], sshCommands: [], issues: [], sql: [], profiles: 0,
    decided: [{ id: 11, title: 'Rotate the ingress certificates', status: 'answered', chosen: 'Tonight', answeredBy: 'anna' }],
    killed: state.killed ? { key: 'workspace:acme', reason: state.killed } : null,
    knowledgeQuick: state.quick.length,
  });
  const routes: Record<string, () => unknown> = {
    '/api/me': () => ({ name: 'anna', workspace: 'acme', roles: ['platform-lead'], approvals: { you: false }, solo: { you: false } }),
    '/api/inbox': inbox,
    '/api/fleet': () => ({ spend: { day: 7.6, budget: 10 }, workers: [{ task: 'PLAT-7' }, { task: 'PLAT-12' }], wip: 3, operators: [] }),
    '/api/settings/operators': () => ({ operators: ops }),
    '/api/pollers': () => ({ components: comps, history }),
    '/api/tasks': () => [],
    '/api/config/proposals': () => [],
    '/api/audit': () => [],
    '/api/work': () => ({ items: [] }),
    '/api/knowledge/quick': () => ({ questions: state.quick, snoozed: 1, unworded: 0, secondsEach: 8, prepare: null, state: { on: true, runUsd: 0.1, model: 'small' } }),
  };
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const send = (code: number, j: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (u.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': hello\n\n'); return; }
      if (req.method === 'GET') { const f = routes[u.pathname]; return f ? send(200, f()) : send(404, { error: 'not found' }); }
      const body = raw ? JSON.parse(raw) : {};
      sent.push({ method: req.method ?? '', path: u.pathname, body });
      if (u.pathname === '/api/kill') {
        if (body.on === true) { if (!body.reason) return send(400, { error: 'the kill switch needs a reason' }); state.killed = `${body.reason} (anna)`; }
        else { if (!state.mayStart) return send(403, { error: 'only W1 approvers (platform-lead) turn the kill switch off' }); state.killed = null; }
        return send(200, { killed: state.killed ? { key: 'workspace:acme', reason: state.killed } : null });
      }
      if (/^\/api\/tasks\/[^/]+\/(approve|reject)$/.test(u.pathname)) return send(200, { ok: true });
      if (u.pathname === '/api/knowledge/quick/answer') {
        const q = state.quick.find((x) => x.id === body.id) ?? state.quick.flatMap((x) => x.parts ?? []).find((x: any) => x.id === body.id);
        if (!q) return send(404, { error: `no question ${body.id}: it was answered or changed` });
        if (body.stamp !== q.stamp) return send(409, { error: `${body.id} changed since you saw it: look at it again` });
        state.quick = state.quick.filter((x) => x !== q);
        return send(200, { question: q.id, answer: body.answer });
      }
      return send(200, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, sent, state, stop: () => { srv.closeAllConnections(); srv.close(); } };
}
