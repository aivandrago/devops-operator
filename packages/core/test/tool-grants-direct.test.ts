/**
 * An agent's tool switches apply at once for a person who may approve them (owner 2026-12-29): the two-person rule off, a person signed in with a code, the Policy's approvals.toolGrants not `propose`.
 * Saved and approved in one step (config.saved + config.approved, both direct); Undo restores the version before;
 * Approve here on an old proposal; the rule on, a token, the Policy's propose and a chat card keep the proposal. The
 * Connect a system bundle takes the same path only when the agents' grants are its only parts that need approval.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, Settings, agentToolRows, stepAt, totp } from '../src/index.js';

const PROFILE = (policyMore = '') => `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { title: ACME, policy: default }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec:
  environments: { dev: { W0: auto, W1: approve } }
  approvers: { W1: [platform-lead] }
${policyMore}---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: sonnet-exec }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-dop, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: [acme/*] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea-dop, workspace: acme }
spec:
  type: gitea
  credential: gitea-dop
  tools:
    - { name: pulls, tier: R }
    - { name: ci, tier: R }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea-dop
  tools:
    - { name: pulls, tier: R }
    - { name: comment, tier: W0 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: developer, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Fix things.
    Open pull requests.
`;

function world(policyMore = '') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tool-direct-'));
  writeFileSync(join(dir, 'all.yaml'), PROFILE(policyMore));
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) }), workspace: 'acme', owner: 'test' });
  return { dir, store, config, settings, op: op! };
}

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { twoPerson?: boolean; policy?: string } = {}) {
  const w = world(o.policy);
  const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
  const users = new ApiUsers(join(w.dir, 'api-users.json'));
  const seed = users.add('anna', ['platform-lead']).secret;
  const service = tokens.add('anna', ['platform-lead']);
  api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.settings.catalogue, settings: w.settings, workspace: 'acme', tokens, users, ...(o.twoPerson !== undefined ? { twoPerson: o.twoPerson } : {}), pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(x.body ? { body: JSON.stringify(x.body) } : {}),
    });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  const signIn = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(seed, stepAt(Date.now())) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const grant = () => (w.settings.catalogue.find('Agent', 'developer', 'acme')!.resource as { spec: { tools?: { server: string; allow: string[] }[] } }).spec.tools ?? [];
  const tools = (x: { token?: string; cookie?: string }, body: Record<string, unknown>) => call('POST', '/api/agents/developer/tools', { ...x, body });
  return { ...w, call, signIn, service, grant, tools };
}

describe('tool switches: direct for a person who may approve them', () => {
  it('the rule off, a person with a code: saved and approved in one step, audited both ways, no proposal; Undo restores', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    const view = await w.call('GET', '/api/agents/developer/tools', { cookie: c });
    expect(view.json!.toolGrants).toMatchObject({ mode: 'direct', you: true });
    const r = await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'read' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'running', direct: true, server: 'gitea-dop', level: 'read', was: 'off' });
    expect(w.grant()).toEqual([{ server: 'gitea-dop', allow: ['pulls', 'ci'] }]);
    expect(w.settings.proposals()).toEqual([]);
    const saved = w.store.auditOf(['config.saved']).at(-1)!;
    expect(saved).toMatchObject({ actor: 'anna', data: { kind: 'Agent', name: 'developer', direct: true, tier: 'W1' } });
    expect(w.store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { kind: 'Agent', name: 'developer', direct: true, comment: 'applied by the approver directly', twoPerson: false, self: true } });
    // the version history says who approved it
    const hist = w.config.history('Agent', 'acme', 'developer');
    expect(hist.at(-1)).toMatchObject({ status: 'running', by: 'anna', decidedBy: 'anna' });

    // Off: at once (less access), its answer names the version before for Undo
    const off = await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'off' });
    expect(off.json).toMatchObject({ status: 'running', level: 'off', was: 'read' });
    expect(w.grant()).toEqual([]);
    // Undo: the grant as it was in that version, direct again
    const undo = await w.tools({ cookie: c }, { server: 'gitea-dop', restore: off.json!.before });
    expect(undo.json).toMatchObject({ status: 'running', direct: true, level: 'read', was: 'off' });
    expect(w.grant()).toEqual([{ server: 'gitea-dop', allow: ['pulls', 'ci'] }]);
    expect((await w.tools({ cookie: c }, { server: 'gitea-dop', restore: 999 })).status).toBe(404);
  });

  it('one gitea server per agent: Read + write on gitea takes gitea-dop\'s place; Undo brings gitea-dop back', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'read' });
    const r = await w.tools({ cookie: c }, { server: 'gitea', level: 'write' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ status: 'running', direct: true, level: 'write', replaced: 'gitea-dop' });
    expect(w.grant()).toEqual([{ server: 'gitea', allow: ['pulls', 'comment'] }]);
    const undo = await w.tools({ cookie: c }, { server: 'gitea', restore: r.json!.before });
    expect(undo.json).toMatchObject({ status: 'running', level: 'off', was: 'write' });
    expect(w.grant()).toEqual([{ server: 'gitea-dop', allow: ['pulls', 'ci'] }]);
  });

  it('a token (even with the role), the rule on, the Policy\'s toolGrants: propose: a proposal as before', async () => {
    let w = await served({ twoPerson: false });
    const byToken = await w.tools({ token: w.service }, { server: 'gitea-dop', level: 'read' });
    expect(byToken.status).toBe(202);
    expect(byToken.json).toMatchObject({ status: 'proposed' });
    expect(w.grant()).toEqual([]);
    expect((await w.call('GET', '/api/agents/developer/tools', { token: w.service })).json!.toolGrants).toMatchObject({ mode: 'direct', you: false });
    await api!.close();

    w = await served();
    let c = await w.signIn();
    expect((await w.call('GET', '/api/agents/developer/tools', { cookie: c })).json!.toolGrants).toMatchObject({ mode: 'propose', you: false, why: expect.stringContaining('two-person rule is on') });
    let r = await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'read' });
    expect(r.status).toBe(202);
    expect(w.grant()).toEqual([]);
    await api!.close();

    w = await served({ twoPerson: false, policy: '  approvals: { toolGrants: propose }\n' });
    c = await w.signIn();
    expect((await w.call('GET', '/api/agents/developer/tools', { cookie: c })).json!.toolGrants).toMatchObject({ mode: 'propose', you: false, why: expect.stringContaining('toolGrants: propose') });
    r = await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'read' });
    expect(r.status).toBe(202);
    expect(w.store.auditOf(['config.saved']).filter((a) => (a.data as { direct?: boolean }).direct)).toEqual([]);
    // the knob is a Policy field: the schema takes direct and propose only
    expect(w.settings.check({ doc: { ...(w.settings.resource('Policy', 'default').doc as Record<string, unknown>), spec: { environments: {}, approvals: { toolGrants: 'sometimes' } } } }).ok).toBe(false);
  });

  it('Settings.saveDirect asks the approval rules: a person who may not approve it keeps the proposal', () => {
    const w = world();
    const doc = structuredClone(w.settings.resource('Agent', 'developer', 'acme').doc) as { spec: Record<string, unknown> };
    doc.spec.tools = [{ server: 'gitea', allow: ['pulls', 'comment'] }];
    // the rule on (anyone false), the author: never their own
    const r = w.settings.saveDirect({ doc: doc as never }, { by: 'anna', roles: ['anna', 'platform-lead'] }, 'mine');
    expect(r.status).toBe('proposed');
    expect(w.store.auditOf(['config.proposed']).at(-1)).toMatchObject({ actor: 'anna' });
    // a seat never
    expect(() => w.settings.saveDirect({ doc: { ...doc, spec: { ...doc.spec, tools: [{ server: 'gitea-dop', allow: ['pulls'] }] } } as never }, { by: 'mcp:bot', roles: ['mcp:bot'], anyone: true })).toThrow();
  });

  it('Approve here: a waiting proposal that still fits is approved; an old one (the agent changed since) is withdrawn and applied', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    // a proposal from before (a token's switch, like the live #134)
    const p = await w.tools({ token: w.service }, { server: 'gitea-dop', level: 'read' });
    const id = p.json!.id as number;
    let rows = (await w.call('GET', '/api/agents/developer/tools', { cookie: c })).json!.rows as { server: string; level: string; pending?: { id: number; level: string; mayApprove: boolean; stale: boolean } }[];
    expect(rows.find((x) => x.server === 'gitea-dop')!.pending).toMatchObject({ id, level: 'read', mayApprove: true, stale: false });
    // a switch of another level waits for it first
    expect((await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'read' })).status).toBe(409);
    const ok = await w.tools({ cookie: c }, { server: 'gitea-dop', replaces: id });
    expect(ok.json).toMatchObject({ status: 'running', level: 'read' });
    expect(w.grant()).toEqual([{ server: 'gitea-dop', allow: ['pulls', 'ci'] }]);
    expect(w.settings.proposals()).toEqual([]);

    // stale: proposed, then Off applied directly under it (what the owner did by mistake)
    const q = await w.tools({ token: w.service }, { server: 'gitea', level: 'write' });
    expect(q.status, JSON.stringify(q.json)).toBe(202);
    const id2 = q.json!.id as number;
    expect((await w.tools({ cookie: c }, { server: 'gitea-dop', level: 'off' })).json).toMatchObject({ status: 'running' });
    rows = (await w.call('GET', '/api/agents/developer/tools', { cookie: c })).json!.rows as typeof rows;
    expect(rows.find((x) => x.server === 'gitea')!.pending).toMatchObject({ id: id2, level: 'write', stale: true });
    // the token is no person: it may not take this path
    expect((await w.tools({ token: w.service }, { server: 'gitea', replaces: id2 })).status).toBe(403);
    const re = await w.tools({ cookie: c }, { server: 'gitea', replaces: id2 });
    expect(re.json).toMatchObject({ status: 'running', direct: true, level: 'write' });
    expect(w.grant()).toEqual([{ server: 'gitea', allow: ['pulls', 'comment'] }]);
    expect(w.store.auditOf(['config.rejected']).at(-1)).toMatchObject({ actor: 'anna', data: { id: id2 } });
    expect(w.settings.proposals()).toEqual([]);
  });

  it('Connections → Gitea → Tools: write counts, where the write tools are, a waiting proposal per agent', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    await w.tools({ token: w.service }, { server: 'gitea', level: 'write' });
    const v = (await w.call('GET', '/api/connect/systems', { cookie: c })).json as { systems: { id: string; toolGrants?: { you: boolean }; tools: { server: string; reads?: number; writes?: number; writeIn?: string[]; agents: { name: string; level: string; pending?: { level: string; mayApprove: boolean } }[] }[] }[] };
    const g = v.systems.find((s) => s.id === 'gitea')!;
    expect(g.toolGrants).toMatchObject({ you: true });
    const dop = g.tools.find((t) => t.server === 'gitea-dop')!;
    expect(dop).toMatchObject({ reads: 2, writes: 0, writeIn: ['gitea'] });
    const gt = g.tools.find((t) => t.server === 'gitea')!;
    expect(gt).toMatchObject({ reads: 1, writes: 1 });
    expect(gt.writeIn).toBeUndefined();
    expect(gt.agents.find((a) => a.name === 'developer')).toMatchObject({ level: 'off', pending: { level: 'write', mayApprove: true } });
  });

  it('Connect a system: only the agents\' grants need approval → in force at once for this person; a token still proposes', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    const body = { system: 'gitea', credential: 'gitea-dop', tools: { level: 'read', agents: ['developer'] } };
    const dry = await w.call('POST', '/api/connect', { cookie: c, body: { ...body, dry: true } });
    expect(dry.status).toBe(200);
    expect((dry.json!.parts as { kind: string; tier: string; unchanged: boolean }[]).some((p) => p.kind === 'Agent' && p.tier === 'W1' && !p.unchanged)).toBe(true);
    expect(dry.json).toMatchObject({ approval: false, direct: true });
    const dryToken = await w.call('POST', '/api/connect', { token: w.service, body: { ...body, dry: true } });
    expect(dryToken.json).toMatchObject({ approval: true });
    expect(dryToken.json!.direct).toBeUndefined();
    const r = await w.call('POST', '/api/connect', { cookie: c, body });
    expect(r.json).toMatchObject({ status: 'running' });
    expect(w.grant().length).toBe(1);
    expect(w.settings.proposals()).toEqual([]);
  });
});

describe('a server without write tools says where they are', () => {
  it('writeIn: the other servers of the same system that have write tools', () => {
    const rows = agentToolRows({
      agent: { role: 'task', model: 'm', instructions: 'x' },
      servers: new Map([
        ['gitea-dop', { type: 'gitea', credential: 'g', tools: [{ name: 'pulls', tier: 'R' }] }],
        ['gitea', { type: 'gitea', credential: 'g', tools: [{ name: 'pulls', tier: 'R' }, { name: 'comment', tier: 'W0' }] }],
        ['cluster', { type: 'kubernetes', tools: [{ name: 'list', tier: 'R' }] }],
      ]),
      creds: new Map([['g', { type: 'gitea-token' }]]) as never,
      credState: () => ({ state: 'ok' }),
    });
    expect(rows.find((r) => r.server === 'gitea-dop')!.writeIn).toEqual(['gitea']);
    expect(rows.find((r) => r.server === 'gitea')!.writeIn).toBeUndefined();
    expect(rows.find((r) => r.server === 'cluster')!.writeIn).toBeUndefined();
  });
});
