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
  it('Policy and Credential are W1; an agent is W1 only when it gets more', () => {
    expect(configTier('Policy', {}, {}).tier).toBe('W1');
    expect(configTier('Credential', undefined, {}).why).toEqual(['a new Credential']);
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
    const yaml = 'apiVersion: devops-operator/v1alpha1\nkind: ToolServer\nmetadata: { name: new-mcp, workspace: acme }\nspec:\n  type: mcp-http\n  url: https://mcp.example.com/mcp\n  tools:\n    - { name: "get_*", tier: R }\n';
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
    expect(creds.find((r) => r.name === 'aws-nonprod')!.secret).toEqual({ item: 'aws-source', set: true, command: 'devops-operator secret set acme aws-source' });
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
});

it('toYaml round-trips a resource', () => {
  const { settings } = world();
  const d = docOf(settings, 'Source', 'skt-staging', 'acme');
  expect(settings.check({ yaml: toYaml(d) })).toMatchObject({ ok: true, unchanged: true });
});
