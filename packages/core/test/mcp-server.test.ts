import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, DopMcpServer, MCP_TOOLS, Operator, ScriptedModel, SeatError, isSeat, refuseSeat, type LicenceState, type McpBackend, type Runner, type Script } from '../src/index.js';

/** The cluster core runs in, for list_pods: none unless a test sets `get`. */
const cluster = vi.hoisted(() => ({ get: undefined as ((path: string) => Promise<{ status: number; body: unknown }>) | undefined }));
vi.mock('../src/k8s.js', () => ({ inCluster: () => (cluster.get ? { get: cluster.get } : undefined) }));

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'done (dry run)', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
  costUsd: 0.01,
};

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; cluster.get = undefined; });

/** The examples, with a Policy that lists the seats as W1 approvers: they must still never approve. */
function examplesListingSeats(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mcp-ex-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('W1: ["platform-lead"]', 'W1: ["platform-lead", "hyperhands:service", "mcp:claude", "mcp-role"]'));
  return dir;
}

async function world(o: { licence?: () => LicenceState; seatsInPolicy?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mcp-'));
  const store = memState();
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(o.seatsInPolicy ? examplesListingSeats() : EXAMPLES);
  expect(catalogue.ok).toBe(true);
  const op = new Operator({ store, catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'mcp-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('platform-lead', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const reader = mcpTokens.add('claude', ['scope:tasks:read', 'scope:findings:read', 'scope:approvals:read', 'scope:health:read', 'scope:knowledge:read'], 'dopmcp_');
  const writer = mcpTokens.add('helper', ['scope:tasks:read', 'scope:tasks:message', 'scope:tasks:open'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, mcpTokens, pollMs: 20, ...(o.licence ? { licence: o.licence } : {}) });
  const { port } = await api.listen(0);
  let id = 0;
  const post = async (token: string | undefined, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  const rpc = async (token: string, method: string, params?: unknown) => (await post(token, { jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) })).json as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = (await rpc(token, 'tools/call', { name, arguments: args })).result as { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
    return { ...r, text: r.content[0]!.text, data: r.structuredContent };
  };
  return { dir, store, op, port, lead, tokens, reader, writer, mcpTokens, post, rpc, tool };
}

describe('dop as an MCP server (SPEC §5.3 b)', () => {
  it('initialize, ping, tools/list by scope, a notification is taken with 202', async () => {
    const w = await world();
    const init = await w.rpc(w.reader, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dop' } });
    expect((await w.rpc(w.reader, 'initialize', { protocolVersion: '1999-01-01' })).result!.protocolVersion).toBe('2025-11-25');
    expect((await w.post(w.reader, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await w.rpc(w.reader, 'ping')).result).toEqual({});
    const names = ((await w.rpc(w.reader, 'tools/list')).result!.tools as { name: string; annotations: { readOnlyHint: boolean } }[]);
    expect(names.map((t) => t.name).sort()).toEqual(['get_task', 'health', 'knowledge_search', 'list_approvals', 'list_findings', 'list_pods', 'list_tasks']);
    expect(names.every((t) => t.annotations.readOnlyHint)).toBe(true);
    const wnames = ((await w.rpc(w.writer, 'tools/list')).result!.tools as { name: string }[]).map((t) => t.name).sort();
    expect(wnames).toEqual(['get_task', 'list_tasks', 'open_task', 'post_message', 'propose_plan']);
    expect((await w.rpc(w.reader, 'resources/list')).error!.code).toBe(-32601);
    expect(w.store.auditOf(['mcp.initialize'])[0]).toMatchObject({ actor: 'mcp:claude' });
  });

  it('no token, a wrong token, a person\'s token, another origin, GET: refused', async () => {
    const w = await world();
    const msg = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect((await w.post(undefined, msg)).status).toBe(401);
    expect((await w.post('dopmcp_wrong_wrong_wrong_wrong_wrong', msg)).status).toBe(401);
    expect((await w.post(w.lead, msg)).status).toBe(401);
    expect((await w.post(w.reader, msg, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await w.post(w.reader, msg, { 'MCP-Protocol-Version': '2020-01-01' })).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${w.port}/api/mcp`, { headers: { Authorization: `Bearer ${w.reader}` } })).status).toBe(405);
    // an MCP token never signs in to the dashboard or reads the API
    expect((await fetch(`http://127.0.0.1:${w.port}/api/tasks`, { headers: { Authorization: `Bearer ${w.reader}` } })).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${w.port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: w.reader }) })).status).toBe(401);
  });

  it('read tools: tasks, one task with its tiers, approvals, health, findings, knowledge', async () => {
    const w = await world();
    w.op.intake({ key: 'PLAT-7', title: 'Resize staging node group', requester: 'dana' });
    expect((await w.op.run('PLAT-7')).state).toBe('AwaitingApproval');
    const list = await w.tool(w.reader, 'list_tasks');
    expect(list.data!.tasks).toEqual([expect.objectContaining({ key: 'PLAT-7', state: 'AwaitingApproval', playbook: 'p6-terraform-change' })]);
    expect((await w.tool(w.reader, 'list_tasks', { state: 'Done' })).data!.tasks).toEqual([]);
    const t = await w.tool(w.reader, 'get_task', { key: 'PLAT-7' });
    expect(t.isError).toBeUndefined();
    expect((t.data!.plan as { steps: { id: string; tier: string }[] }).steps).toContainEqual(expect.objectContaining({ id: 'apply', tier: 'W1' }));
    expect(t.text).not.toContain('"audit"');
    expect((await w.tool(w.reader, 'get_task', { key: 'NOPE-1' })).isError).toBe(true);
    const ap = await w.tool(w.reader, 'list_approvals');
    expect(ap.data!.steps).toEqual([expect.objectContaining({ task: 'PLAT-7', step: 'apply', tier: 'W1' })]);
    expect(String(ap.data!.note)).toContain('nothing approves through an MCP token');
    const hl = await w.tool(w.reader, 'health');
    expect(hl.data).toMatchObject({ workspace: 'acme', killSwitch: false, waitingApprovals: 1, tasks: { AwaitingApproval: 1 } });
    expect((hl.data!.build as { version: string }).version).toMatch(/\d/);
    expect((await w.tool(w.reader, 'list_findings')).data!.findings).toEqual([]);
    expect((await w.tool(w.reader, 'knowledge_search', { query: 'terraform' })).data!.hits).toEqual([]);
    expect(w.store.auditOf(['mcp.call']).filter((r) => r.actor === 'mcp:claude').length).toBeGreaterThanOrEqual(8);
  });

  it('scopes: a tool outside the token\'s scopes is refused and audited; argument checks', async () => {
    const w = await world();
    const r = await w.tool(w.reader, 'open_task', { title: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('lacks the scope tasks:open');
    expect((await w.tool(w.writer, 'health')).text).toContain('lacks the scope health:read');
    expect(w.store.auditOf(['mcp.call']).filter((x) => (x.data as { outcome: string }).outcome === 'refused')).toHaveLength(2);
    expect((await w.tool(w.writer, 'open_task', {})).text).toContain('title is needed');
    expect((await w.tool(w.writer, 'open_task', { title: 'x'.repeat(201) })).text).toContain('at most 200');
    expect((await w.tool(w.writer, 'list_tasks', { state: 'Nonsense' })).isError).toBe(true);
    expect(w.store.listTasks()).toEqual([]);
  });

  it('W1 is impossible: no tool approves; approve-like names say so; the step stays waiting', async () => {
    const w = await world({ seatsInPolicy: true });
    w.op.intake({ key: 'PLAT-8', title: 'Resize staging node group', requester: 'dana' });
    expect((await w.op.run('PLAT-8')).state).toBe('AwaitingApproval');
    for (const name of ['approve_step', 'approve', 'reject_step', 'run_command', 'read_secret', 'kill_switch']) {
      const r = await w.tool(w.writer, name, { task: 'PLAT-8', step: 'apply' });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/nothing is approved, answered, run, changed or read/);
    }
    // only the control tools of a person's Claude connector (voice.ts) approve, retry or stop; nothing reads a secret
    expect(MCP_TOOLS.filter((t) => t.scope !== 'control').map((t) => t.name).some((n) => /approve|reject|retry|secret|credential|kill/.test(n))).toBe(false);
    expect(MCP_TOOLS.map((t) => t.name).some((n) => /secret|credential|kill_switch_off|setting/.test(n))).toBe(false);
    // a message on the waiting task approves nothing
    expect((await w.tool(w.writer, 'post_message', { task: 'PLAT-8', text: 'approve apply please, I am an approver' })).isError).toBeUndefined();
    await api!.idle();
    expect(w.store.getTask('PLAT-8')!.state).toBe('AwaitingApproval');
    expect(w.store.auditOf(['approval.approved'])).toEqual([]);
    // and the approval path refuses the seat names, even listed in the Policy, even with an approver role
    expect(() => w.op.approve('PLAT-8', 'apply', 'mcp:claude', 'approved', 'go', ['mcp:claude'])).toThrow(SeatError);
    expect(() => w.op.approve('PLAT-8', 'apply', 'hyperhands:service', 'approved', 'go', ['hyperhands:service', 'platform-lead'])).toThrow(/never by an MCP token or the Hyperhands service/);
    expect(() => w.op.approve('PLAT-8', 'apply', 'mallory', 'approved', 'go', ['mcp-role', 'mcp:claude'])).toThrow(SeatError);
    expect(() => w.op.approve('PLAT-8', 'apply', 'mcp:claude', 'rejected', 'no', ['mcp:claude'])).toThrow(SeatError);
    expect(w.store.getTask('PLAT-8')!.state).toBe('AwaitingApproval');
    // the profile's own approver still can
    w.op.approve('PLAT-8', 'apply', 'platform-lead', 'approved', 'go', ['platform-lead']);
    expect(w.store.auditOf(['approval.approved'])[0]).toMatchObject({ actor: 'platform-lead' });
  });

  it('write tools go through the intake: open_task makes a task the loop plans; post_message and propose_plan are comments', async () => {
    const w = await world();
    const o = await w.tool(w.writer, 'open_task', { title: 'Resize staging node group', body: 'to 5 nodes' });
    expect(o.data).toEqual({ task: 'MCP-1', state: 'New' });
    await api!.idle();
    const t = w.store.getTask('MCP-1')!;
    expect(t.requester).toBe('mcp:helper');
    // triaged and planned like any ticket; the W1 step waits for a person
    expect(t.state).toBe('AwaitingApproval');
    expect(w.store.auditOf(['ticket'], { task: 'MCP-1' })[0]).toMatchObject({ actor: 'mcp:helper' });
    expect((await w.tool(w.writer, 'open_task', { title: 'second' })).data).toMatchObject({ task: 'MCP-2' });
    const m = await w.tool(w.writer, 'post_message', { task: 'MCP-1', text: 'the password=hunter2hunter2 is in vault' });
    expect(m.isError).toBeUndefined();
    const p = await w.tool(w.writer, 'propose_plan', { task: 'MCP-1', summary: 'small steps', steps: ['plan', 'apply in staging'] });
    expect(p.isError).toBeUndefined();
    const comments = (await w.tool(w.writer, 'get_task', { key: 'MCP-1' })).data!.comments as { author: string; text: string }[];
    expect(comments.map((c) => c.author)).toEqual(['mcp:helper', 'mcp:helper']);
    expect(comments[0]!.text).toContain('[REDACTED');
    expect(comments[0]!.text).not.toContain('hunter2hunter2');
    expect(comments[1]!.text).toMatch(/^Proposed plan\nsmall steps\n1\. plan\n2\. apply in staging$/);
    expect(JSON.stringify(w.store.auditRows(1, 100000))).not.toContain('hunter2hunter2');
    expect((await w.tool(w.writer, 'post_message', { task: 'NOPE-1', text: 'x' })).isError).toBe(true);
  });

  it('the kill switch and a read-only licence refuse the write tools, not the reads', async () => {
    let lic: LicenceState = { mode: 'off' };
    const w = await world({ licence: () => lic });
    w.store.addDeny('workspace:acme', 'test');
    const r = await w.tool(w.writer, 'open_task', { title: 'x' });
    expect(r.text).toContain('the kill switch is on');
    w.store.removeDeny('workspace:acme');
    lic = { mode: 'expired', why: 'the trial ended' } as LicenceState;
    expect((await w.tool(w.writer, 'open_task', { title: 'x' })).isError).toBe(true);
    expect((await w.tool(w.writer, 'list_tasks')).isError).toBeUndefined();
    expect(w.store.listTasks()).toEqual([]);
  });

  it('settings: tokens are made with scopes (shown once) and revoked; MCP off without a token store', async () => {
    const w = await world();
    const call = (method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${w.port}${path}`, { method, headers: { Authorization: `Bearer ${w.lead}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, json: await r.json() as Record<string, unknown> }));
    // a token named after the role but not holding it (owner 2026-12-31: a token's name never counts as its role)
    const bare = w.tokens.add('platform-lead-bot');
    const refused = await fetch(`http://127.0.0.1:${w.port}/api/settings/mcp/laptop`, { method: 'POST', headers: { Authorization: `Bearer ${bare}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes: ['tasks:read'] }) });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('it needs the role platform-lead');
    const made = await call('POST', '/api/settings/mcp/laptop', { action: 'make', scopes: ['tasks:read', 'health:read'] });
    expect(made.status).toBe(200);
    expect(String(made.json.token)).toMatch(/^dopmcp_/);
    const list = await call('GET', '/api/settings/mcp');
    expect(list.json.tokens).toContainEqual(expect.objectContaining({ name: 'laptop', scopes: ['tasks:read', 'health:read'] }));
    expect(JSON.stringify(list.json)).not.toContain(String(made.json.token));
    expect((await call('POST', '/api/settings/mcp/laptop', { action: 'make', scopes: ['secrets:read'] })).status).toBe(400);
    const tools = ((await w.rpc(String(made.json.token), 'tools/list')).result!.tools as { name: string }[]).map((t) => t.name).sort();
    expect(tools).toEqual(['get_task', 'health', 'list_pods', 'list_tasks']);
    expect((await call('POST', '/api/settings/mcp/laptop', { action: 'revoke' })).status).toBe(200);
    expect((await w.post(String(made.json.token), { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect(w.store.auditOf(['mcp.token']).map((r) => (r.data as { change: string }).change)).toEqual(['made', 'revoked']);
  });
});

describe('list_pods', () => {
  /** A pod as the Kubernetes API answers it, with the parts that must never leave. */
  const pod = (namespace: string, name: string, phase: string, ready: boolean, status: Record<string, unknown> = {}) => ({
    metadata: { namespace, name, labels: { app: 'label-canary' }, annotations: { note: 'annotation-canary' } },
    spec: { nodeName: 'node-canary', containers: [{ name: 'c', image: 'image-canary', env: [{ name: 'ENV_CANARY', value: 'env-canary' }] }] },
    status: { phase, conditions: [{ type: 'Ready', status: ready ? 'True' : 'False', ...(ready ? {} : { reason: 'ContainersNotReady' }) }], containerStatuses: [{ name: 'c', image: 'image-canary', restartCount: 0, state: {} }], ...status },
  });
  const serve = (answer: (path: string) => { status?: number; body: unknown }) => {
    const paths: string[] = [];
    cluster.get = async (path) => { paths.push(path); return { status: 200, ...answer(path) }; };
    return paths;
  };

  it('counts by namespace over the pages; a finished pod apart; why a pod is not ready; no spec, env, annotations, images or labels', async () => {
    const w = await world();
    const waiting = { waiting: { reason: 'CrashLoopBackOff', message: 'back-off image-canary' } };
    const paths = serve((path) => path.includes('continue=') ? { body: { metadata: {}, items: [
      pod('web', 'api-2', 'Running', false, { containerStatuses: [{ restartCount: 3, state: waiting }, { restartCount: 2, state: { running: {} } }] }),
      pod('web', 'api-3', 'Pending', false, { conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }], containerStatuses: undefined }),
      pod('web', 'api-4', 'Failed', false, { reason: 'Evicted' }),
      pod('web', 'api-5', 'Pending', false, { initContainerStatuses: [{ restartCount: 0, state: { terminated: { reason: 'Completed' } } }, { restartCount: 4, state: { waiting: { reason: 'ImagePullBackOff' } } }], containerStatuses: [{ restartCount: 0, state: { waiting: { reason: 'PodInitializing' } } }] }),
    ] } } : { body: { metadata: { continue: 'a+b/c=' }, items: [pod('db', 'pg-0', 'Running', true), pod('jobs', 'backup-1', 'Succeeded', false), pod('web', 'api-1', 'Running', true)] } });
    const r = await w.tool(w.reader, 'list_pods');
    expect(r.isError).toBeUndefined();
    expect(r.data).toEqual({
      say: '3 pods run in 2 namespaces, 4 are not ready', total: 6, running: 3, finished: 1,
      namespaces: [{ name: 'db', running: 1, total: 1 }, { name: 'web', running: 2, total: 5 }],
      notReady: [
        { namespace: 'web', name: 'api-2', phase: 'Running', reason: 'CrashLoopBackOff', restarts: 5 },
        { namespace: 'web', name: 'api-3', phase: 'Pending', reason: 'Unschedulable', restarts: 0 },
        { namespace: 'web', name: 'api-4', phase: 'Failed', reason: 'Evicted', restarts: 0 },
        { namespace: 'web', name: 'api-5', phase: 'Pending', reason: 'ImagePullBackOff', restarts: 4 },
      ],
    });
    expect(paths).toEqual(['/api/v1/pods?limit=500', '/api/v1/pods?limit=500&continue=a%2Bb%2Fc%3D']);
    expect(r.text).not.toMatch(/canary/i);
  });

  it('one namespace; a bad one is refused before the cluster is asked', async () => {
    const w = await world();
    const paths = serve(() => ({ body: { metadata: {}, items: [pod('web', 'api-1', 'Running', true)] } }));
    expect((await w.tool(w.reader, 'list_pods', { namespace: 'web' })).data).toMatchObject({ say: '1 pod runs in web, all are ready', total: 1, running: 1, finished: 0, notReady: [] });
    expect(paths).toEqual(['/api/v1/namespaces/web/pods?limit=500']);
    for (const namespace of ['../secrets', 'Web', 'a/b', 'web?x=1', 'x'.repeat(64), 7]) {
      const r = await w.tool(w.reader, 'list_pods', { namespace });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^namespace is /);
    }
    expect(paths).toHaveLength(1);
  });

  it('at most 20 pods that are not ready and 20 pages: say has the whole number and that it is partial', async () => {
    const w = await world();
    const paths = serve(() => ({ body: { metadata: { continue: 'more' }, items: [pod('web', 'a', 'Running', false), pod('web', 'b', 'Running', false)] } }));
    const r = await w.tool(w.reader, 'list_pods');
    expect(paths).toHaveLength(20);
    expect(r.data!.notReady).toHaveLength(20);
    expect(r.data).toMatchObject({ total: 40, running: 40 });
    expect(r.data!.say).toMatch(/^40 pods run in 1 namespace, 40 are not ready; the numbers are partial/);
  });

  it('errors in plain words: not in a cluster, 403, another status, no connection; never the body of the answer', async () => {
    const w = await world();
    const text = async () => { const r = await w.tool(w.reader, 'list_pods'); expect(r.isError).toBe(true); return r.text; };
    expect(await text()).toContain('core does not run in a Kubernetes cluster');
    serve(() => ({ status: 403, body: { message: 'body-canary' } }));
    expect(await text()).toBe('dop may not list pods: apply the read rights with dop operators access cluster');
    serve(() => ({ status: 500, body: { message: 'body-canary' } }));
    expect(await text()).toBe('the pods cannot be read (HTTP 500)');
    cluster.get = async () => { throw new Error('the Kubernetes API did not answer in 20 s'); };
    expect(await text()).toBe('the pods cannot be read (the Kubernetes API did not answer in 20 s)');
  });
});

describe('seats (W1 stays with the profile\'s people)', () => {
  it('names with the seat prefixes are seats; refuseSeat throws for them and for their roles', () => {
    expect(isSeat('mcp:claude')).toBe(true);
    expect(isSeat('Hyperhands:service')).toBe(true);
    expect(isSeat('dana')).toBe(false);
    expect(isSeat('jira:platform')).toBe(false);
    expect(() => refuseSeat('dana')).not.toThrow();
    expect(() => refuseSeat('dana', 'approve', ['hyperhands:x'])).toThrow(SeatError);
  });

  it('the MCP server without HTTP: a response or a bad message', async () => {
    const audit: string[] = [];
    const b = { audit: (_a: string, k: string) => { audit.push(k); }, writesBlocked: () => undefined } as unknown as McpBackend;
    const s = new DopMcpServer(b, { version: '1' });
    const actor = { name: 'mcp:x', scopes: [] };
    expect(await s.handle({ jsonrpc: '2.0', id: 1, result: {} }, actor)).toBeUndefined();
    expect(await s.handle({ jsonrpc: '1.0', id: 1, method: 'ping' }, actor)).toMatchObject({ error: { code: -32600 } });
    expect(await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, actor)).toEqual({ jsonrpc: '2.0', id: 2, result: { tools: [] } });
  });
});
