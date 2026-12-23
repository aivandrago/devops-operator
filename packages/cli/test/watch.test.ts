/**
 * `dop watch` (docs/watch.md): the Claude Code adapter ships metadata only (a sample transcript proves no tool output,
 * file content, prompt, thinking or environment leaves), redacts as dop does, maps a transcript to its work item, reads
 * only transcripts (never a background shell's output file), follows files incrementally, and ships to a real dop
 * through MCP work_log with a work:report token; `run` streams a command; `token set` refuses a token that can do more;
 * `install` writes a unit.
 */
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, WorkBoard, makeRedactor, type Runner } from '@devops-operator/core';
import { ClaudeAdapter, REDACT_PATTERNS, redact, workOf, type WatchLine, type WatchSource } from '../src/watch-claude.js';
import { ClaudeWatch, Shipper, claudeSources, readNew, watch } from '../src/watch.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/claude-transcript.jsonl');
// sample secrets the fixture names as {{NAME}}: built here so the fixture text itself holds no token-shaped string
const SAMPLES: Record<string, string> = { SAMPLE_ANTHROPIC_KEY: 'sk\x2dant-api03-abcdefghijklmnopqrstuvwxyz', SAMPLE_AWS_KEY_ID: 'AKI\x41ABCDEFGHIJKLMNOP', SAMPLE_GITHUB_TOKEN: 'ghp\x5fTOKENFILEMARKER0123456789abcdefghijklmn' };
const fixtureText = () => readFileSync(FIXTURE, 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k: string) => SAMPLES[k]!);
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const MARKERS = /MARKER|hunter2|OUTPUT-PASSWORD|pa55w0rd|AKI\x41ABCDEFGHIJKLMNOP|sk-ant-api03|ghp_TOKENFILE|abcdefghijklmnopqrstuvwxyz0123456789ABCD|\.ssh/;

const parseAll = () => {
  const ad = new ClaudeAdapter();
  const src: WatchSource = {};
  const out: WatchLine[] = [];
  for (const l of fixtureText().split('\n')) if (l.trim()) out.push(...ad.parse(l, src));
  return { out, src };
};

describe('dop watch: the Claude Code adapter', () => {
  it('ships tool names, descriptions, first command lines, exit codes, short text and steps; never outputs, files, prompts, thinking, env', () => {
    const { out, src } = parseAll();
    expect(src).toMatchObject({ key: 'cart-fix', title: 'Fix the cart total', session: '5e1d0c2a-0000-4000-8000-000000000001', project: '/home/dev/shop' });
    expect(out.map((l) => `${l.stream} ${l.text}`)).toEqual([
      'note I will start by reporting the work.',
      'cmd Read',
      'cmd Run the cart tests · npm test -- cart',
      'out exit 1',
      'cmd Read the token file · [command not shown: it names a secret or a credential]',
      'out exit 0',
      'cmd Push the branch · git push https://bot:[REDACTED:url-password]@git.example.com/acme/shop.git fix/cart',
      'out exit 0',
      'cmd Show the environment · env | sort',
      'out exit 0',
      'step Tests red: rounding in the total',
      'note The total rounds each line before summing.',
      'note Fixing it with integer cents.',
      'note third',
      'cmd Edit',
      'cmd Run the cart tests again · npm test -- cart',
      'out exit 0',
      'step Merged: totals in integer cents',
      expect.stringMatching(/^note Done\. A long report\. .{100,}…$/),
    ]);
    // the proof: nothing of what came back, was read, was asked or was thought is in what would be sent
    const all = JSON.stringify(out);
    expect(all).not.toMatch(MARKERS);
    expect(out.every((l) => l.text.length <= 300)).toBe(true);
    expect(out[0]!.at).toBe(Date.parse('2026-12-22T10:00:01.000Z'));
  });

  it('names the work: dop work / work.py start|update|done with key, title and progress', () => {
    expect(workOf('python3 tmp/work.py start nav-145 "Navigation: Inbox" --kind feature')).toEqual({ verb: 'start', key: 'nav-145', title: 'Navigation: Inbox' });
    expect(workOf(`dop work update nav-145 --status waiting-ci --progress 'PR open'`)).toEqual({ verb: 'update', key: 'nav-145', progress: 'PR open' });
    expect(workOf('python3 work.py update 77 --progress "say \\"hi\\""')).toEqual({ verb: 'update', key: '77', progress: 'say "hi"' });
    expect(workOf('git commit -m "work on start"')).toBeUndefined();
  });

  it('redacts exactly as dop does (the same patterns, the same replacements)', () => {
    const core = makeRedactor();
    const corpus = [
      '-----BEGIN RSA PRIVATE\x20KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', 'AKI\x41ABCDEFGHIJKLMNOP', `aws_secret_access_key = ${'a'.repeat(40)}`,
      `AWS_SESSION_TOKEN=${'b'.repeat(120)}`, `ghp_${'c'.repeat(36)}`, `github_pat_${'d'.repeat(60)}`, `glpat-${'e'.repeat(20)}`, `sk-ant-${'f'.repeat(30)}`,
      `xoxb-${'1'.repeat(12)}`, `ATATT${'g'.repeat(30)}`, `ya29.${'h'.repeat(30)}`, 'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl', `Authorization: Bearer ${'i'.repeat(30)}`,
      'https://user:secretpw@host/x', 'password=hunter22 token: abcdefgh client_secret="zzzzzzzz"', 'nothing secret here',
    ];
    for (const c of corpus) expect(redact(c), c).toBe(core(c));
    expect(REDACT_PATTERNS).toHaveLength(14);
  });
});

describe('dop watch: what it reads', () => {
  it('only transcripts: project JSONL, subagent JSONL, task outputs that link to a JSONL; never a plain output file or a secret name', () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-watch-src-'));
    const proj = join(d, 'projects', '-home-dev-shop');
    mkdirSync(join(proj, 'sess-1', 'subagents'), { recursive: true });
    writeFileSync(join(proj, 'sess-1.jsonl'), '{}\n');
    writeFileSync(join(proj, 'sess-1', 'subagents', 'agent-a1.jsonl'), '{}\n');
    writeFileSync(join(proj, 'token-notes.jsonl'), '{}\n');
    writeFileSync(join(proj, 'old.jsonl'), '{}\n');
    utimesSync(join(proj, 'old.jsonl'), new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
    const tasks = join(d, 'tasks');
    mkdirSync(tasks);
    writeFileSync(join(tasks, 'b1shell.output'), 'raw shell output with a SECRET\n');
    const other = join(d, 'elsewhere', 'agent-x.jsonl');
    mkdirSync(join(d, 'elsewhere'));
    writeFileSync(other, '{}\n');
    symlinkSync(other, join(tasks, 'ax.output'));
    symlinkSync(join(d, 'elsewhere'), join(tasks, 'dir.output'));
    const got = claudeSources({ projects: [join(d, 'projects')], tasks: [tasks], sinceMs: 86_400_000 }).map((p) => p.slice(d.length));
    expect(got.sort()).toEqual(['/elsewhere/agent-x.jsonl', '/projects/-home-dev-shop/sess-1.jsonl', '/projects/-home-dev-shop/sess-1/subagents/agent-a1.jsonl']);
  });

  it('follows a file by byte offset, whole lines only; a truncated file is read again from its start', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'dop-watch-off-')), 'x.jsonl');
    writeFileSync(f, 'a\nb\npart');
    const r1 = readNew(f, 0);
    expect(r1).toEqual({ lines: ['a', 'b'], offset: 4 });
    appendFileSync(f, 'ial\nc\n');
    expect(readNew(f, r1.offset)).toEqual({ lines: ['partial', 'c'], offset: 14 });
    expect(readNew(f, 14).lines).toEqual([]);
    writeFileSync(f, 'new\n');
    expect(readNew(f, 14)).toEqual({ lines: ['new'], offset: 4 });
  });

  it('maps by the work it names (lines before the name wait for it), by session or by project; skips what is older than the backfill', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-watch-map-'));
    const f = join(d, 't.jsonl');
    const lines = fixtureText().split('\n');
    writeFileSync(f, `${lines.slice(0, 2).join('\n')}\n`); // the prompt and the first note: nothing names the work yet
    const sent: string[] = [];
    const shipper = new Shipper({ dry: (s) => sent.push(s), log: () => undefined });
    const now = Date.parse('2026-12-22T10:00:00.000Z');
    const w = new ClaudeWatch({ state: { files: {} }, shipper, map: 'work', backfillMs: 3_600_000, now: () => now });
    w.tick([f]);
    expect(shipper.waiting).toBe(0);
    appendFileSync(f, lines.slice(2).join('\n'));
    w.tick([f]);
    await shipper.flush();
    const got = sent.map((s) => JSON.parse(s) as { item: string; stream: string; text: string });
    expect(got[0]).toMatchObject({ item: 'cart-fix', stream: 'note', text: 'I will start by reporting the work.' });
    expect(got).toHaveLength(19);
    expect(sent.join('\n')).not.toMatch(MARKERS);
    for (const [map, item] of [['session', 'session-5e1d0c2a'], ['project', 'project-shop']] as const) {
      const s2: string[] = [];
      const sh = new Shipper({ dry: (s) => s2.push(s), log: () => undefined });
      new ClaudeWatch({ state: { files: {} }, shipper: sh, map, backfillMs: 3_600_000, now: () => now }).tick([f]);
      await sh.flush();
      expect(JSON.parse(s2[0]!).item, map).toBe(item);
      expect(s2).toHaveLength(19);
    }
    // a transcript first seen a day after it was written sends nothing old (only learns its item)
    const s3: string[] = [];
    const sh = new Shipper({ dry: (s) => s3.push(s), log: () => undefined });
    new ClaudeWatch({ state: { files: {} }, shipper: sh, map: 'work', backfillMs: 10 * 60_000, now: () => now + 86_400_000 }).tick([f]);
    await sh.flush();
    expect(s3).toEqual([]);
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-watch-e2e-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'watch-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  tokens.add('ann', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const reporter = mcpTokens.add('agents', ['scope:work:report'], 'dopmcp_');
  const wide = mcpTokens.add('wide', ['scope:work:report', 'scope:tasks:read'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue: loadCatalogue(EXAMPLES), workspace: 'acme', tokens, mcpTokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const tf = (t: string) => { const p = join(dir, `t-${t.slice(-6)}`); writeFileSync(p, t, { mode: 0o600 }); return p; };
  const env = (t: string) => ({ ...process.env, DOP_WATCH_TOKEN_FILE: tf(t), DOP_CONFIG_DIR: join(dir, 'cfg'), XDG_STATE_HOME: join(dir, 'state'), XDG_CONFIG_HOME: join(dir, 'xdg'), HOME: dir, DOP_KEYCHAIN: 'off' });
  const io = (e: NodeJS.ProcessEnv) => { const out: string[] = [], err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: e, keychain: null } }; };
  return { store, dir, url: `http://127.0.0.1:${port}`, reporter, wide, env, io, tf };
}

describe('dop watch against a real dop', () => {
  it('claude --once: the item is made by its key and gets the lines, redacted, nothing else', async () => {
    const w = await world();
    const proj = join(w.dir, 'projects', '-home-dev-shop');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, 's.jsonl'), fixtureText());
    const x = w.io(w.env(w.reporter));
    const code = await watch(['claude', '--projects', join(w.dir, 'projects'), '--once', '--to', w.url, '--backfill', String(60 * 24 * 365)], x.io);
    expect(x.err).toEqual([]);
    expect(code).toBe(0);
    const item = w.store.listWork({ workspace: 'acme' })[0]!;
    expect(item).toMatchObject({ key: 'cart-fix', title: 'Fix the cart total', createdBy: 'mcp:agents' });
    const log = w.store.workLog(item.id);
    expect(log.total).toBe(19);
    expect(JSON.stringify(log)).not.toMatch(MARKERS);
    // a second pass sends nothing again (offsets kept in the state file)
    expect(await watch(['claude', '--projects', join(w.dir, 'projects'), '--once', '--to', w.url], x.io)).toBe(0);
    expect(w.store.workLog(item.id).total).toBe(19);
    expect(existsSync(join(w.dir, 'state', 'dop', 'watch-claude.json'))).toBe(true);
    // a person writes in the item's chat: the next pass with --inbox puts it in the inbox file, once
    new WorkBoard({ store: w.store, workspace: 'acme' }).message('ann', item.id, 'go ahead with the merge');
    const inbox = join(w.dir, 'inbox.jsonl');
    expect(await watch(['claude', '--projects', join(w.dir, 'projects'), '--once', '--to', w.url, '--inbox', inbox], x.io)).toBe(0);
    expect(readFileSync(inbox, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([{ item: 'cart-fix', id: 1, at: expect.any(Number), by: 'ann', text: 'go ahead with the merge' }]);
    expect(await watch(['claude', '--projects', join(w.dir, 'projects'), '--once', '--to', w.url, '--inbox', inbox], x.io)).toBe(0);
    expect(readFileSync(inbox, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 30_000);

  it('run: the command\'s lines and its exit code; the item is made; the code is returned', async () => {
    const w = await world();
    const x = w.io(w.env(w.reporter));
    const code = await watch(['run', 'deploy-7', '--title', 'Deploy 7', '--to', w.url, '--', 'sh', '-c', `echo building; echo "token=${'s'.repeat(12)}"; exit 3`], x.io);
    expect(code).toBe(3);
    const item = w.store.listWork({ workspace: 'acme' })[0]!;
    expect(item.title).toBe('Deploy 7');
    expect(w.store.workLog(item.id).lines.map((l) => `${l.stream} ${l.text}`)).toEqual(['cmd sh -c echo building; echo "token=[REDACTED:assignment]"; exit 3', 'out building', 'out token=[REDACTED:assignment]', 'out exit 3']);
  }, 30_000);

  it('token set: kept in a 600 file; a token with more than work:report is refused; never read from an argument', async () => {
    const w = await world();
    const e = { ...w.env(w.reporter) };
    delete e.DOP_WATCH_TOKEN_FILE;
    const x = w.io(e);
    expect(await watch(['token', 'set', w.url, '--from-file', w.tf(w.wide)], x.io)).toBe(1);
    expect(x.err.join('\n')).toMatch(/can do more than report work/);
    expect(await watch(['token', 'set', w.url, '--from-file', w.tf(w.reporter)], x.io)).toBe(0);
    const file = join(w.dir, 'cfg', 'watch-tokens.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [w.url]: w.reporter });
    expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600);
    expect(await watch(['token', 'check', w.url], x.io)).toBe(0);
    expect(x.out.join('\n')).not.toContain(w.reporter);
    expect(await watch(['token', 'set', w.url, w.reporter], x.io)).toBe(2);
  }, 30_000);

  it('install writes a user unit that runs dop watch (nothing started without --now); a dry run needs --out', async () => {
    const w = await world();
    const x = w.io(w.env(w.reporter));
    if (process.platform === 'darwin') return;
    expect(await watch(['install', '--', 'claude', '--tasks', '/tmp/tasks', '--dry-run'], x.io)).toBe(2);
    expect(await watch(['install', '--name', 'agents', '--', 'claude', '--tasks', '/tmp/tasks'], x.io)).toBe(0);
    const unit = readFileSync(join(w.dir, 'xdg', 'systemd', 'user', 'dop-watch-agents.service'), 'utf8');
    expect(unit).toMatch(/^ExecStart=.* watch claude --tasks \/tmp\/tasks$/m);
    expect(unit).toMatch(/^Nice=10$/m);
    expect(unit).toMatch(/^Restart=on-failure$/m);
    expect(unit).not.toContain(w.reporter);
  }, 30_000);
});
