/**
 * The two-person rule (SPEC §5.17, two-person.ts). On (the default): a W1 change waits for a second person who may
 * approve W1. Off (the Policy's approvals.twoPerson: false, or DOP_TWO_PERSON=false): any person signed in with a code
 * approves any change, their own too, without the W1 role; tokens and seats never; the audit says twoPerson: false.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ProfileManager, ScriptedModel, Settings, configTier, parseTwoPerson, stepAt, totp, twoPersonRule, type ConnectionService, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A ticket in prod: its apply step is W1 with four eyes. */
const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'prod', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'prod' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-two-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'Plan: 0 to add, 1 to change, 0 to destroy.', stderr: '', truncated: false, timedOut: false, ms: 1 });
  let op: Operator | undefined;
  const settings = new Settings({
    config, store, workspace: 'acme',
    load: (overrides) => loadCatalogue(dir, { overrides }),
    apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() },
  });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'test' });
  return { dir, store, config, settings, op: op! };
}

describe('the rule: where it comes from', () => {
  it('the Policy wins, then DOP_TWO_PERSON, else on', () => {
    expect(twoPersonRule(undefined, undefined)).toMatchObject({ on: true, from: 'default' });
    expect(twoPersonRule(undefined, false)).toMatchObject({ on: false, from: 'environment' });
    expect(twoPersonRule(true, false)).toMatchObject({ on: true, from: 'policy' });
    expect(twoPersonRule(false, true)).toMatchObject({ on: false, from: 'policy' });
    expect(parseTwoPerson('false')).toBe(false);
    expect(parseTwoPerson(' OFF ')).toBe(false);
    expect(parseTwoPerson('1')).toBe(true);
    expect(parseTwoPerson('')).toBeUndefined();
    expect(() => parseTwoPerson('maybe')).toThrow('true or false');
  });

  it('turning it off in the Policy is W1; turning it on again, and only that, takes effect at once', () => {
    const pol = (tp?: boolean, more: Record<string, unknown> = {}) => ({ kind: 'Policy', spec: { environments: {}, approvers: { W1: ['lead'] }, ...(tp === undefined ? {} : { approvals: { twoPerson: tp } }), ...more } });
    expect(configTier('Policy', pol(), pol(false))).toMatchObject({ tier: 'W1', why: ['a Policy change', expect.stringContaining('two-person rule off')] });
    expect(configTier('Policy', pol(true), pol(false)).tier).toBe('W1');
    expect(configTier('Policy', pol(false), pol(true))).toEqual({ tier: 'now', why: [] });
    expect(configTier('Policy', pol(), pol(true))).toEqual({ tier: 'now', why: [] });
    // on again together with anything else: a Policy change as always
    expect(configTier('Policy', pol(false), pol(true, { wip: 3 })).tier).toBe('W1');
    // a new Policy is W1 as before
    expect(configTier('Policy', undefined, pol(true)).tier).toBe('W1');
  });

  it('Settings: a Policy that turns it off is a proposal', () => {
    const { settings } = world();
    const doc = structuredClone(settings.resource('Policy', 'default').doc) as { spec: Record<string, unknown> };
    doc.spec.approvals = { twoPerson: false };
    const r = settings.save({ doc: doc as never }, 'anna', 'anyone approves') as { status: string; why: string[] };
    expect(r).toMatchObject({ status: 'proposed', why: expect.arrayContaining([expect.stringContaining('two-person rule off')]) });
  });
});

describe('the rule off: core', () => {
  it('a W1 config change: its author approves it without the W1 role; audited self and twoPerson false', () => {
    const { settings, store } = world();
    const d = structuredClone(settings.resource('Agent', 'terraform-specialist').doc) as { spec: { tools: { allow: string[] }[] } };
    d.spec.tools[0]!.allow.push('apply');
    const { id } = settings.save({ doc: d as never }, 'anna', 'let it apply') as { id: number };
    expect(settings.proposals()[0]).toMatchObject({ id, anyone: false });
    expect(settings.proposals({ open: true })[0]).toMatchObject({ id, anyone: true });
    // the rule on: the author is refused, also with the role
    expect(() => settings.approve(id, 'anna', ['anna', 'platform-lead'])).toThrow('a second person');
    // seats never, whatever the rule
    expect(() => settings.approve(id, 'mcp:helper', ['mcp:helper'], undefined, undefined, true)).toThrow('never by an MCP token');
    settings.approve(id, 'anna', ['anna'], undefined, undefined, true);
    expect(JSON.stringify(settings.catalogue.find('Agent', 'terraform-specialist')!.resource)).toContain('"apply"');
    expect(store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { id, proposedBy: 'anna', twoPerson: false, self: true } });
  });

  it('someone else\'s proposal: no self in the audit, still twoPerson false', () => {
    const { settings, store } = world();
    const { id } = settings.set('Source', 'alert-prom-staging', true, 'boris') as { id: number };
    settings.approve(id, 'carl', ['carl'], undefined, undefined, true);
    const a = store.auditOf(['config.approved']).at(-1)!;
    expect(a.data).toMatchObject({ twoPerson: false });
    expect((a.data as { self?: boolean }).self).toBeUndefined();
  });

  it('a four-eyes W1 step of the task its requester asked for', async () => {
    const { op, store } = world();
    op.intake({ key: 'PLAT-1', title: 'resize prod', requester: 'anna' });
    const out = await op.run('PLAT-1') as { state: string; step: string };
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, ['anna', 'platform-lead'])).toThrow('four eyes');
    expect(() => op.approve('PLAT-1', out.step, 'hyperhands:x', 'approved', undefined, ['hyperhands:x'], undefined, true)).toThrow('Hyperhands');
    op.approve('PLAT-1', out.step, 'anna', 'approved', 'mine', ['anna'], undefined, true);
    expect(store.getApproval('PLAT-1', out.step, 1)).toMatchObject({ by: 'anna', decision: 'approved' });
    expect(store.auditOf(['approval.approved'], { task: 'PLAT-1' }).at(-1)).toMatchObject({ actor: 'anna', data: { step: out.step, twoPerson: false, self: true } });
  });

  it('a W1 profile proposal: its author approves it without the role', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-two-p-'));
    cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
    const store = new SqliteStateStore(':memory:');
    const config = new ConfigStore(':memory:');
    const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides }), apply: () => undefined });
    const m = new ProfileManager({
      dataRoot: join(dir, 'data'), folderNames: () => ['acme'],
      handles: () => [{ name: 'acme', settings, store, config, connections: { list: () => [] } as unknown as ConnectionService }],
      load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides, folder: false }),
      start: async () => undefined, stop: async () => undefined,
    });
    const anna = { name: 'anna', roles: [], profile: 'acme' };
    const p = m.propose('create', { name: 'lab', title: 'Lab', from: 'acme', copy: ['Credential'] }, anna, () => true);
    await expect(m.approve(p.id, anna)).rejects.toThrow('may not approve a W1 change');
    await expect(m.approve(p.id, { name: 'mcp:bot', roles: [], profile: 'acme' }, undefined, undefined, true)).rejects.toThrow('never by an MCP token');
    await expect(m.approve(p.id, anna, undefined, undefined, true)).resolves.toMatchObject({ status: 'approved', name: 'lab' });
    expect(store.auditOf(['profile.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { self: true, twoPerson: false, tier: 'W1' } });
  });
});

// ---------------------------------------------------------------- the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { twoPerson?: boolean } = {}) {
  const w = world();
  const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
  const users = new ApiUsers(join(w.dir, 'api-users.json'));
  // a person without the W1 role
  const seed = users.add('anna', []).secret;
  // a token with the same name: a token is never a person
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
  return { ...w, call, signIn, service };
}

describe('the rule off: the API', () => {
  it('/api/me and the inbox say so; a person approves their own settings proposal; a token does not', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.approvals).toEqual({ twoPerson: false, from: 'environment', you: true, stepUp: false });
    expect((await w.call('GET', '/api/me', { token: w.service })).json!.approvals).toEqual({ twoPerson: false, from: 'environment', you: false, stepUp: false });
    const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    expect(((await w.call('GET', '/api/inbox', { token: w.service })).json!.config as { id: number; anyone: boolean }[])[0]).toMatchObject({ id, anyone: true });
    const byToken = await w.call('POST', `/api/settings/proposals/${id}/approve`, { token: w.service, body: {} });
    expect(byToken.status).toBe(403);
    expect(String(byToken.json!.error)).toContain('a second person');
    const ok = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: {} });
    expect(ok.status).toBe(200);
    expect(w.store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { twoPerson: false, self: true } });
  });

  it('a task step the person asked for, without the W1 role', async () => {
    const w = await served({ twoPerson: false });
    const c = await w.signIn();
    w.op.intake({ key: 'PLAT-3', title: 'resize prod', requester: 'anna' });
    await w.op.run('PLAT-3');
    expect((await w.call('POST', '/api/tasks/PLAT-3/approve', { token: w.service, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/tasks/PLAT-3/approve', { cookie: c, body: {} })).status).toBe(202);
    await api!.idle();
    expect(w.store.auditOf(['approval.approved'], { task: 'PLAT-3' }).at(-1)).toMatchObject({ actor: 'anna', data: { twoPerson: false, self: true } });
  });

  it('the rule on (the default, or the Policy over DOP_TWO_PERSON=false): the old behaviour', async () => {
    let w = await served();
    let c = await w.signIn();
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.approvals).toEqual({ twoPerson: true, from: 'default', you: false, stepUp: false });
    let { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    expect(((await w.call('GET', '/api/inbox', { cookie: c })).json!.config as { anyone: boolean }[])[0]!.anyone).toBe(false);
    let r = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: {} });
    expect(r.status).toBe(403);
    await api!.close();
    // the Policy keeps the rule although the environment turns it off
    w = await served({ twoPerson: false });
    const pol = structuredClone(w.settings.resource('Policy', 'default').doc) as { spec: Record<string, unknown> };
    pol.spec.approvals = { twoPerson: true };
    expect(w.settings.save({ doc: pol as never }, 'boris', 'keep two people')).toMatchObject({ status: 'running' });
    c = await w.signIn();
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.approvals).toEqual({ twoPerson: true, from: 'policy', you: false, stepUp: false });
    ({ id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number });
    r = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: {} });
    expect(r.status).toBe(403);
  });
});
