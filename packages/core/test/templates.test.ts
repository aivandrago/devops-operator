import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, KnowledgeView, Operator, ScriptedModel, Settings, Templates, configTier } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tpl-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = memState();
  const config = memConfig();
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) } as never), workspace: 'acme' });
  return { settings, store, config, op: op!, templates: new Templates({ settings: () => settings }), dir };
}

const ids = (xs: { kind: string; name: string }[]) => xs.map((x) => `${x.kind}/${x.name}`);
const inForce = (s: Settings, kind: string, name: string) => !!s.catalogue.entries.find((e) => e.kind === kind && e.name === name && e.status !== 'Invalid');

describe('starter packs', () => {
  it('GitHub pack: says what it makes, skips names that exist, saves the credential, proposes the agent that gets it, the rest waits for that', () => {
    const { settings, templates, store } = world();
    const plan = templates.plan({ pack: 'pack-github' });
    expect(plan.items.map((i) => [`${i.kind}/${i.name}`, i.action])).toEqual([
      ['Credential/github', 'create'],       // anyone signed in adds a credential
      ['ToolServer/github-cli', 'skip'],     // the examples have one
      ['Agent/ci-fixer', 'skip'],
      ['Agent/release-manager', 'propose'],  // granting the credential is W1
      ['Playbook/red-ci', 'create'],
      ['Playbook/dependency-bump', 'create'],
      ['Playbook/new-repository', 'after'],  // its agent is only proposed
    ]);
    expect(plan.items[0]!.why).toEqual([]);
    expect(plan.items[3]!.why).toEqual(['gets tool server github-cli (read, clone, inspect, branch, commit)', 'gets credential github']);
    // nothing was saved by the plan
    expect(settings.proposals()).toEqual([]);
    expect(inForce(settings, 'Credential', 'github')).toBe(false);

    const { results } = templates.apply({ pack: 'pack-github' }, 'anna', 'GitHub starter pack');
    expect(results.map((r) => r.status)).toEqual(['saved', 'skipped', 'skipped', 'proposed', 'saved', 'saved', 'waiting']);
    expect(inForce(settings, 'Credential', 'github')).toBe(true);
    expect(inForce(settings, 'Playbook', 'red-ci')).toBe(true);
    expect(inForce(settings, 'Playbook', 'dependency-bump')).toBe(true);
    // the W1 item is a proposal for a second person, never in force
    expect(inForce(settings, 'Agent', 'release-manager')).toBe(false);
    const agentProposal = settings.proposals().find((p) => p.name === 'release-manager')!;
    expect(ids(settings.proposals())).toEqual(['Agent/release-manager']);
    expect(agentProposal).toMatchObject({ kind: 'Agent', by: 'anna', anyone: false, because: ['gets tool server github-cli (read, clone, inspect, branch, commit)', 'gets credential github'] });
    expect(settings.waiting().map((w) => [w.name, w.after])).toEqual([['new-repository', [agentProposal.id]]]);

    // the same pack again: what is there or proposed or waiting is skipped
    expect(templates.plan({ pack: 'pack-github' }).items.every((i) => i.action === 'skip')).toBe(true);

    // the author cannot approve the agent she proposed through the pack; a second person does, then what waited is made
    expect(() => settings.approve(agentProposal.id, 'anna', ['anna', 'platform-lead'])).toThrow(/second person/);
    settings.approve(agentProposal.id, 'boris', ['boris', 'platform-lead']);
    expect(inForce(settings, 'Agent', 'release-manager')).toBe(true);
    expect(inForce(settings, 'Playbook', 'new-repository')).toBe(true);
    expect(settings.waiting()).toEqual([]);
    expect(store.auditRows(0, 500).filter((r) => r.kind === 'config.waited').map((r) => (r.data as { name: string }).name)).toEqual(['new-repository']);
  });

  it('AWS pack on an empty workspace: every W1 item is proposed, only what is not W1 is in force (credentials too)', () => {
    const { settings, templates } = world();
    const { results } = templates.apply({ pack: 'pack-aws-k8s-terraform', inputs: { namespace: 'shop' } }, 'anna');
    expect(results.filter((r) => r.status === 'failed')).toEqual([]);
    const saved = results.filter((r) => r.status === 'saved');
    for (const r of saved) {
      const doc = settings.resource(r.kind, r.name, 'acme').doc as Record<string, unknown>;
      expect(configTier(r.kind, undefined, doc).tier, `${r.kind}/${r.name}`).toBe('now');
    }
    // the examples have aws-cli, cluster and terraform-specialist already: of the rest the credentials and a new tool server are not W1
    expect(ids(saved)).toEqual(['Credential/aws', 'Credential/github', 'ToolServer/terraform']);
    const proposed = results.filter((r) => r.status === 'proposed');
    expect(ids(proposed)).toEqual(expect.arrayContaining(['ToolServer/cluster-changes']));
    expect(ids(proposed).filter((x) => x.startsWith('Credential/'))).toEqual([]);
    for (const r of proposed) expect(inForce(settings, r.kind, r.name), `${r.kind}/${r.name}`).toBe(false);
    // the example folder has a "cluster" server already: it is skipped, and agents use it
    expect(results.find((r) => r.name === 'cluster')!.status).toBe('skipped');
    expect(results.find((r) => r.name === 'k8s-debugger')!.status).toBe('proposed');
  });

  it('a single template brings what it needs; a bad input stops it before anything is saved', () => {
    const { settings, templates } = world();
    const r = templates.render('agent-gitops-operator');
    expect(r.needs.map((n) => [n.kind, n.name, n.have])).toEqual([['ToolServer', 'cluster', true], ['ToolServer', 'helm', false], ['Credential', 'eks', false]]);
    expect(r.yaml).toContain('instructions: |');
    expect(() => templates.apply({ template: 'tools-cluster-changes', inputs: { name: 'Not OK' } }, 'anna')).toThrow(/name: Lower case/);
    const a = templates.apply({ template: 'pb-disk-filling', inputs: { name: 'disk' } }, 'anna');
    expect(a.results.map((x) => [x.kind, x.name, x.status])).toEqual([['Agent', 'incident-commander', 'proposed'], ['Playbook', 'disk', 'waiting']]);
    expect(templates.render('pb-disk-filling').name).toBe('disk-filling');
    expect(templates.render('tools-cluster-read').name).toBe('cluster-2'); // the default name is taken
    // a rejection drops what waited for it
    settings.reject(a.results[0]!.proposal!, 'boris', 'not now');
    expect(settings.waiting()).toEqual([]);
    expect(inForce(settings, 'Playbook', 'disk')).toBe(false);
  });

  it('an optional reference left empty is left out, and what it would need with it', () => {
    const { templates } = world();
    const withCred = templates.plan({ template: 'intake-gitea', inputs: { repository: 'platform/infra' } });
    expect(withCred.items.map((i) => [`${i.kind}/${i.name}`, i.action])).toEqual([['Credential/gitea', 'create'], ['Intake/gitea-issues', 'create']]);
    expect(JSON.stringify(withCred.items[0]!.doc)).toContain('platform/infra');
    const none = templates.plan({ template: 'intake-gitea', inputs: { repository: 'platform/infra', credential: '' } });
    expect(none.items.map((i) => [`${i.kind}/${i.name}`, i.action, i.why])).toEqual([['Intake/gitea-issues', 'create', []]]);
  });

  it('the API: list, render with inputs, plan and apply', async () => {
    const { settings, store, op, dir } = world();
    const tokens = new ApiTokens(join(dir, 't.json'));
    const anna = tokens.add('anna');
    const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens });
    const { port } = await api.listen(0, '127.0.0.1');
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${anna}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    try {
      const list = (await call('GET', '/api/templates')).body as { templates: { id: string; exists: boolean; steps?: unknown[] }[]; packs: { id: string }[]; errors: string[] };
      expect(list.errors).toEqual([]);
      expect(list.templates.find((t) => t.id === 'tools-cluster-read')!.exists).toBe(true);
      expect(list.templates.find((t) => t.id === 'pb-rollback-deployment')!.steps).toEqual([{ id: 'check', tier: 'R' }, { id: 'rollback', tier: 'W1' }, { id: 'verify', tier: 'R' }]);
      expect(list.packs).toHaveLength(7);
      const one = (await call('GET', '/api/templates/tools-kubectl-read?name=kube-ro&hosts=a.example.com,b.example.com')).body;
      expect(one).toMatchObject({ kind: 'ToolServer', name: 'kube-ro', problems: {}, needs: [{ kind: 'Credential', name: 'eks', have: false }] });
      expect(String(one.yaml)).toContain('- a.example.com');
      expect((await call('GET', '/api/templates/nope')).status).toBe(404);
      const plan = (await call('POST', '/api/templates/plan', { pack: 'pack-org-starter' })).body as { items: { action: string }[] };
      expect(plan.items.map((i) => i.action)).toEqual(['create', 'create', 'create', 'create']);
      const done = await call('POST', '/api/templates/apply', { pack: 'pack-org-starter', inputs: { company: 'globex-co' } });
      expect(done.status).toBe(200);
      expect((done.body.results as { status: string }[]).map((r) => r.status)).toEqual(['saved', 'saved', 'saved', 'saved']);
      expect(inForce(settings, 'Service', 'shop')).toBe(true);
      // a credential is saved at once (200); an agent that gets a tool server is a proposal (202)
      const cred = await call('POST', '/api/templates/apply', { template: 'cred-github-token' });
      expect(cred.status).toBe(200);
      expect((cred.body.results as { kind: string; status: string }[]).map((r) => `${r.kind}:${r.status}`)).toEqual(['Credential:saved']);
      expect((await call('POST', '/api/templates/apply', { template: 'agent-k8s-debugger' })).status).toBe(202);
      expect((await call('POST', '/api/templates/apply', { pack: 'pack-org-starter', inputs: { company: 'Bad' } })).status).toBe(422);
    } finally {
      await api.close();
    }
  });
});

describe('knowledge templates', () => {
  // every part of the small company filled in (each is optional: only the company name is needed)
  const SMALL = { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', service2: 'shop', repo2: 'acme/shop', facts: true };

  it('the form as the page sends it: every field, empty ones as empty text, the starter facts ticked', () => {
    const { templates } = world();
    const form = { companyTitle: 'Globex', company: '', teamTitle: 'Platform team', team: '', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: '', facts: true };
    const plan = templates.knowledgePlan('knowledge-small-company', form);
    expect(plan.problems).toEqual({});
    expect(plan.items.map((i) => `${i.kind}/${i.name}`)).toEqual(['OrgUnit/globex', 'OrgUnit/platform-team', 'Service/billing', 'Service/shop']);
    expect(plan.facts.map((f) => f.node)).toEqual(['org:globex', 'org:globex', 'org:globex', 'org:platform-team', 'service:billing', 'service:shop']);
  });

  it('only the company name: the plan and the apply make the company node and nothing else (owner 2026-12-31)', () => {
    const { settings, templates, store } = world();
    const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => settings.catalogue, workspace: 'acme' });
    for (const id of ['knowledge-small-company', 'knowledge-product-company', 'knowledge-agency']) {
      const empty = templates.knowledgePlan(id, {});
      expect(empty.problems, id).toEqual({ companyTitle: 'Fill this in.', company: 'Fill this in.' });
      const plan = templates.knowledgePlan(id, { companyTitle: 'Initech Corp.' });
      expect(plan.problems, id).toEqual({});
      expect(plan.items.map((i) => [`${i.kind}/${i.name}`, i.action]), id).toEqual([['OrgUnit/initech-corp', 'create']]);
      expect(plan.facts, id).toEqual([]);
    }
    const r = templates.knowledgeApply('knowledge-product-company', { companyTitle: 'Initech Corp.' }, 'anna', (f) => view.draft('anna', f, 'knowledge-product-company'));
    expect(r.results.map((x) => [`${x.kind}/${x.name}`, x.status])).toEqual([['OrgUnit/initech-corp', 'saved']]);
    expect(r.facts).toEqual([]);
    const nodes = view.view().nodes.filter((n) => ['company', 'department', 'team', 'service'].includes(n.kind));
    expect(nodes.map((n) => [n.id, n.kind, n.title])).toEqual([['org:initech-corp', 'company', 'Initech Corp.']]);
    expect(view.waiting()).toBe(0);
    // an optional part filled in makes its nodes; a service without its team is refused, a name that makes no short name too
    const team = templates.knowledgePlan('knowledge-product-company', { companyTitle: 'Initech Corp.', team1Title: 'Payments team', service2: 'billing', repo2: 'initech/billing' });
    expect(team.problems).toEqual({});
    expect(team.items.map((i) => `${i.kind}/${i.name}`)).toEqual(['OrgUnit/initech-corp', 'OrgUnit/payments-team', 'Service/billing']);
    expect(templates.knowledgePlan('knowledge-product-company', { companyTitle: 'Initech', service4: 'shop' }).problems).toEqual({ service4: 'Fill in "Second product team" too: this belongs to it.' });
    expect(templates.knowledgePlan('knowledge-small-company', { companyTitle: 'Ромашка' }).problems).toEqual({ company: 'Give it a short name: lower case letters, digits and dashes.' });
    expect(templates.knowledgePlan('knowledge-small-company', { companyTitle: 'Ромашка', company: 'romashka' }).items.map((i) => i.name)).toEqual(['romashka']);
  });

  it('the small company: the tree is in force at once, each starter fact is a proposal with a [to fill] part that cannot be confirmed as it is', () => {
    const { settings, templates, store } = world();
    const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => settings.catalogue, workspace: 'acme' });
    const plan = templates.knowledgePlan('knowledge-small-company', SMALL);
    expect(plan.problems).toEqual({});
    expect(plan.items.map((i) => [`${i.kind}/${i.name}`, i.action])).toEqual([
      ['OrgUnit/globex', 'create'], ['OrgUnit/platform', 'create'], ['Service/billing', 'create'], ['Service/shop', 'create'],
    ]);
    expect(plan.facts).toHaveLength(6);
    // nothing was made by the plan
    expect(inForce(settings, 'OrgUnit', 'globex')).toBe(false);

    const r = templates.knowledgeApply('knowledge-small-company', SMALL, 'anna', (f) => view.draft('anna', f, 'knowledge-small-company'));
    expect(r.results.map((x) => x.status)).toEqual(['saved', 'saved', 'saved', 'saved']);
    expect(r.facts.map((f) => f.status)).toEqual(['proposed', 'proposed', 'proposed', 'proposed', 'proposed', 'proposed']);
    expect(inForce(settings, 'Service', 'shop')).toBe(true);
    const tree = view.view();
    expect(tree.nodes.find((n) => n.id === 'org:globex')).toMatchObject({ kind: 'company', title: 'Globex' });
    expect(tree.nodes.find((n) => n.id === 'service:billing')!.parent).toBe('org:platform');
    // the facts wait under To review, never confirmed, never given to a step
    expect(view.waiting()).toBe(6);
    const first = view.proposals().find((f) => f.node === 'org:globex' && f.always)!;
    expect(first).toMatchObject({ status: 'proposed', source: { kind: 'import' } });
    expect(first.text).toMatch(/\[to fill:/);
    expect(() => view.act('boris', first.id, { action: 'confirm' })).toThrow(/to fill/);
    // filled in, it is confirmed as any fact
    view.act('anna', first.id, { action: 'edit', text: 'Production changes need approval from the platform lead before they start.' });
    expect(view.act('boris', first.id, { action: 'confirm' }).status).toBe('confirmed');
    expect(store.auditRows(0, 500).filter((x) => x.kind === 'knowledge.drafted')).toHaveLength(6);

    // again: the tree is there (skipped), the same facts are not made twice
    const again = templates.knowledgeApply('knowledge-small-company', SMALL, 'anna', (f) => view.draft('anna', f, 'knowledge-small-company'));
    expect(again.results.every((x) => x.status === 'skipped')).toBe(true);
    expect(again.facts.filter((f) => f.status === 'failed').length).toBe(5);
  });

  it('a service from a template on a team that exists; a fact on a node that is not there is not made', () => {
    const { settings, templates, store } = world();
    const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => settings.catalogue, workspace: 'acme' });
    templates.apply({ pack: 'pack-org-starter' }, 'anna');
    const plan = templates.knowledgePlan('knowledge-service-worker', { team: 'platform', name: 'mailer', title: 'Mailer', repo: 'acme/mailer' });
    expect(plan.items.map((i) => [`${i.kind}/${i.name}`, i.action])).toEqual([['Service/mailer', 'create']]);
    const r = templates.knowledgeApply('knowledge-service-worker', { team: 'platform', name: 'mailer', title: 'Mailer', repo: 'acme/mailer' }, 'anna', (f) => view.draft('anna', f, 'knowledge-service-worker'));
    expect(r.facts.every((f) => f.status === 'proposed' && f.node === 'service:mailer')).toBe(true);
    expect((settings.resource('Service', 'mailer', 'acme').doc as { spec: { team: string; match: { repos: string[] } } }).spec).toMatchObject({ team: 'platform', match: { repos: ['acme/mailer'] } });
    // bad inputs are said per input; apply refuses them
    expect(templates.knowledgePlan('knowledge-service-web', { name: 'Bad Name' }).problems.name).toMatch(/Lower case/);
    expect(() => templates.knowledgeApply('knowledge-service-web', { name: 'Bad Name' }, 'anna', () => ({ id: 0 }))).toThrow(/fix the inputs/);
    expect(() => view.draft('anna', { node: 'service:nowhere', text: 'x [to fill: y]' }, 't')).toThrow(/not a node/);
    expect(() => templates.knowledgePlan('nope')).toThrow(/no knowledge template/);
  });
});
