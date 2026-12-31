import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEMPLATES_DIR, TO_FILL, expandItems, fillValues, knowledgeItems, loadCatalogue, loadTemplates, packItems, renderTemplate, templateSummary, type Expanded, type KnowledgeTemplate } from '../src/index.js';

const tc = loadTemplates();

/** A workspace with a model and a policy: the least a template is loaded against. */
function base(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tpl-'));
  writeFileSync(join(dir, 'base.yaml'), [
    'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Workspace\nmetadata: { name: acme }\nspec: { keychainPrefix: devops-operator/acme/, model: sonnet, policy: default }',
    'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ModelConfig\nmetadata: { name: sonnet }\nspec: { model: claude-sonnet-5-5, route: subscription }',
    'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: default }\nspec: { environments: { dev: { W0: auto, W1: approve }, staging: { W0: auto, W1: approve }, prod: { W0: approve, W1: approve, fourEyes: true } } }',
  ].join('\n---\n'));
  return dir;
}

/** Load the expanded items into the base workspace, as the dashboard saves them (in the workspace). */
function load(x: Expanded) {
  const overrides = x.items.map((r) => {
    const doc = structuredClone(r.doc) as { metadata: Record<string, unknown> };
    doc.metadata.workspace = 'acme';
    return { kind: r.kind, workspace: 'acme', name: r.name, doc, label: `template ${r.template}` };
  });
  return loadCatalogue(base(), { overrides });
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
}

describe('the template catalogue', () => {
  it('the index and the files agree: every file is in the index once, every entry has its file', () => {
    expect(tc.errors).toEqual([]);
    const listed = tc.templates.map((t) => t.file).sort();
    // builtin/: the built-in fallback playbooks (SPEC §7.3), shipped beside the templates, not templates themselves
    const onDisk = files(TEMPLATES_DIR).map((f) => relative(TEMPLATES_DIR, f)).filter((f) => f !== 'index.yaml' && !f.startsWith('builtin/')).sort();
    expect(listed).toEqual(onDisk);
    expect(new Set(tc.templates.map((t) => t.id)).size).toBe(tc.templates.length);
    expect(tc.templates.length).toBeGreaterThanOrEqual(60);
    expect(tc.packs.map((p) => p.id)).toEqual(['pack-aws-k8s-terraform', 'pack-gcp-k8s', 'pack-github', 'pack-self-hosted-git', 'pack-linux-ssh', 'pack-org-starter', 'pack-databases']);
  });

  it('every template renders with its defaults and loads with what it needs', () => {
    for (const t of tc.templates) {
      const x = expandItems(tc, [{ template: t.id }], () => false);
      expect(x.errors, t.id).toEqual([]);
      for (const r of x.items) {
        expect(r.problems, `${t.id} → ${r.template}`).toEqual({});
        expect(JSON.stringify(r.doc), r.template).not.toContain('${{');
      }
      const cat = load(x);
      const bad = cat.entries.filter((e) => e.errors.length).map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`);
      expect(bad, t.id).toEqual([]);
      const own = cat.find(t.kind as never, x.items.at(-1)!.name, 'acme');
      expect(own?.status, t.id).toBe('Ready');
    }
  });

  it('every pack renders with its defaults, every choice of a select too, and loads as a whole', () => {
    for (const p of tc.packs) {
      const choices = p.inputs.filter((i) => i.type === 'select').flatMap((i) => (i.options ?? []).map(([v]) => ({ [i.name]: v })));
      for (const given of [{}, ...choices]) {
        const { items, problems } = packItems(p, given);
        expect(problems, p.id).toEqual({});
        const x = expandItems(tc, items, () => false);
        expect(x.errors, p.id).toEqual([]);
        for (const r of x.items) expect(r.problems, `${p.id} ${r.template}`).toEqual({});
        const keys = x.items.map((r) => `${r.kind}/${r.name}`);
        expect(new Set(keys).size, p.id).toBe(keys.length);
        const bad = load(x).entries.filter((e) => e.errors.length).map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`);
        expect(bad, `${p.id} ${JSON.stringify(given)}`).toEqual([]);
      }
    }
  });

  it('agents carry their instructions inline: several lines are the text, one line is a file', () => {
    const x = expandItems(tc, [{ template: 'agent-k8s-debugger' }], () => false);
    const cat = load(x);
    expect(cat.find('Agent', 'k8s-debugger', 'acme')!.instructions).toContain('CrashLoopBackOff');
    // a one-line value is still a file of the folder
    const one = structuredClone(x.items.at(-1)!.doc) as { spec: { instructions: string } };
    one.spec.instructions = 'prompts/missing.md';
    const c2 = load({ items: [...x.items.slice(0, -1), { ...x.items.at(-1)!, doc: one }], errors: [] });
    expect(c2.entries.find((e) => e.kind === 'Agent')!.errors.join()).toContain('prompts/missing.md" not found');
  });

  it('inputs: wrong values are said per input; a list stays a list; empty optional fields go; _if drops a mapping', () => {
    const t = tc.templates.find((x) => x.id === 'tools-kubectl-read')!;
    const r = renderTemplate(t, { name: 'Bad Name', hosts: 'a.example.com, b.example.com' });
    expect(r.problems).toEqual({ name: 'Lower case letters, digits and dashes, e.g. platform-tools.' });
    expect((r.doc.spec as { egress: string[] }).egress).toEqual(['a.example.com', 'b.example.com']);
    const gh = renderTemplate(tc.templates.find((x) => x.id === 'cred-github-token')!, {});
    expect((gh.doc.spec as Record<string, unknown>).repositories).toBeUndefined();
    const sec = renderTemplate(tc.templates.find((x) => x.id === 'agent-security-reviewer')!, { cloudTools: '', cloudCredential: '' });
    expect((sec.doc.spec as { tools: { server: string }[] }).tools.map((x) => x.server)).toEqual(['cluster']);
    expect((sec.doc.spec as Record<string, unknown>).credentials).toEqual([]);
    expect(sec.needs.map((n) => `${n.kind}/${n.name}`)).toEqual(['ToolServer/cluster']);
    // an input cannot add fields: values go into parsed values, never into YAML text
    const odd = renderTemplate(tc.templates.find((x) => x.id === 'org-company')!, { title: 'ACME\nspec: { level: team }' });
    expect((odd.doc.spec as { level: string; title: string })).toEqual({ level: 'company', title: 'ACME\nspec: { level: team }' });
    expect(fillValues({ a: '${{ x }}', b: 'v-${{ x }}', c: '${{ y }}' }, { x: 3 })).toEqual({ value: { a: 3, b: 'v-3', c: '${{ y }}' }, unknown: ['y'] });
  });

  it('a need the workspace has is not made again; an item of the list wins over a need', () => {
    const x = expandItems(tc, [{ template: 'pb-crashloop' }], (k, n) => k === 'Credential' && n === 'github');
    expect(x.items.map((r) => `${r.kind}/${r.name}`)).toEqual(['ToolServer/cluster', 'Agent/k8s-debugger', 'Playbook/pod-crashloop']);
    expect(x.items[0]!.neededBy).toBe('k8s-debugger');
    const y = expandItems(tc, [{ template: 'agent-k8s-debugger' }, { template: 'tools-cluster-read', inputs: { name: 'cluster' } }], () => false);
    expect(y.items.map((r) => r.template)).toEqual(['tools-cluster-read', 'agent-k8s-debugger']);
    expect(y.items[0]!.neededBy).toBeUndefined();
  });

  it('the summary for the dashboard: tiers of playbook steps, no file bodies', () => {
    const s = templateSummary(tc.templates.find((x) => x.id === 'pb-rollback-deployment')!);
    expect(s.steps).toEqual([{ id: 'check', tier: 'R' }, { id: 'rollback', tier: 'W1' }, { id: 'verify', tier: 'R' }]);
    expect(JSON.stringify(s)).not.toContain('apiVersion');
  });

  it('holds no secrets and no names of real companies or hosts', () => {
    const text = files(TEMPLATES_DIR).map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(text).not.toMatch(/gh[pous]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[bpa]-|-----BEGIN|sk-ant-/);
    for (const m of text.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*)/g)) expect(m[1], m[0]).toMatch(/(^|\.)(example\.com|atlassian\.net|github\.com|bitbucket\.org|amazonaws\.com|googleapis\.com|azure\.com)$/);
  });
});

describe('profile and knowledge templates', () => {
  it('every profile template names a pack, rules and a model of the catalogue; the rules templates load as a Policy', () => {
    expect(tc.errors).toEqual([]);
    expect(tc.profiles.map((p) => p.id)).toEqual(['profile-aws-k8s-terraform', 'profile-gcp-k8s', 'profile-github', 'profile-self-hosted-git', 'profile-minimal']);
    expect(tc.profileChoices).toEqual({ rules: ['rules-careful', 'rules-sandbox', 'rules-read-only'], models: ['model-subscription', 'model-api-key'], org: 'pack-org-starter' });
    for (const p of tc.profiles) {
      if (p.pack) expect(tc.packs.some((k) => k.id === p.pack), p.id).toBe(true);
      expect(tc.profileChoices.rules).toContain(p.rules);
      expect(tc.profileChoices.models).toContain(p.model);
    }
    const auto = (id: string) => {
      const doc = renderTemplate(tc.templates.find((t) => t.id === id)!, { name: 'default' }).doc as { spec: { autonomy: string; environments: Record<string, { W0: string; W1: string; fourEyes?: boolean }> } };
      return doc.spec;
    };
    // careful: every write approved, four eyes in prod; sandbox: W0 on its own; read-only: dry run
    expect(auto('rules-careful').autonomy).toBe('assisted');
    expect(auto('rules-careful').environments.prod).toEqual({ W0: 'approve', W1: 'approve', fourEyes: true });
    expect(Object.values(auto('rules-sandbox').environments).every((e) => e.W0 === 'auto' && e.W1 === 'approve')).toBe(true);
    expect(auto('rules-read-only').autonomy).toBe('dry-run');
  });

  // every part filled in from its example, the starter facts on
  const full = (k: KnowledgeTemplate) => ({ ...Object.fromEntries(k.inputs.filter((i) => i.example).map((i) => [i.name, i.example])), facts: true, ...(k.scope === 'team' ? { team: 'platform' } : {}) });

  it('only the top node is asked for: each knowledge template with its defaults asks for one name and makes nothing else (owner 2026-12-31)', () => {
    for (const k of tc.knowledge) {
      // above the fold: the top node's name (a company's short name is made from it); the rest is folded and optional
      expect(k.inputs.filter((i) => !i.section).map((i) => i.name), k.id).toEqual(k.scope === 'team' ? ['team', 'name'] : ['companyTitle']);
      expect(k.inputs.filter((i) => i.section && !i.optional).map((i) => [i.name, i.from]), k.id).toEqual(k.scope === 'team' ? [] : [['company', 'companyTitle']]);
      const name = k.scope === 'team' ? { team: 'platform', name: 'mailer' } : { companyTitle: 'Initech' };
      const r = knowledgeItems(k, { ...name, facts: false });
      expect(r.problems, k.id).toEqual({});
      expect(r.items.map((i) => [i.template, i.inputs.name]), k.id).toEqual([[k.scope === 'team' ? 'org-service' : 'org-company', k.scope === 'team' ? 'mailer' : 'initech']]);
      expect(r.facts, k.id).toEqual([]);
    }
  });

  it('a catalogue whose knowledge template asks for more than its top node says so', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-tpl-req-'));
    writeFileSync(join(dir, 'c.yaml'), readFileSync(join(TEMPLATES_DIR, 'org/company.yaml')));
    writeFileSync(join(dir, 't.yaml'), readFileSync(join(TEMPLATES_DIR, 'org/team.yaml')));
    writeFileSync(join(dir, 'index.yaml'), [
      'templates:',
      '  - { id: org-company, kind: OrgUnit, file: c.yaml, title: C, inputs: [{ name: name, label: N, type: name }, { name: title, label: T }] }',
      '  - { id: org-team, kind: OrgUnit, file: t.yaml, title: T, inputs: [{ name: name, label: N, type: name }, { name: title, label: T }, { name: parent, label: P, type: ref }] }',
      'knowledge:',
      '  - id: k',
      '    scope: company',
      '    title: K',
      '    inputs: [{ name: company, label: C, type: name }, { name: team, label: T, type: name }, { name: x, label: X, optional: true, from: nope, section: S }, { name: y, label: Y, section: S }]',
      '    items:',
      '      - { template: org-company, inputs: { name: "${{ company }}", title: "${{ company }}" } }',
      '      - { template: org-team, inputs: { name: "${{ team }}", title: "${{ team }}", parent: "${{ company }}" } }',
    ].join('\n'));
    const bad = loadTemplates(dir);
    expect(bad.errors).toEqual(expect.arrayContaining([
      'knowledge[0] (k): team is not needed for the top node, so it is optional',
      'knowledge[0] (k): x names nope, which is not one of its inputs',
      'knowledge[0] (k): y is under "S" (folded), so it is optional or made from another input',
    ]));
  });

  it('every knowledge template with every part filled in makes only OrgUnits and Services that load, and its facts are placeholders on its nodes', () => {
    expect(tc.knowledge.map((k) => [k.id, k.scope])).toEqual([
      ['knowledge-small-company', 'company'], ['knowledge-product-company', 'company'], ['knowledge-agency', 'company'],
      ['knowledge-service-web', 'team'], ['knowledge-service-worker', 'team'],
    ]);
    for (const k of tc.knowledge) {
      const { items, problems, facts } = knowledgeItems(k, full(k));
      expect(problems, k.id).toEqual({});
      // a team template is used on a team that exists: here the org starter makes one
      const pre = k.scope === 'team' ? packItems(tc.packs.find((p) => p.id === 'pack-org-starter')!).items : [];
      const x = expandItems(tc, [...pre, ...items], () => false);
      expect(x.errors, k.id).toEqual([]);
      expect(x.items.every((r) => r.kind === 'OrgUnit' || r.kind === 'Service'), k.id).toBe(true);
      const cat = load(x);
      expect(cat.entries.filter((e) => e.errors.length).map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`), k.id).toEqual([]);
      const nodes = new Set(x.items.map((r) => `${r.kind === 'Service' ? 'service' : 'org'}:${r.name}`));
      expect(facts.length, k.id).toBeGreaterThan(0);
      for (const f of facts) {
        expect(nodes.has(f.node), `${k.id}: ${f.node}`).toBe(true);
        expect(f.text, k.id).toMatch(TO_FILL);
        expect(f.text, k.id).not.toContain('${{');
      }
    }
  });

  it('the small company: repositories go to match.repos; the product company has three teams and five services; the agency a third client only when named', () => {
    const small = knowledgeItems(tc.knowledge.find((k) => k.id === 'knowledge-small-company')!, { company: 'globex', teamTitle: 'Platform team', team: 'platform', service1: 'billing', repo1: 'globex/pay', service2: 'shop', repo2: '', facts: true });
    const sx = expandItems(tc, small.items, () => false);
    const svc = (x: Expanded, n: string) => x.items.find((r) => r.kind === 'Service' && r.name === n)!.doc as { spec: { team: string; match?: { repos?: string[] }; dependsOn?: string[] } };
    expect(svc(sx, 'billing').spec.match!.repos).toEqual(['globex/pay']);
    expect(svc(sx, 'shop').spec.match?.repos).toBeUndefined();
    expect(svc(sx, 'shop').spec.dependsOn).toEqual(['billing']);
    expect(small.facts.filter((f) => f.always).map((f) => f.node)).toEqual(['org:globex', 'org:globex']);
    const productT = tc.knowledge.find((k) => k.id === 'knowledge-product-company')!;
    const product = expandItems(tc, knowledgeItems(productT, { companyTitle: 'ACME', platform: 'platform', team1: 'payments', team2: 'storefront', service1: 'gateway', service2: 'billing', service3: 'invoices', service4: 'shop', service5: 'search' }).items, () => false);
    expect(product.items.filter((r) => r.kind === 'OrgUnit').map((r) => [r.name, (r.doc as { spec: { title: string } }).spec.title])).toEqual([['acme', 'ACME'], ['platform', 'platform'], ['payments', 'payments'], ['storefront', 'storefront']]);
    expect(product.items.filter((r) => r.kind === 'Service').map((r) => [r.name, (r.doc as { spec: { team: string } }).spec.team])).toEqual([['gateway', 'platform'], ['billing', 'payments'], ['invoices', 'payments'], ['shop', 'storefront'], ['search', 'storefront']]);
    const agency = tc.knowledge.find((k) => k.id === 'knowledge-agency')!;
    const two = { companyTitle: 'Studio', client1Title: 'Client A', client1Service: 'client-a-site', client2Title: 'Client B', client2Service: 'client-b-shop', facts: true };
    expect(knowledgeItems(agency, two).items).toHaveLength(5);
    expect(knowledgeItems(agency, two).facts.map((f) => f.node)).not.toContain('org:');
    const three = knowledgeItems(agency, { ...two, client3: 'client-c', client3Title: 'Client C', client3Service: 'client-c-app', client3Repo: 'client-c/app' });
    expect(three.problems).toEqual({});
    expect(three.items).toHaveLength(7);
    expect(three.facts.map((f) => f.node)).toContain('org:client-c');
    expect(load(expandItems(tc, three.items, () => false)).invalid).toEqual([]);
  });

  it('a bad catalogue says what is wrong: a starter fact without [to fill], a profile with a missing pack, a knowledge item of another kind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-tpl-bad-'));
    writeFileSync(join(dir, 'c.yaml'), readFileSync(join(TEMPLATES_DIR, 'org/company.yaml')));
    writeFileSync(join(dir, 'm.yaml'), readFileSync(join(TEMPLATES_DIR, 'models/subscription.yaml')));
    writeFileSync(join(dir, 'index.yaml'), [
      'templates:',
      '  - { id: org-company, kind: OrgUnit, file: c.yaml, title: Company, inputs: [{ name: name, label: Name }, { name: title, label: Title }] }',
      '  - { id: model-subscription, kind: ModelConfig, file: m.yaml, title: Model, inputs: [{ name: name, label: Name }, { name: model, label: Model }] }',
      'profileChoices: { rules: [org-company], models: [model-subscription] }',
      'profiles:',
      '  - { id: p1, title: P, pack: nope, rules: org-company, model: model-subscription }',
      'knowledge:',
      '  - { id: k1, scope: company, title: K, items: [{ template: model-subscription }], facts: [{ node: "org:x", text: "A real fact." }] }',
    ].join('\n'));
    const bad = loadTemplates(dir);
    expect(bad.errors).toEqual(expect.arrayContaining([
      'profileChoices.rules: org-company is not a Policy template',
      'profiles[0] (p1): no pack nope',
      'knowledge[0] (k1): model-subscription makes a ModelConfig; a knowledge template makes OrgUnits and Services',
      'knowledge[0] (k1).facts[0]: a starter fact has a [to fill: …] part (it is a placeholder, not a fact)',
    ]));
  });
});
