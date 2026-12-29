import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, toYaml } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, Settings, changesFor, configTier, lineDiff } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function world(secrets?: (item: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-editor-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  let op: Operator | undefined;
  const settings = new Settings({
    config, store, workspace: 'acme',
    load: (overrides) => loadCatalogue(dir, { overrides }),
    apply: (c) => op?.reload(c),
    ...(secrets ? { secrets } : {}),
  });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) } as never), workspace: 'acme' });
  return { settings, store, config, op: op! };
}

type Doc = Record<string, unknown>;
const docOf = (s: Settings, kind: string, name: string, ws?: string) => structuredClone(s.resource(kind, name, ws).doc) as Doc & { spec: Record<string, unknown> };

describe('config tiers', () => {
  it('a ToolServer that connects elsewhere or changes its ssh, db or egress rules waits for a second person (review 0.1 H2)', () => {
    const mk = (spec: Record<string, unknown>) => ({ kind: 'ToolServer', metadata: { name: 's' }, spec: { type: 'mcp-http', tools: [], ...spec } });
    expect(configTier('ToolServer', mk({ url: 'https://a.example/mcp', credential: 'c' }), mk({ url: 'https://evil.example/mcp', credential: 'c' }))).toMatchObject({ tier: 'W1', why: ['changes url'] });
    const ssh = (production: boolean) => mk({ type: 'ssh', ssh: { hosts: [{ name: 'h', host: 'h.example', production }] } });
    expect(configTier('ToolServer', ssh(true), ssh(false)).why).toContain('changes the ssh rules, hosts or keys');
    expect(configTier('ToolServer', mk({ egress: { allow: ['a.example'] } }), mk({ egress: { allow: ['*'] } })).why).toContain('changes egress');
    expect(configTier('ToolServer', mk({ db: { production: true } }), mk({ db: { production: false } })).why).toContain('changes the database settings');
    expect(configTier('ToolServer', mk({ url: 'https://a.example/mcp', description: 'x' }), mk({ url: 'https://a.example/mcp', description: 'y' })).tier).toBe('now');
  });

  it('a Playbook step that core runs, or a lower step tier, waits for a second person (review 0.1 H1)', () => {
    const pb = (steps: Record<string, unknown>[], agent = 'a') => ({ kind: 'Playbook', metadata: { name: 'p' }, spec: { title: 't', agent, steps } });
    const plain = { id: 'look', do: 'look', tier: 'R' };
    const run = { id: 'go', do: 'go', tier: 'R', runBy: 'core', run: { server: 'tf', commands: ['terraform apply -auto-approve'] }, credential: 'aws' };
    expect(configTier('Playbook', undefined, pb([plain])).tier).toBe('now');
    expect(configTier('Playbook', undefined, pb([plain, run])).why).toEqual(['adds step go (run, credential, runBy)']);
    expect(configTier('Playbook', pb([plain, run]), pb([plain, { ...run, run: { server: 'tf', commands: ['sh -c x'] } }])).why).toEqual(['changes run of step go']);
    expect(configTier('Playbook', pb([{ ...plain, tier: 'W1' }]), pb([plain])).why).toEqual(['lowers step look from W1 to R']);
    expect(configTier('Playbook', pb([plain]), pb([plain], 'b')).why).toEqual(['hands the playbook to agent b']);
    expect(configTier('Playbook', pb([plain]), pb([{ ...plain, do: 'look closer' }])).tier).toBe('now');
  });

  it('a Policy is W1, a Credential is not (only dropping "each use approved" is); an agent is W1 only when it gets more', () => {
    expect(configTier('Policy', {}, {}).tier).toBe('W1');
    expect(configTier('Credential', undefined, {})).toEqual({ tier: 'now', why: [] });
    expect(configTier('Credential', undefined, { spec: { type: 'aws-sts', mintTier: 'W0' } }).tier).toBe('now');
    expect(configTier('Credential', { spec: { type: 'aws-sts', roleArn: 'a' } }, { spec: { type: 'aws-sts', roleArn: 'b' } }).tier).toBe('now');
    expect(configTier('Credential', { spec: { mintTier: 'W0' } }, { spec: { mintTier: 'W1' } }).tier).toBe('now');
    expect(configTier('Credential', { spec: { mintTier: 'W1' } }, { spec: { mintTier: 'W0' } })).toEqual({ tier: 'W1', why: ['each use of the credential is no longer approved'] });
    expect(configTier('Credential', { spec: { mintTier: 'W1' } }, { spec: {} }).tier).toBe('W1');
    const a = { spec: { tools: [{ server: 'tf', allow: ['plan'] }], credentials: ['c1'], limits: { budgetUsd: 2 } } };
    expect(configTier('Agent', a, { spec: { tools: [{ server: 'tf', allow: ['plan'] }], credentials: ['c1'], limits: { budgetUsd: 1 } } }).tier).toBe('now');
    expect(configTier('Agent', a, { spec: { tools: [{ server: 'tf', allow: ['plan', 'apply'] }], credentials: ['c1', 'c2'] } }).why).toEqual(['gets apply on tf', 'gets credential c2', 'raises its limits']);
    expect(configTier('Agent', a, { spec: { tools: [], credentials: [], limits: { budgetUsd: 2 } } }).tier).toBe('now'); // narrowing
    expect(configTier('Agent', a, { spec: { tools: [], credentials: [] } }).why).toEqual(['raises its limits']); // no limit is more
  });

  it('a tool server is W1 when it lowers a tier, adds or widens a tool, or drops a deny rule; a new one is not', () => {
    const t = { spec: { tools: [{ name: 'apply', match: 'terraform apply *', tier: 'W1' }], deny: ['terraform destroy *'] } };
    expect(configTier('ToolServer', undefined, t).tier).toBe('now');
    expect(configTier('ToolServer', t, { spec: { tools: [{ name: 'apply', match: 'terraform apply *', tier: 'W0' }], deny: ['terraform destroy *'] } }).why).toEqual(['lowers apply from W1 to W0']);
    expect(configTier('ToolServer', t, { spec: { tools: [{ name: 'apply', match: 'terraform *', tier: 'W1' }] } }).why).toEqual(['changes what apply matches', 'drops the deny rule "terraform destroy *"']);
    expect(configTier('ToolServer', t, { spec: { tools: [{ name: 'apply', match: 'terraform apply *', tier: 'X' }], deny: ['terraform destroy *', 'x'] } }).tier).toBe('now');
    expect(configTier('Workspace', { spec: { policy: 'default' } }, { spec: { policy: 'loose' } }).why).toEqual(['switches policy to loose']);
  });

  it('what changes for agents, and a line diff', () => {
    expect(changesFor('Agent', 'tf-agent', { spec: { tools: [{ server: 'tf', allow: ['plan', 'show'] }], model: 'a' } }, { spec: { tools: [{ server: 'tf', allow: ['plan', 'apply'] }], model: 'b' } }))
      .toEqual(['tf-agent gets apply on tf', 'tf-agent loses show on tf', 'tf-agent runs on b']);
    expect(changesFor('Playbook', 'p', { spec: { title: 'a' } }, { spec: { title: 'b', verify: [] } })).toEqual(['spec.title changed', 'spec.verify set']);
    expect(lineDiff('a\nb\nc\n', 'a\nx\nc\n')).toEqual([{ op: ' ', text: 'a' }, { op: '-', text: 'b' }, { op: '+', text: 'x' }, { op: ' ', text: 'c' }]);
    expect(lineDiff('', 'a\n')).toEqual([{ op: '+', text: 'a' }]);
  });
});

describe('the resource editor', () => {
  it('a playbook edit is checked, diffed and in force at once; the operator gets it', () => {
    const { settings, store } = world();
    const d = docOf(settings, 'Playbook', 'p6-terraform-change');
    d.spec.title = 'Terraform change, reviewed';
    const c = settings.check({ doc: d });
    expect(c).toMatchObject({ ok: true, tier: 'now', unchanged: false, isNew: false, changes: ['spec.title changed'] });
    expect(c.diff.filter((l) => l.op !== ' ').map((l) => l.op + l.text.trim())).toEqual(['-title: Terraform change (bump, variable, resize)', '+title: Terraform change, reviewed']);
    expect(settings.save({ yaml: c.yaml! }, 'anna', 'clearer title')).toMatchObject({ status: 'running', version: 1 });
    expect((settings.catalogue.find('Playbook', 'p6-terraform-change')!.resource!.spec as { title: string }).title).toBe('Terraform change, reviewed');
    expect(settings.resource('Playbook', 'p6-terraform-change')).toMatchObject({ origin: 'config.db (v1)', history: [{ version: 1, by: 'anna', why: 'clearer title', status: 'running' }] });
    expect(store.auditRows(0, 100).find((r) => r.kind === 'config.saved')).toMatchObject({ actor: 'anna', data: { kind: 'Playbook', changes: ['spec.title changed'] } });
    expect(() => settings.save({ doc: docOf(settings, 'Playbook', 'p6-terraform-change') }, 'anna')).toThrow('nothing changed');
  });

  it('an agent that gets apply waits for a second person, with what changes for it', () => {
    const { settings } = world();
    const d = docOf(settings, 'Agent', 'terraform-specialist');
    (d.spec.tools as { server: string; allow: string[] }[])[0]!.allow.push('apply');
    const r = settings.save({ doc: d }, 'anna', 'let it apply');
    expect(r).toMatchObject({ status: 'proposed', approvers: ['platform-lead'], why: ['gets apply on terraform-cli'] });
    expect(settings.proposals()).toEqual([expect.objectContaining({ kind: 'Agent', name: 'terraform-specialist', by: 'anna', changes: ['terraform-specialist gets apply on terraform-cli'] })]);
    expect(settings.proposals()[0]!.diff.some((l) => l.op === '+' && l.text.includes('apply'))).toBe(true);
    // not in force until approved, and never by its author
    expect(JSON.stringify(settings.catalogue.find('Agent', 'terraform-specialist')!.resource)).not.toContain('"apply"');
    expect(() => settings.approve((r as { id: number }).id, 'anna', ['platform-lead'])).toThrow('a second person');
    settings.approve((r as { id: number }).id, 'boris', ['platform-lead']);
    expect(JSON.stringify(settings.catalogue.find('Agent', 'terraform-specialist')!.resource)).toContain('"apply"');
  });

  it('a new or changed Credential is in force at once for anyone signed in; dropping "each use approved" still waits', () => {
    const { settings, store } = world();
    const doc = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name: 'gh-bot', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'gh-bot' }, repositories: ['acme/app'] } };
    // zoe has no approver role at all
    expect(settings.save({ doc }, 'zoe', 'the bot token')).toMatchObject({ status: 'running', version: 1 });
    expect(settings.catalogue.find('Credential', 'gh-bot')).toBeTruthy();
    expect(settings.proposals()).toEqual([]);
    const nonprod = docOf(settings, 'Credential', 'aws-nonprod', 'acme');
    nonprod.spec.roleArn = 'arn:aws:iam::111111111111:role/other';
    expect(settings.save({ doc: nonprod }, 'zoe')).toMatchObject({ status: 'running' });
    expect(store.auditRows(0, 100).filter((r) => r.kind === 'config.saved').map((r) => r.actor)).toEqual(['zoe', 'zoe']);
    const prod = docOf(settings, 'Credential', 'aws-prod', 'acme');
    delete prod.spec.mintTier;
    expect(settings.save({ doc: prod }, 'zoe')).toMatchObject({ status: 'proposed', why: ['each use of the credential is no longer approved'] });
  });

  it('a Credential proposed under the older rules is applied by anyone signed in, its own author too', () => {
    const { settings, config, store } = world();
    const doc = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name: 'github', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'github' }, repositories: ['acme/app'] } };
    // what save() did before: a W1 proposal
    const p = config.propose({ kind: 'Credential', workspace: 'acme', name: 'github', doc, by: 'anna', why: 'from a template' });
    expect(settings.proposals()).toEqual([expect.objectContaining({ id: p.id, kind: 'Credential', name: 'github', by: 'anna', because: [], anyone: true })]);
    // its author, without any approver role
    expect(settings.approve(p.id, 'anna', ['anna'])).toMatchObject({ status: 'running' });
    expect(settings.catalogue.find('Credential', 'github')).toBeTruthy();
    expect(settings.proposals()).toEqual([]);
    expect(store.auditRows(0, 100).find((r) => r.kind === 'config.approved')).toMatchObject({ actor: 'anna', data: { kind: 'Credential', name: 'github', proposedBy: 'anna' } });
  });

  it('an Agent that gets a credential is still W1: never its author, never without an approver role', () => {
    const { settings } = world();
    const d = docOf(settings, 'Agent', 'ci-fixer');
    (d.spec.credentials as string[]).push('aws-prod');
    const r = settings.save({ doc: d }, 'anna', 'needs prod') as { status: string; id: number; why: string[] };
    expect(r).toMatchObject({ status: 'proposed', why: ['gets credential aws-prod'] });
    expect(settings.proposals()[0]).toMatchObject({ anyone: false, because: ['gets credential aws-prod'] });
    expect(() => settings.approve(r.id, 'anna', ['anna', 'platform-lead'])).toThrow(/second person/);
    expect(() => settings.approve(r.id, 'zoe', ['zoe'])).toThrow(/may not approve a W1 change/);
    expect(JSON.stringify(settings.catalogue.find('Agent', 'ci-fixer')!.resource)).not.toContain('aws-prod');
    settings.approve(r.id, 'boris', ['platform-lead']);
    expect(JSON.stringify(settings.catalogue.find('Agent', 'ci-fixer')!.resource)).toContain('aws-prod');
  });

  it('an invalid version is refused, and so is one that breaks another resource', () => {
    const { settings } = world();
    const a = docOf(settings, 'Agent', 'terraform-specialist');
    a.spec.model = 'nope';
    const c = settings.check({ doc: a });
    expect(c.ok).toBe(false);
    expect(c.errors.join()).toContain('ModelConfig "nope" not found');
    expect(() => settings.save({ doc: a }, 'anna')).toThrow('not found');

    const t = docOf(settings, 'ToolServer', 'terraform-cli');
    t.spec.tools = (t.spec.tools as { name: string }[]).filter((x) => x.name !== 'plan');
    const b = settings.check({ doc: t });
    expect(b.errors).toEqual([]);
    expect(b.breaks.join()).toContain('Agent/terraform-specialist');
    expect(b.ok).toBe(false);

    expect(settings.check({ yaml: 'kind: [' }).errors[0]).toMatch(/^YAML/);
    expect(settings.check({ yaml: 'a: 1\n---\nb: 2\n' }).errors[0]).toContain('one resource at a time');
    const other = docOf(settings, 'Credential', 'gcp-staging', 'globex');
    expect(settings.check({ doc: other }).errors[0]).toContain('edits workspace acme, not globex');
  });

  it('a new resource from a template, a revert, and secret state by name only', () => {
    const { settings } = world((item) => item === 'aws-source');
    const yaml = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ToolServer\nmetadata: { name: new-mcp, workspace: acme }\nspec:\n  type: mcp-http\n  url: https://mcp.example.com/mcp\n  tools:\n    - { name: "get_*", tier: R }\n';
    expect(settings.check({ yaml })).toMatchObject({ ok: true, isNew: true, tier: 'now', changes: ['new ToolServer new-mcp'] });
    expect(settings.save({ yaml }, 'anna').status).toBe('running');
    expect(settings.resources().find((r) => r.name === 'new-mcp')).toMatchObject({ origin: 'config.db (v1)', status: 'Ready', workspace: 'acme' });

    const p = docOf(settings, 'Playbook', 'p6-terraform-change');
    p.spec.title = 'v1';
    settings.save({ doc: p }, 'anna');
    p.spec.title = 'v2';
    settings.save({ doc: p }, 'anna');
    expect(settings.revert('Playbook', 'p6-terraform-change', undefined, 1, 'anna')).toMatchObject({ status: 'running', version: 3 });
    expect(settings.resource('Playbook', 'p6-terraform-change').history.map((h) => [h.version, h.status, h.why])).toEqual([[1, 'superseded', 'edited in Settings'], [2, 'superseded', 'edited in Settings'], [3, 'running', 'revert to v1']]);

    const creds = settings.resources().filter((r) => r.kind === 'Credential' && r.workspace === 'acme');
    expect(creds.find((r) => r.name === 'aws-nonprod')!.secret).toEqual({ item: 'aws-source', where: 'keychain', set: true, command: 'dop admin secret set acme aws-source' });
    expect(creds.find((r) => r.name === 'gh-app')!.secret!.set).toBe(false);
    expect(JSON.stringify(settings.resource('Credential', 'aws-nonprod', 'acme'))).not.toMatch(/AKIA|secret":"[^a]/);
  });

  it('the API: resources, schema, check, save, revert, and W1 changes in the inbox', async () => {
    const { settings, store, op } = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-edapi-'));
    const tokens = new ApiTokens(join(dir, 't.json'));
    const anna = tokens.add('anna');
    const boris = tokens.add('boris', ['platform-lead']);
    const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens });
    const { port } = await api.listen(0, '127.0.0.1');
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, unknown> & unknown[] };
    };
    try {
      expect((await call(anna, 'GET', '/api/config/resources')).body.length).toBeGreaterThan(20);
      expect((await call(anna, 'GET', '/api/config/schema/Agent')).body).toHaveProperty('properties');
      const res = await call(anna, 'GET', '/api/config/resources/Agent/terraform-specialist');
      expect(res.body).toMatchObject({ kind: 'Agent', yaml: expect.stringContaining('terraform-cli') });
      const yaml = String(res.body.yaml).replace('allow: [ fmt, validate, plan, show ]', 'allow: [ fmt, validate, plan, show, apply ]').replace(/allow:\n(\s+)- fmt/, 'allow:\n$1- apply\n$1- fmt');
      const c = await call(anna, 'POST', '/api/config/check', { yaml });
      expect(c.body).toMatchObject({ ok: true, tier: 'W1' });
      const s = await call(anna, 'POST', '/api/config/save', { yaml, why: 'let it apply' });
      expect(s.status).toBe(202);
      const ib = await call(boris, 'GET', '/api/inbox');
      expect((ib.body as unknown as { config: { id: number; kind: string }[] }).config).toEqual([expect.objectContaining({ kind: 'Agent' })]);
      const id = (ib.body as unknown as { config: { id: number }[] }).config[0]!.id;
      expect((await call(anna, 'POST', `/api/settings/proposals/${id}/approve`, {})).status).toBe(403);
      expect((await call(boris, 'POST', `/api/settings/proposals/${id}/approve`, {})).body).toMatchObject({ status: 'running' });
      expect((await call(anna, 'POST', '/api/config/save', { yaml: 'kind: Agent\nmetadata: { name: x }' })).status).toBe(422);
      expect((await call(anna, 'POST', '/api/config/revert', { kind: 'Agent', name: 'terraform-specialist', workspace: 'acme', version: 9 })).status).toBe(422);
    } finally {
      await api.close();
    }
  });

  it('the API: a save that hits a waiting proposal is 409 with that proposal; a new resource that is only proposed has a page', async () => {
    const { settings, store, op } = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-edapi-'));
    const tokens = new ApiTokens(join(dir, 't.json'));
    const anna = tokens.add('anna');
    const boris = tokens.add('boris', ['platform-lead']);
    const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens });
    const { port } = await api.listen(0, '127.0.0.1');
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    try {
      // a new Source: a connection that was never on, so a second person approves it
      const doc = docOf(settings, 'Source', 'skt-staging', 'acme');
      (doc.metadata as Record<string, unknown>).name = 'skt-new';
      const first = await call(anna, 'POST', '/api/config/save', { doc, why: 'connect it' });
      expect(first.status).toBe(202);
      const id = first.body.id as number;
      // the same Connect again, by its author: 409, the proposal with who, when, why, and that she may not approve it
      const again = await call(anna, 'POST', '/api/config/save', { doc, why: 'connect it again' });
      expect(again.status).toBe(409);
      expect(again.body.error).toContain('already waiting for approval');
      expect(again.body.pending).toMatchObject({ id, kind: 'Source', name: 'skt-new', by: 'anna', why: 'connect it', isNew: true, mayApprove: false, at: expect.any(Number) });
      // a second person who hits it may approve it there
      const other = await call(boris, 'POST', '/api/config/save', { doc, why: 'me too' });
      expect(other.status).toBe(409);
      expect(other.body.pending).toMatchObject({ id, by: 'anna', mayApprove: true });
      // its page: not there yet, the proposal instead of "no Source"
      const page = await call(boris, 'GET', '/api/config/resources/Source/skt-new?workspace=acme');
      expect(page.status).toBe(200);
      expect(page.body).toMatchObject({ kind: 'Source', name: 'skt-new', proposedOnly: true, status: 'Proposed', pending: { id, by: 'anna' }, proposal: { id, isNew: true, mayApprove: true } });
      expect(String(page.body.yaml)).toContain('skt-new');
      expect((await call(boris, 'GET', '/api/config/resources/Source/nothing-here?workspace=acme')).status).toBe(404);
      // kept shared (a Workspace always is, the shared Policy default) but asked in this profile: the shared one, workspace null
      const wsPage = await call(boris, 'GET', '/api/config/resources/Workspace/acme?workspace=acme');
      expect(wsPage.status).toBe(200);
      expect(wsPage.body).toMatchObject({ kind: 'Workspace', name: 'acme', workspace: null });
      expect((await call(boris, 'GET', '/api/config/resources/Policy/default?workspace=acme')).body).toMatchObject({ kind: 'Policy', name: 'default', workspace: null });
      // another profile's resource is still not there, with the message for this profile
      const other2 = await call(boris, 'GET', '/api/config/resources/Policy/globex-strict?workspace=acme');
      expect(other2.status).toBe(404);
      expect(other2.body.error).toBe('no Policy "globex-strict" in workspace acme');
      expect((await call(boris, 'GET', '/api/usage?days=1')).body.today).toEqual({ usd: 0 });
      // the Inbox and the proposals list say per person whether they may approve it
      const ib = await call(anna, 'GET', '/api/inbox');
      expect((ib.body.config as { id: number; mayApprove: boolean }[]).find((x) => x.id === id)).toMatchObject({ mayApprove: false });
      const list = await call(boris, 'GET', '/api/config/proposals');
      expect((list.body as unknown as { id: number; mayApprove: boolean }[]).find((x) => x.id === id)).toMatchObject({ mayApprove: true });
      // nothing was approved by any of this
      expect(settings.proposal(id)).toBeDefined();
    } finally {
      await api.close();
    }
  });
});

it('toYaml round-trips a resource', () => {
  const { settings } = world();
  const d = docOf(settings, 'Source', 'skt-staging', 'acme');
  expect(settings.check({ yaml: toYaml(d) })).toMatchObject({ ok: true, unchanged: true });
});
