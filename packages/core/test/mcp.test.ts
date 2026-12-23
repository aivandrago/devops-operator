import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type Agent, type Policy, type ToolServer } from '@devops-operator/resources';
import { decide } from '@devops-operator/policy';
import { SqliteStateStore } from '@devops-operator/state';
import {
  Broker, HttpTransport, McpClient, McpError, Operator, ScriptedModel, StdioTransport, headerOf, makeRedactor, mcpToolName, mcpTools,
  type Gate, type KeyringPort, type McpFetch, type StdioPipe,
} from '../src/index.js';
import { handle } from './fixtures/fake-mcp.mjs';

const STDIO_SERVER = join(import.meta.dirname, 'fixtures/fake-mcp-stdio.mjs');
const TOKEN = 'mcp-secret-token-0123456789';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

/** The fake server as a child process over stdin and stdout, as a worker's long exec would be. */
function child(env: Record<string, string> = {}): StdioPipe & { kill(): void } {
  const c = spawn(process.execPath, [STDIO_SERVER], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  c.stderr.on('data', (d: Buffer) => { err += d.toString(); });
  const closed = new Promise<string>((r) => c.on('close', () => r(err)));
  cleanup.push(() => { c.kill(); return closed; });
  return { write: (b) => { c.stdin.write(b); }, end: () => c.stdin.end(), onStdout: (cb) => c.stdout.on('data', cb), closed, kill: () => c.kill() };
}

interface Seen { method: string; path: string; auth?: string; session?: string; version?: string; body?: any }
/** The fake server over Streamable HTTP; tools/call answers come as an event stream when `sse`. */
async function httpServer(o: { sse?: boolean; redirectTo?: string; version?: string; slowMs?: number; bigBytes?: number; status?: number } = {}) {
  const seen: Seen[] = [];
  const calls: { name: string; args: unknown }[] = [];
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method!, path: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers['mcp-session-id'] ? { session: String(req.headers['mcp-session-id']) } : {}), ...(req.headers['mcp-protocol-version'] ? { version: String(req.headers['mcp-protocol-version']) } : {}), ...(body ? { body: JSON.parse(body) } : {}) });
    if (o.redirectTo) { res.writeHead(307, { location: o.redirectTo }); res.end(); return; }
    if (o.status) { res.writeHead(o.status); res.end(); return; }
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
    const m = JSON.parse(body);
    const r = await handle(m, { auth: req.headers.authorization, calls, slowMs: o.slowMs, bigBytes: o.bigBytes, version: o.version });
    if (!r) { res.writeHead(202); res.end(); return; }
    const session = m.method === 'initialize' ? { 'mcp-session-id': 'sess-1' } : {};
    if (o.sse && m.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...session });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...session });
    res.end(JSON.stringify(r));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanup.push(() => { srv.closeAllConnections(); return new Promise((r) => srv.close(r)); });
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, seen, calls };
}

const code = async (p: Promise<unknown>) => { try { await p; return 'resolved'; } catch (e) { return e instanceof McpError ? e.code : `other: ${(e as Error).message}`; } };

describe('MCP client over stdio', () => {
  it('initializes, lists every page, calls tools; a stray log line is skipped', async () => {
    const c = new McpClient(new StdioTransport(child()));
    await c.initialize();
    expect(c.server).toEqual({ name: 'fake', version: '1.0', protocolVersion: '2025-11-25' });
    expect((await c.listTools()).map((t) => t.name)).toHaveLength(10);
    expect(await c.callTool('get_issue', { id: '7' })).toMatchObject({ text: expect.stringContaining('issue 7'), isError: false });
    expect((await c.callTool('list_items', {})).text).toBe('one\n[image content left out]\ntwo');
    expect(await c.callTool('broken', {})).toMatchObject({ text: 'it broke', isError: true });
    expect(await code(c.callTool('nope', {}))).toBe('server');
    await c.close();
  });

  it('a slow call times out, an oversize answer is refused, and the session goes on', async () => {
    const c = new McpClient(new StdioTransport(child({ FAKE_SLOW_MS: '3000', FAKE_BIG: '50000' }), { maxBytes: 10_000 }), { timeoutMs: 300 });
    await c.initialize();
    expect(await code(c.callTool('slow', {}))).toBe('timeout');
    expect(await code(c.callTool('big', {}))).toBe('too-large');
    expect((await c.callTool('get_issue', { id: '8' })).text).toContain('issue 8');
  });

  it('a server that stops fails what waits, with the end of its stderr', async () => {
    const p = child({ FAKE_SLOW_MS: '5000' });
    const c = new McpClient(new StdioTransport(p));
    await c.initialize();
    const waiting = c.callTool('slow', {});
    p.kill();
    await expect(waiting).rejects.toThrow(/stopped: fake server started/);
    expect(await code(c.callTool('get_issue', { id: '1' }))).toBe('closed');
  });
});

describe('MCP client over Streamable HTTP', () => {
  it('keeps the session and the agreed version, reads JSON and event-stream answers, ends the session', async () => {
    const s = await httpServer({ sse: true });
    const c = new McpClient(new HttpTransport(s.url));
    await c.initialize();
    const tools = await c.listTools();
    expect(tools.map((t) => t.name)).toContain('whoami');
    expect((await c.callTool('get_issue', { id: '9' })).text).toContain('issue 9');
    await c.close();
    expect(s.seen.map((x) => [x.method, x.body?.method ?? '', x.session ?? '', x.version ?? ''])).toEqual([
      ['POST', 'initialize', '', ''],
      ['POST', 'notifications/initialized', 'sess-1', '2025-11-25'],
      ['POST', 'tools/list', 'sess-1', '2025-11-25'],
      ['POST', 'tools/list', 'sess-1', '2025-11-25'],
      ['POST', 'tools/call', 'sess-1', '2025-11-25'],
      ['DELETE', '', 'sess-1', '2025-11-25'],
    ]);
    expect(s.seen[0]!.body.params).toMatchObject({ protocolVersion: '2025-11-25', clientInfo: { name: 'devops-operator' } });
  });

  it('refuses an old protocol, an oversize answer, a slow answer and a refused credential', async () => {
    expect(await code(new McpClient(new HttpTransport((await httpServer({ version: '2024-11-05' })).url)).initialize())).toBe('protocol');
    const big = new McpClient(new HttpTransport((await httpServer({ bigBytes: 50_000 })).url, { maxBytes: 10_000 }));
    await big.initialize();
    expect(await code(big.callTool('big', {}))).toBe('too-large');
    const slow = new McpClient(new HttpTransport((await httpServer({ slowMs: 3000 })).url), { timeoutMs: 300 });
    await slow.initialize();
    expect(await code(slow.callTool('slow', {}))).toBe('timeout');
    expect(await code(new McpClient(new HttpTransport((await httpServer({ status: 401 })).url)).initialize())).toBe('refused');
  });

  it('sends the token only to its own address: a redirect is not followed', async () => {
    const other = await httpServer();
    const s = await httpServer({ redirectTo: other.url });
    const c = new McpClient(new HttpTransport(s.url, { authorization: `Bearer ${TOKEN}` }));
    await expect(c.initialize()).rejects.toThrow(/redirect .*not followed/);
    expect(s.seen.map((x) => x.auth)).toEqual([`Bearer ${TOKEN}`]);
    expect(other.seen).toEqual([]);
  });
});

// ---------------------------------------------------------------- tools for agents, under the policy

const SERVER: ToolServer['spec'] = {
  type: 'mcp-http',
  url: 'https://mcp.example.test/mcp',
  tools: [
    { name: 'get_*', tier: 'R' }, { name: 'list_items', tier: 'R' }, { name: 'slow', tier: 'R' }, { name: 'big', tier: 'R' },
    { name: 'broken', tier: 'R' }, { name: 'whoami', tier: 'R' }, { name: 'add_comment', tier: 'W0' }, { name: 'merge_it', tier: 'W1' }, { name: 'drop_all', tier: 'W0' },
  ],
  deny: ['drop_*'],
};
const AGENT: Agent['spec'] = { role: 'task', model: 'm', instructions: 'i', tools: [{ server: 'tracker', allow: ['get_*', 'list_items', 'slow', 'big', 'broken', 'whoami', 'add_comment', 'merge_it', 'drop_all', 'hidden'] }] };
const policy = (autonomy: 'auto' | 'dry-run'): Policy['spec'] => ({ autonomy, environments: { dev: { W0: 'auto', W1: 'approve' } }, approvers: { W1: ['lead'] } });
const gateOf = (p: Policy['spec'], servers: Record<string, ToolServer['spec']>): Gate => (call) => decide({ policy: p, agent: AGENT, servers, call, env: 'dev' });

/** The fake server answering in process, as fetch would; records where each request went and with which header. */
function fetchFake(o: { slowMs?: number; bigBytes?: number } = {}) {
  const sent: { url: string; auth?: string; method?: string }[] = [];
  const calls: { name: string }[] = [];
  const f: McpFetch = async (url, init) => {
    sent.push({ url, ...(init.headers.authorization ? { auth: init.headers.authorization } : {}), ...(init.body ? { method: JSON.parse(init.body).method } : {}) });
    if (!init.body) return new Response(null, { status: 200 });
    const r = await handle(JSON.parse(init.body), { auth: init.headers.authorization, calls, slowMs: o.slowMs, bigBytes: o.bigBytes });
    return r ? new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response(null, { status: 202 });
  };
  return { f, sent, calls };
}

function setFor(o: { autonomy?: 'auto' | 'dry-run'; fake?: ReturnType<typeof fetchFake>; maxResultChars?: number; timeoutMs?: number; server?: Partial<ToolServer['spec']>; authorization?: string; spawn?: () => Promise<StdioPipe> } = {}) {
  const servers = { tracker: { ...SERVER, ...(o.server ?? {}) } as ToolServer['spec'] };
  const audit: { kind: string; data: Record<string, unknown> }[] = [];
  const fake = o.fake ?? fetchFake();
  const redact = makeRedactor();
  const set = mcpTools({
    task: 'T-1', step: 'read', agent: AGENT, servers, gate: gateOf(policy(o.autonomy ?? 'auto'), servers), redact,
    audit: (kind, data) => audit.push({ kind, data }), fetch: fake.f,
    ...(o.authorization ? { authorization: async () => o.authorization! } : {}),
    ...(o.spawn ? { spawn: o.spawn } : {}),
    ...(o.maxResultChars ? { maxResultChars: o.maxResultChars } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  });
  return { set, audit, fake };
}
const run = async (set: Awaited<ReturnType<typeof mcpTools>>, tool: string, args: object = {}) => {
  const t = set.tools.find((x) => x.name === mcpToolName('tracker', tool));
  if (!t) throw new Error(`${tool} is not offered`);
  return t.run({ arguments: JSON.stringify(args) }, new AbortController().signal);
};

describe('MCP tools for an agent', () => {
  it('offers only declared, allowed, not denied tools, named after the server', async () => {
    const { set, audit } = setFor();
    const s = await set;
    expect(s.tools.map((t) => t.name).sort()).toEqual(['add_comment', 'big', 'broken', 'get_issue', 'list_items', 'merge_it', 'slow', 'whoami'].map((n) => `tracker__${n}`).sort());
    expect(s.tools.find((t) => t.name === 'tracker__merge_it')!.description).toContain('tier W1');
    expect(audit[0]).toMatchObject({ kind: 'mcp.connected', data: { server: 'tracker', listed: 10 } });
    expect(mcpToolName('a-very-long-server-name-for-tools', 'and_a_very_long_tool_name_as_well_here')).toMatch(/^[A-Za-z0-9_-]{54}$/);
  });

  it('a call runs under the policy: R runs, its result is redacted and the audit has a hash of the arguments only', async () => {
    const { set, audit } = setFor();
    const r = await run(await set, 'get_issue', { id: '42' });
    expect(r.text).toContain('issue 42');
    expect(r.text).toContain('[REDACTED:github-token]');
    const call = audit.find((a) => a.kind === 'mcp.call')!.data;
    expect(call).toMatchObject({ server: 'tracker', tool: 'get_issue', tier: 'R', outcome: 'ok', args: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(JSON.stringify(call)).not.toContain('42');
  });

  it('W1 waits for a person and dry-run refuses W0: neither reaches the server', async () => {
    const fake = fetchFake();
    const { set, audit } = setFor({ fake });
    const w1 = await run(await set, 'merge_it');
    expect(w1).toMatchObject({ isError: true, text: expect.stringContaining('needs a human approval') });
    expect((await run(await set, 'add_comment')).text).toBe('add_comment done');
    const dry = setFor({ autonomy: 'dry-run', fake });
    expect((await run(await dry.set, 'add_comment')).text).toMatch(/^refused: dry-run/);
    expect(fake.calls.map((c) => c.name)).toEqual(['add_comment']);
    expect(audit.filter((a) => a.kind === 'mcp.call').map((a) => a.data.outcome)).toEqual(['needs-approval', 'ok']);
    expect(dry.audit.find((a) => a.kind === 'mcp.call')!.data.outcome).toBe('denied');
  });

  it('errors, timeouts and oversize results come back as tool errors; a long result is cut', async () => {
    const { set, audit } = setFor({ fake: fetchFake({ slowMs: 2000, bigBytes: 5000 }), timeoutMs: 300, maxResultChars: 1000 });
    const s = await set;
    expect(await run(s, 'broken')).toEqual({ text: 'it broke', isError: true });
    expect(await run(s, 'slow')).toMatchObject({ isError: true, text: expect.stringContaining('no answer in') });
    const big = await run(s, 'big');
    expect(big.text).toMatch(/x{1000}\n… \[cut at 1000 characters\]$/);
    expect((await s.tools[0]!.run({ arguments: '[1]' }, new AbortController().signal)).text).toMatch(/must be one JSON object/);
    expect(audit.filter((a) => a.kind === 'mcp.call').map((a) => a.data.outcome)).toEqual(['error', 'timeout', 'ok']);
  });

  it('sends the credential only to the server address, and the model never sees it', async () => {
    const fake = fetchFake();
    const { set } = setFor({ fake, authorization: `Bearer ${TOKEN}`, server: { credential: 'tracker-token' } });
    const r = await run(await set, 'whoami');
    expect(r.text).toBe('auth=[REDACTED]');
    expect(new Set(fake.sent.map((x) => `${x.url} ${x.auth}`))).toEqual(new Set([`https://mcp.example.test/mcp Bearer ${TOKEN}`]));
  });

  it('a stdio server runs only where a worker starts it', async () => {
    const stdio = { type: 'mcp-stdio', url: undefined, command: ['fake-mcp'] } as Partial<ToolServer['spec']>;
    const none = await setFor({ server: stdio }).set;
    expect(none.tools).toEqual([]);
    expect(none.unavailable[0]!.error).toMatch(/only in a task worker/);
    const started: string[] = [];
    const { set } = setFor({ server: stdio, spawn: async () => { started.push('x'); return child(); } });
    const s = await set;
    expect(started).toHaveLength(1);
    expect((await run(s, 'get_issue', { id: '5' })).text).toContain('issue 5');
    await s.close();
  });
});

// ---------------------------------------------------------------- in a task, with the broker

function catalogue(extra: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mcp-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const a = join(dir, 'agents/terraform-specialist.yaml');
  writeFileSync(a, readFileSync(a, 'utf8').replace('  tools:\n', '  tools:\n    - server: tracker\n      allow: [get_*, merge_it]\n'));
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('spec:\n  environments:', 'spec:\n  autonomy: auto\n  environments:'));
  writeFileSync(join(dir, 'tools/tracker.yaml'), extra);
  return loadCatalogue(dir);
}
const TRACKER = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: tracker, workspace: acme }
spec:
  type: mcp-http
  url: https://mcp.example.test/mcp
  credential: tracker-token
  tools:
    - { name: get_*, tier: R }
    - { name: merge_it, tier: W1 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: tracker-token, workspace: acme }
spec:
  type: github-token
  source: { keychain: tracker-token }
`;

describe('an agent uses an MCP server in a task', () => {
  it('gets its tools, the token from the broker goes only to the server, W1 is held, and the audit has every call', async () => {
    const cat = catalogue(TRACKER);
    expect(cat.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
    const store = new SqliteStateStore(':memory:');
    const redact = makeRedactor();
    const keyring: KeyringPort = { async get(_ws, item) { if (item !== 'tracker-token') throw new Error(`unexpected ${item}`); return TOKEN; } };
    const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring, minters: [], redact });
    const fake = fetchFake();
    const names: string[][] = [];
    const model = new ScriptedModel({
      structured: {
        triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'dev', inputs: [{ name: 'repo', value: 'a/b' }, { name: 'environment', value: 'dev' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (r: any) => ({ steps: r.schema.properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: '' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: (r) => {
        names.push(r.tools.map((t) => t.name));
        return { calls: [{ tool: 'tracker__get_issue', input: { arguments: '{"id":"3"}' } }, { tool: 'tracker__merge_it', input: {} }, { tool: 'tracker__whoami', input: {} }], text: 'ok' };
      },
    });
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', broker, mcp: { fetch: fake.f }, runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
    op.intake({ key: 'PLAT-9', title: 't' });
    const out = await op.run('PLAT-9');
    expect(out.state).toBe('AwaitingApproval'); // the W1 apply step of the playbook
    expect(names[0]).toEqual(expect.arrayContaining(['tracker__get_issue', 'tracker__merge_it']));
    expect(names[0]).not.toContain('tracker__whoami'); // declared nowhere: never offered
    expect(fake.calls.map((c) => c.name)).toEqual(['get_issue', 'get_issue', 'get_issue']); // one per step that ran the agent; merge_it never
    expect(new Set(fake.sent.map((x) => `${x.url} ${x.auth}`))).toEqual(new Set([`https://mcp.example.test/mcp Bearer ${TOKEN}`]));
    const steps = store.getSteps('PLAT-9').filter((s) => s.state === 'done');
    expect(JSON.stringify(steps.map((s) => s.result))).toContain('tier W1');
    const calls = store.auditOf(['mcp.call'], { task: 'PLAT-9' }).map((r) => r.data as Record<string, unknown>);
    expect(calls[0]).toMatchObject({ server: 'tracker', tool: 'get_issue', outcome: 'ok', args: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(store.auditOf(['cred.used'], { task: 'PLAT-9' })[0]!.data).toMatchObject({ credential: 'tracker-token', for: 'ToolServer tracker' });
    expect(store.auditOf(['mcp.unavailable'], { task: 'PLAT-9' })[0]!.data).toMatchObject({ server: 'github-mcp', error: expect.stringContaining('only in a task worker') });
    expect(JSON.stringify(store.auditRows(0, 100_000))).not.toContain(TOKEN);
  });

  it('a resource that would leak a credential or run stdio in core is invalid', () => {
    const bad = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: in-core, workspace: acme }
spec: { type: mcp-stdio, command: [x], runsIn: core, tools: [{ name: a, tier: R }] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: plain-http, workspace: acme }
spec: { type: mcp-http, url: "http://mcp.example.test/mcp", credential: gh-app, tools: [{ name: a, tier: R }] }
`;
    const cat = catalogue(TRACKER + '---\n' + bad);
    const errs = Object.fromEntries(cat.invalid.map((e) => [e.name, e.errors.join('; ')]));
    expect(errs['in-core']).toMatch(/runs in the task's worker/);
    expect(errs['plain-http']).toMatch(/only over https/);
    expect(errs['plain-http']).toMatch(/github-app credential cannot be sent/);
  });

  it('the header has the form the service expects', () => {
    expect(headerOf('github-token', 'ghp_x\n')).toBe('Bearer ghp_x');
    expect(headerOf('gitea-token', '{"url":"https://g","token":"t1"}')).toBe('Bearer t1');
    expect(headerOf('atlassian-token', 'me@x.io:tok')).toBe(`Basic ${Buffer.from('me@x.io:tok').toString('base64')}`);
  });
});
