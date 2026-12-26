import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, Settings, checkSolo, soloState, stepAt, totp, type Runner, type Script, type SoloApproval } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A ticket in prod: its apply step is W1 with four eyes, so the one who asked cannot approve it the usual way. */
const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'prod', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'prod' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-solo-'));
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

const ON = soloState('anna', ['anna']);
const solo = (o: Partial<SoloApproval> = {}): SoloApproval => ({ state: ON, via: 'code', confirm: 'alert-prom-staging', ...o });
const LEAD = ['anna', 'platform-lead'];

describe('solo owner mode: when it is on', () => {
  it('on only for the name in DOP_SOLO_OWNER while that name is the one person who signs in with a code', () => {
    expect(soloState(undefined, ['anna'])).toMatchObject({ on: false, owner: null });
    expect(soloState('anna', ['anna'])).toMatchObject({ on: true, owner: 'anna' });
    expect(soloState('anna', [])).toMatchObject({ on: false, why: expect.stringContaining('api user add anna') });
    expect(soloState('anna', ['anna', 'boris'])).toMatchObject({ on: false, why: '2 people sign in (anna, boris): a second person approves' });
    expect(soloState('anna', ['boris'])).toMatchObject({ on: false, why: expect.stringContaining('boris, not anna') });
    expect(soloState('anna', ['anna'], { noAuth: true }).on).toBe(false);
    expect(soloState('bad name', ['bad name']).on).toBe(false);
  });
});

describe('solo owner mode: the dashboard approves with one button (owner 2026-12-25)', () => {
  const dash = (o: Partial<SoloApproval> = {}): SoloApproval => ({ state: ON, via: 'code', dashboard: true, ...o });
  it('signed in with the code in the dashboard: no typed name; a name sent anyway must be right', () => {
    expect(() => checkSolo(dash(), 'anna', true, 'alert-prom-staging')).not.toThrow();
    expect(() => checkSolo(dash({ confirm: 'alert-prom-staging' }), 'anna', true, 'alert-prom-staging')).not.toThrow();
    expect(() => checkSolo(dash({ confirm: 'nope' }), 'anna', true, 'alert-prom-staging')).toThrow('to confirm');
  });
  it('everything else stays: a token, someone else, not their own, the mode off', () => {
    expect(() => checkSolo(dash({ via: 'token' }), 'anna', true, 'x')).toThrow('not a token');
    expect(() => checkSolo(dash({ via: 'none' }), 'anna', true, 'x')).toThrow('not a token');
    expect(() => checkSolo(dash(), 'boris', true, 'x')).toThrow('only the solo owner anna');
    expect(() => checkSolo(dash(), 'mcp:anna', true, 'x')).toThrow('only the solo owner anna');
    expect(() => checkSolo(dash(), 'anna', false, 'x')).toThrow('not your own');
    expect(() => checkSolo(dash({ state: soloState('anna', ['anna', 'boris']) }), 'anna', true, 'x')).toThrow('solo owner mode is off');
    expect(() => checkSolo(dash({ state: soloState(undefined, ['anna']) }), 'anna', true, 'x')).toThrow('DOP_SOLO_OWNER is not set');
  });
  it('a terminal (no dashboard flag) still types the name', () => {
    expect(() => checkSolo(solo({ confirm: undefined }), 'anna', true, 'alert-prom-staging')).toThrow('type "alert-prom-staging"');
  });
  it('the role check stays in every path: a settings proposal of the owner without an approver role', () => {
    const { settings } = world();
    const { id } = settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    expect(() => settings.approve(id, 'anna', ['anna'], undefined, dash())).toThrow('may not approve');
    expect(settings.approve(id, 'anna', LEAD, undefined, dash())).toMatchObject({ status: 'running' });
  });
});

describe('solo owner mode: every approval path in core', () => {
  it('turning on an operator connection: the owner approves their own proposal only with the typed name', () => {
    const { settings, store, config } = world();
    const { id } = settings.set('Source', 'alert-prom-staging', true, 'anna', 'try it') as { id: number };
    expect(() => settings.approve(id, 'anna', LEAD)).toThrow('a second person');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo({ confirm: undefined }))).toThrow('type "alert-prom-staging"');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo({ confirm: 'something-else' }))).toThrow('to confirm');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo({ via: 'token' }))).toThrow('not a token');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo({ via: 'none' }))).toThrow('not a token');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo({ state: soloState('anna', ['anna', 'boris']) }))).toThrow('solo owner mode is off: 2 people');
    expect(() => settings.approve(id, 'anna', ['anna'], undefined, solo())).toThrow('may not approve');   // the role check stays
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')!.enabled).toBe(false);
    expect(settings.approve(id, 'anna', LEAD, undefined, solo())).toMatchObject({ status: 'running' });
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')!.enabled).toBe(true);
    expect(store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { id, proposedBy: 'anna', solo: true, self: true } });
    expect(config.history('Source', 'acme', 'alert-prom-staging').at(-1)).toMatchObject({ decidedBy: 'anna', solo: true });
    expect(settings.history('Source', 'alert-prom-staging', 'acme').at(-1)).toMatchObject({ solo: true });
  });

  it('another name is refused, and someone else\'s proposal is approved the usual way', () => {
    const { settings } = world();
    const { id } = settings.set('Source', 'alert-prom-staging', true, 'boris') as { id: number };
    expect(() => settings.approve(id, 'boris', ['boris', 'platform-lead'], undefined, solo())).toThrow('only the solo owner anna');
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo())).toThrow('not your own');
    expect(settings.approve(id, 'anna', LEAD)).toMatchObject({ status: 'running' });
  });

  it('a W1 config change (an agent that gets apply)', () => {
    const { settings, store } = world();
    const d = structuredClone(settings.resource('Agent', 'terraform-specialist').doc) as { spec: { tools: { allow: string[] }[] } };
    d.spec.tools[0]!.allow.push('apply');
    const { id } = settings.save({ doc: d as never }, 'anna', 'let it apply') as { id: number };
    expect(() => settings.approve(id, 'anna', LEAD, undefined, solo())).toThrow('type "terraform-specialist"');
    settings.approve(id, 'anna', LEAD, 'alone here', solo({ confirm: 'terraform-specialist' }));
    expect(JSON.stringify(settings.catalogue.find('Agent', 'terraform-specialist')!.resource)).toContain('"apply"');
    expect(store.auditOf(['config.approved']).at(-1)!.data).toMatchObject({ solo: true, self: true, comment: 'alone here' });
  });

  it('a four-eyes step of a task the owner asked for', async () => {
    const { op, store } = world();
    op.intake({ key: 'PLAT-1', title: 'resize prod', requester: 'anna' });
    const out = await op.run('PLAT-1') as { state: string; step: string; fourEyes: boolean };
    expect(out).toMatchObject({ state: 'AwaitingApproval', fourEyes: true });
    const s = (o: Partial<SoloApproval> = {}) => solo({ confirm: out.step, ...o });
    expect(op.approvalRule('PLAT-1', out.step)).toMatchObject({ fourEyes: true });
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, LEAD)).toThrow('four eyes');
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, LEAD, s({ confirm: '' }))).toThrow('to confirm');
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, LEAD, s({ via: 'token' }))).toThrow('not a token');
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, LEAD, s({ state: soloState('anna', ['anna', 'boris']) }))).toThrow('off');
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, ['anna'], s())).toThrow('not an approver');
    expect(() => op.approve('PLAT-1', out.step, 'anna', 'rejected', 'no', LEAD, s())).toThrow('only approves');
    op.approve('PLAT-1', out.step, 'anna', 'approved', undefined, LEAD, s());
    expect(store.getApproval('PLAT-1', out.step, 1)).toMatchObject({ by: 'anna', decision: 'approved' });
    expect(store.auditOf(['approval.approved'], { task: 'PLAT-1' }).at(-1)).toMatchObject({ actor: 'anna', data: { step: out.step, solo: true, self: true } });
  });

  it('a step of somebody else\'s task: the solo button is not the way', async () => {
    const { op } = world();
    op.intake({ key: 'PLAT-2', title: 'resize prod', requester: 'dana' });
    const out = await op.run('PLAT-2') as { step: string };
    expect(() => op.approve('PLAT-2', out.step, 'anna', 'approved', undefined, LEAD, solo({ confirm: out.step }))).toThrow('not your own');
  });
});

// ---------------------------------------------------------------- the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { owner?: string; people?: string[] } = {}) {
  const w = world();
  const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
  const users = new ApiUsers(join(w.dir, 'api-users.json'));
  const seeds = new Map((o.people ?? ['anna']).map((n) => [n, users.add(n, ['platform-lead']).secret]));
  // a service token with the same name and role as the owner: a token never self-approves
  const service = tokens.add('anna', ['platform-lead']);
  api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.settings.catalogue, settings: w.settings, workspace: 'acme', tokens, users, ...(o.owner ? { soloOwner: o.owner } : {}), pollMs: 20 });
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
  const signIn = async (name: string) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: totp(seeds.get(name)!, stepAt(Date.now())) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const signInToken = async (token: string) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { ...w, call, signIn, signInToken, service, tokens };
}

describe('solo owner mode: the API', () => {
  it('/api/me tells the page whether the mode is on and whether this person may use it', async () => {
    let w = await served({ owner: 'anna' });
    const c = await w.signIn('anna');
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.solo).toEqual({ on: true, owner: 'anna', you: true });
    expect((await w.call('GET', '/api/me', { token: w.service })).json!.solo).toEqual({ on: true, owner: 'anna', you: false });
    await api!.close();
    w = await served({});
    expect((await w.call('GET', '/api/me', { cookie: await w.signIn('anna') })).json!.solo).toEqual({ on: false, owner: null, you: false });
  });

  it('a settings proposal: { solo: true } from the owner signed in with a code, nothing typed; a token and its browser are refused', async () => {
    const w = await served({ owner: 'anna' });
    const c = await w.signIn('anna');
    const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    const plain = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: {} });
    expect(plain.status).toBe(403);
    expect(String(plain.json!.error)).toContain('a second person');
    const byToken = await w.call('POST', `/api/settings/proposals/${id}/approve`, { token: w.service, body: { solo: true, confirm: 'alert-prom-staging' } });
    expect(byToken.status).toBe(403);
    expect(String(byToken.json!.error)).toContain('not a token');
    // a dashboard session opened with the same name's token is still a token
    const tc = await w.signInToken(w.service);
    const byTokenBrowser = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: tc, body: { solo: true } });
    expect(byTokenBrowser.status).toBe(403);
    expect(String(byTokenBrowser.json!.error)).toContain('not a token');
    expect((await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: 'yes' } })).status).toBe(400);
    expect((await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: true, confirm: 'wrong' } })).status).toBe(403);
    const ok = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: true } });
    expect(ok.status).toBe(200);
    expect(w.store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { id, proposedBy: 'anna', solo: true, self: true } });
  });

  it('another token with the owner\'s name among its roles never self-approves (seats: checkSolo above)', async () => {
    const w = await served({ owner: 'anna' });
    const seat = w.tokens.add('helper', ['anna', 'platform-lead']);
    const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    const r = await w.call('POST', `/api/settings/proposals/${id}/approve`, { token: seat, body: { solo: true } });
    expect(r.status).toBe(403);
    expect(w.settings.list().find((o) => o.name === 'alert-prom-staging')!.enabled).toBe(false);
  });

  it('a second person who signs in turns it off; so does no DOP_SOLO_OWNER', async () => {
    let w = await served({ owner: 'anna', people: ['anna', 'boris'] });
    let c = await w.signIn('anna');
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.solo).toMatchObject({ on: false, you: false });
    let { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    let r = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: true, confirm: 'alert-prom-staging' } });
    expect(r.status).toBe(403);
    expect(String(r.json!.error)).toContain('2 people sign in');
    await api!.close();
    w = await served({});
    c = await w.signIn('anna');
    ({ id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number });
    r = await w.call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: true, confirm: 'alert-prom-staging' } });
    expect(r.status).toBe(403);
    expect(String(r.json!.error)).toContain('DOP_SOLO_OWNER is not set');
  });

  it('a task step: the inbox says four eyes; the owner approves with the step name and the task goes on', async () => {
    const w = await served({ owner: 'anna' });
    const c = await w.signIn('anna');
    w.op.intake({ key: 'PLAT-3', title: 'resize prod', requester: 'anna' });
    const out = await w.op.run('PLAT-3') as { step: string };
    const ib = await w.call('GET', '/api/inbox', { cookie: c });
    expect((ib.json!.approvals as unknown[])[0]).toMatchObject({ task: 'PLAT-3', step: out.step, requester: 'anna', fourEyes: true });
    expect((await w.call('POST', '/api/tasks/PLAT-3/approve', { cookie: c, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/tasks/PLAT-3/approve', { token: w.service, body: { solo: true, confirm: out.step } })).status).toBe(403);
    expect((await w.call('POST', '/api/tasks/PLAT-3/approve', { cookie: c, body: { solo: true, confirm: 'nope' } })).status).toBe(403);
    // the dashboard's one button: the step and solo, nothing typed
    const ok = await w.call('POST', '/api/tasks/PLAT-3/approve', { cookie: c, body: { step: out.step, solo: true } });
    expect(ok.status).toBe(202);
    await api!.idle();
    expect(w.store.auditOf(['approval.approved'], { task: 'PLAT-3' }).at(-1)).toMatchObject({ actor: 'anna', data: { solo: true, self: true, comment: 'self-approved (solo owner)' } });
  });
});
