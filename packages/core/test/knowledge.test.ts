import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Agent } from '@devops-operator/resources';
import { type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  KnowledgeTree, KnowledgeView, Operator, ScriptedModel, assembleKnowledge, chunkMarkdown, giteaDocs, knowledgeTools, makeRedactor, narrowAgent,
  scopesOf, serviceOf, signalsOf, syncRepo, type AgentTool, type DocsFile, type DocsHost, type Runner, type StepContext,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const KNOWLEDGE_YAML = [
  `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
  `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: platform }`,
  `${H('Service', 'billing')}spec:
  title: Billing API
  team: payments
  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing, docsPath: docs/ }]
  environments: [staging, prod]
  dependsOn: [ledger]
  match: { projects: [PAY], labels: [billing], alerts: { service: "billing|billing-api" } }
  toolServers: [terraform-cli, aws-cli]`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, repos: [{ host: gitea, credential: gitea-docs, repo: acme/ledger, docsPath: docs/ }], match: { projects: [LED] } }`,
  `${H('Service', 'shop')}spec: { title: Shop, team: storefront, match: { repos: ["acme/shop*"], labels: [billing] } }`,
].join('\n---\n');

function catalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-know-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), KNOWLEDGE_YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return cat;
}

const ticket = (store: RecordStateStore, key: string, data: Record<string, unknown>, actor = 'jira:platform-jira') => {
  store.upsertTask({ key, workspace: 'acme', title: String(data.title ?? key), state: 'New' });
  store.audit({ task: key, actor, kind: 'ticket', data: { key, ...data } });
};

describe('the knowledge tree and which service a task is about', () => {
  it('company → department → team → service → repo, environment', () => {
    const tree = new KnowledgeTree(catalogue(), 'acme');
    expect(tree.ancestors('service:billing')).toEqual(['org:payments', 'org:platform', 'org:acme-co']);
    expect(tree.subtree('service:billing')).toEqual(['service:billing', 'service:billing/repo:gitea:acme/billing', 'service:billing/env:staging', 'service:billing/env:prod']);
    expect(tree.ancestors('service:billing/env:prod')[0]).toBe('service:billing');
    // another profile sees none of it
    expect(new KnowledgeTree(catalogue(), 'globex').services.size).toBe(0);
  });

  it('by Jira project, Gitea repository, alert labels and labels; a tie names none', () => {
    const cat = catalogue();
    const tree = new KnowledgeTree(cat, 'acme');
    const store = memState();
    const of = (key: string) => serviceOf(tree, signalsOf(store, cat, 'acme', key, tree));
    ticket(store, 'PAY-12', { title: 'Invoices are slow' });
    expect(of('PAY-12')).toMatchObject({ service: 'billing', why: 'project PAY' });
    ticket(store, 'acme/ledger#3', { title: 'Migration failed' }, 'gitea:acme-issues');
    expect(of('acme/ledger#3').service).toBe('ledger');
    ticket(store, 'OPS-1', { title: 'Alert: HighLatency', body: 'labels: alertname="HighLatency", service="billing-api", namespace="pay"' });
    expect(of('OPS-1')).toMatchObject({ service: 'billing' });
    expect(of('OPS-1').why).toMatch(/alert labels service=billing-api/);
    ticket(store, 'OPS-2', { title: 'shop checkout broken', labels: ['billing'] });
    // label billing fits billing and shop equally
    expect(of('OPS-2').service).toBeUndefined();
    expect(of('OPS-2').candidates.map((c) => c.service).sort()).toEqual(['billing', 'shop']);
    ticket(store, 'OPS-3', { title: 'acme/shop-web build is red' });
    expect(of('OPS-3').service).toBeUndefined();   // the text names no repository of a service; match.repos is for the ticket's repository
    ticket(store, 'acme/shop-web#9', { title: 'build is red' }, 'gitea:x');
    expect(of('acme/shop-web#9').service).toBe('shop');
  });
});

describe('context assembly', () => {
  function seeded() {
    const cat = catalogue();
    const tree = new KnowledgeTree(cat, 'acme');
    const store = memState();
    const k = store.knowledge('acme');
    const p = { kind: 'person' as const, by: 'anna' };
    const f = {
      company: k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: p, always: true }),
      companyOther: k.addFact({ node: 'org:acme-co', text: 'The office wifi password rotates monthly.', status: 'confirmed', source: p }),
      dept: k.addFact({ node: 'org:platform', text: 'Platform changes freeze on Fridays after 15:00.', status: 'confirmed', source: p, always: true }),
      billing: k.addFact({ node: 'service:billing', text: 'Billing restarts need the payments on-call person in the channel.', status: 'confirmed', source: p }),
      billingProd: k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs three replicas behind the gateway; restart one at a time.', status: 'confirmed', source: p }),
      ledger: k.addFact({ node: 'service:ledger', text: 'Ledger migrations run on Sundays; a billing restart during one loses invoices.', status: 'confirmed', source: p }),
      shop: k.addFact({ node: 'service:shop', text: 'Shop restarts are free at any time, billing or not.', status: 'confirmed', source: p }),
      proposed: k.addFact({ node: 'service:billing', text: 'Billing restart takes four minutes.', status: 'proposed', source: { kind: 'agent', by: 'task-default' } }),
      task: k.addFact({ node: 'task:PAY-12', text: 'The requester wants it before noon.', status: 'confirmed', source: p }),
    };
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Runbook > Restart', text: 'kubectl rollout restart deployment/billing -n pay, then watch the latency panel.' }] });
    k.putFile({ service: 'shop', repo: 'gitea:acme/shop', path: 'docs/runbook.md', sha: 's2', commit: 'c1', bytes: 10, chunks: [{ heading: 'Restart', text: 'Restart the shop billing widget whenever.' }] });
    return { cat, tree, store, k, f };
  }

  it('own service and its nodes, the always-on facts above, top hits of the dependencies; never a sibling; cited by id', () => {
    const { tree, k, f, store } = seeded();
    const a = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'PAY-12', 'billing'), query: 'restart billing in prod after the ledger migration', budget: 2000 });
    const refs = a.items.map((i) => i.ref);
    expect(refs).toEqual(expect.arrayContaining([`F${f.task.id}`, `F${f.company.id}`, `F${f.dept.id}`, `F${f.billing.id}`, `F${f.billingProd.id}`, `F${f.ledger.id}`]));
    expect(refs.find((r) => r.startsWith('D'))).toBeDefined();   // the billing runbook chunk
    expect(refs).not.toContain(`F${f.shop.id}`);        // a sibling service
    expect(refs).not.toContain(`F${f.proposed.id}`);    // not confirmed
    expect(refs).not.toContain(`F${f.companyOther.id}`); // above, not always-on, not a hit
    expect(a.items.find((i) => i.ref === `F${f.ledger.id}`)!.why).toBe('dependency');
    expect(a.items.slice(0, 3).map((i) => i.why)).toEqual(['task', 'always', 'always']);
    for (const r of refs) expect(a.text).toContain(`[${r}]`);
    expect(a.text).not.toContain('Shop restarts');
    expect(a.tokens).toBeLessThanOrEqual(2000);
    // reads are counted
    expect(k.getFact(f.billing.id)!.reads).toBe(1);
    store.close();
  });

  it('the budget cuts: what does not fit is dropped and counted; an always-on fact that does not fit is a warning', () => {
    const { tree, k } = seeded();
    const small = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'PAY-12', 'billing'), query: 'restart billing', budget: 40, count: false });
    expect(small.tokens).toBeLessThanOrEqual(40);
    expect(small.dropped).toBeGreaterThan(0);
    expect(small.over).toBe(true);
    const none = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'PAY-12', 'billing'), query: 'restart billing', budget: 0, count: false });
    expect(none).toMatchObject({ text: '', tokens: 0, items: [] });
  });

  it('memory.read limits the scopes; another profile\'s facts are never read, even in one file', () => {
    const { tree, k, f, store } = seeded();
    const only = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'PAY-12', 'billing', ['service']), query: 'restart billing ledger', budget: 2000, count: false });
    expect(only.items.every((i) => i.why === 'own' || i.why === 'task' || (i.why === 'always' && i.node.startsWith('service:')))).toBe(true);
    expect(only.items.map((i) => i.ref)).not.toContain(`F${f.ledger.id}`);
    const g = store.knowledge('globex');
    g.addFact({ node: 'service:billing', text: 'Globex billing restarts are done by their vendor.', status: 'confirmed', source: { kind: 'person', by: 'x' }, always: true });
    const again = assembleKnowledge({ tree, know: store.knowledge('acme'), scopes: scopesOf(tree, 'PAY-12', 'billing'), query: 'billing restarts vendor', budget: 2000, count: false });
    expect(again.text).not.toContain('Globex');
  });

  it('without a service: only the always-on facts of the company and the scratchpad', () => {
    const { tree, k, f } = seeded();
    const a = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'OPS-9', undefined), query: 'restart billing', budget: 2000, count: false });
    expect(a.items.map((i) => i.ref)).toEqual([`F${f.company.id}`]);
    expect(a.text).toContain('This task has no service');
  });
});

describe('tools per step and the knowledge tools', () => {
  const agent = (): Agent['spec'] => (loadCatalogue(EXAMPLES).find('Agent', 'terraform-specialist', 'acme')!.resource as Agent).spec;

  it("the agent's allow list ∩ the service's tool servers, never wider", () => {
    const tree = new KnowledgeTree(catalogue(), 'acme');
    const n = narrowAgent(agent(), tree.services.get('billing'));
    expect(n.agent.tools!.map((t) => t.server)).toEqual(['terraform-cli', 'aws-cli']);
    expect(n.dropped).toEqual(['github-mcp']);
    expect(n.agent.tools![0]!.allow).toEqual(['fmt', 'validate', 'plan', 'show']);   // allow lists unchanged
    // a service that lists a server the agent lacks adds nothing
    const wide = narrowAgent(agent(), { title: 'x', toolServers: ['cluster', 'aws-cli'] });
    expect(wide.agent.tools!.map((t) => t.server)).toEqual(['aws-cli']);
    // no service, or a service without toolServers: as before
    expect(narrowAgent(agent(), undefined).agent).toEqual(agent());
    expect(narrowAgent(agent(), tree.services.get('ledger')).agent).toEqual(agent());
  });

  it('search_knowledge and read_doc stay in the scopes; propose_fact only proposes, never a secret; a person confirms', async () => {
    const cat = catalogue();
    const tree = new KnowledgeTree(cat, 'acme');
    const store = memState();
    const k = store.knowledge('acme');
    k.putFile({ service: 'shop', repo: 'gitea:acme/shop', path: 'docs/a.md', sha: 'x', commit: 'c', bytes: 1, chunks: [{ heading: 'A', text: 'shop secrets of restart' }] });
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/a.md', sha: 'y', commit: 'c', bytes: 1, chunks: [{ heading: 'Restart', text: 'billing restart in order' }, { heading: 'Rollback', text: 'roll back with argo' }] });
    const audit: string[] = [];
    const tools = knowledgeTools({ tree, know: k, scopes: scopesOf(tree, 'PAY-12', 'billing', ['service', 'ancestors']), task: 'PAY-12', step: 'plan', agent: 'terraform-specialist', redact: makeRedactor(), audit: (kind) => audit.push(kind) });
    const run = (name: string, input: Record<string, string>) => tools.find((t: AgentTool) => t.name === name)!.run(input, new AbortController().signal);
    const found = await run('search_knowledge', { query: 'restart' });
    expect(found.text).toContain('billing restart in order');
    expect(found.text).not.toContain('shop secrets');
    const shopChunk = k.chunks({ service: 'shop' })[0]!;
    expect((await run('read_doc', { id: `D${shopChunk.id}` })).isError).toBe(true);
    const whole = await run('read_doc', { id: `D${k.chunks({ service: 'billing' })[0]!.id}`, whole: 'true' });
    expect(whole.text).toContain('roll back with argo');
    expect((await run('propose_fact', { text: 'The token is ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB' })).text).toMatch(/refused/);
    const p = await run('propose_fact', { text: 'Billing restarts are done in order: api, then workers.' });
    expect(p.text).toMatch(/proposed as F\d+/);
    const id = Number(/F(\d+)/.exec(p.text)![1]);
    expect(k.getFact(id)).toMatchObject({ status: 'proposed', node: 'service:billing', source: { kind: 'agent', task: 'PAY-12' } });
    expect(audit).toEqual(['knowledge.search', 'knowledge.read', 'knowledge.proposed']);
    // known already in other words: the agent sees the close facts it may read, and says which it is
    const known = k.addFact({ node: 'org:payments', text: 'Invoices are exported to the ledger every night at 02:00.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    k.addFact({ node: 'service:shop', text: 'Invoices are exported to the ledger every night at 04:00.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const before = k.listFacts().length;
    const again = await run('propose_fact', { text: 'Every night at 03:00 invoices are exported to the ledger.' });
    expect(again.text).toContain(`[F${known.id}]`);
    expect(again.text).toMatch(/Not proposed yet[\s\S]*replaces[\s\S]*new "true"/);
    expect(again.text).not.toContain('04:00');   // another service's fact is not shown
    expect(k.listFacts().length).toBe(before);
    expect(audit.at(-1)).toBe('knowledge.close');
    const other = Number(/F(\d+)/.exec((await run('propose_fact', { text: 'Every night at 03:00 invoices are exported to the ledger.', new: 'true' })).text)![1]);
    expect(k.getFact(other)).toMatchObject({ status: 'proposed' });
    const fix = await run('propose_fact', { text: 'Invoices are exported to the ledger every night at 05:00.', replaces: `F${known.id}` });
    expect(k.getFact(Number(/F(\d+)/.exec(fix.text)![1]))).toMatchObject({ status: 'proposed', replaces: known.id });
    for (const x of [other, Number(/F(\d+)/.exec(fix.text)![1])]) k.decideFact(x, 'retired', 'anna');
    // the review queue shows it with a possible duplicate side by side, a person confirms
    const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
    view.add('anna', { node: 'service:billing', text: 'Billing restarts: the api first, then the workers.' });
    expect(view.proposals()[0]!.similar.length).toBe(1);
    expect(view.act('ben', id, { action: 'confirm' }).status).toBe('confirmed');
    expect(view.waiting()).toBe(0);
    expect(() => view.add('anna', { node: 'service:billing', text: 'password: hunter2hunter2' })).toThrow(/secret/);
    expect(() => view.add('anna', { node: 'service:nowhere', text: 'x' })).toThrow(/not a node/);
    // "remember:" in the chat of a task goes to its service
    store.upsertTask({ key: 'PAY-12', workspace: 'acme', title: 't', state: 'New' });
    view.setTaskService('anna', 'PAY-12', 'billing');
    expect(view.remember('anna', 'Billing has a status page at status.example.org', 'task:PAY-12')).toMatch(/Remembered as F\d+ on service billing/);
  });
});

describe('a step gets its knowledge in the cached prefix and only its tools; what went in is recorded', () => {
  it('triage, plan and the agent step of a PAY ticket', async () => {
    const cat = catalogue();
    const store = memState();
    const k = store.knowledge('acme');
    k.addFact({ node: 'service:billing', text: 'Billing terraform lives in acme/infra under billing/.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const seen: { system: string; tools: string[] }[] = [];
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'Plan: 0 to add', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const model = new ScriptedModel({
      structured: {
        triage: (req) => { seen.push({ system: req.system, tools: [] }); return { summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: [], tags: [] }; },
        plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: (req) => { seen.push({ system: req.system, tools: req.tools.map((t) => t.name) }); return { calls: [], text: 'ok' }; },
    });
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 't', knowledge: k });
    op.intake({ key: 'PAY-12', title: 'Resize the billing terraform node group', body: 'billing terraform, staging' }, 'jira:platform-jira');
    expect(store.auditOf(['task.service'], { task: 'PAY-12' })[0]!.data).toMatchObject({ service: 'billing', why: 'project PAY' });
    await op.run('PAY-12');
    expect(seen[0]!.system).toMatch(/\[F\d+\] \(service billing\) Billing terraform lives in acme\/infra/);
    const ctx = store.auditOf(['step.context'], { task: 'PAY-12' }).map((r) => r.data as StepContext);
    expect(ctx.map((c) => c.step)).toEqual(expect.arrayContaining(['triage', 'plan', 'plan']));
    const step = ctx.find((c) => c.role === 'execute')!;
    expect(step).toMatchObject({ service: 'billing', narrowed: ['github-mcp'], budget: 2000, over: false });
    expect(step.tokens.knowledge).toBeGreaterThan(0);
    expect(step.tokens.total).toBe(step.tokens.instructions + step.tokens.ticket + step.tokens.knowledge + step.tokens.tools + step.tokens.history);
    expect(step.tools).toEqual(expect.arrayContaining(['run', 'search_knowledge', 'read_doc', 'propose_fact', 'step_result']));
    expect(step.tools.some((t) => t.startsWith('github'))).toBe(false);
    const agentCall = seen.find((x) => x.tools.length)!;
    expect(agentCall.tools.some((t) => t.startsWith('github'))).toBe(false);
    // a person moves the task to another service: later steps use it
    const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
    view.setTaskService('anna', 'PAY-12', 'ledger');
    expect(op.serviceOfTask('PAY-12')).toBe('ledger');
    const prev = view.preview('PAY-12');
    expect(prev.service).toBe('ledger');
    expect(prev.calls.map((c) => c.call)).toEqual(['triage', 'plan', 'step branch', 'step plan', 'step pr']);
    expect(prev.calls[2]!.tools!.dropped).toEqual([]);   // ledger lists no tool servers
    expect(view.breakdown(7).calls).toBe(ctx.length);
  });

  it('the job context: where each item came from, how sure and how old, what did not fit; Mark wrong and Pin', () => {
    const cat = catalogue();
    const store = memState();
    const k = store.knowledge('acme');
    const anna = { kind: 'person' as const, by: 'anna' };
    const own = k.addFact({ node: 'service:billing', text: 'Billing terraform lives in acme/infra under billing/.', status: 'confirmed', source: anna });
    const top = k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: anna, always: true });
    store.upsertTask({ key: 'PAY-12', workspace: 'acme', title: 'Resize the billing terraform node group', state: 'New' });
    const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
    view.setTaskService('anna', 'PAY-12', 'billing');
    const p = view.preview('PAY-12');
    const items = p.calls[0]!.knowledge.items;
    const f = items.find((i) => i.ref === `F${own.id}`)!;
    expect(f).toMatchObject({ kind: 'fact', node: 'service:billing', status: 'confirmed', source: 'person', confidence: null });
    expect(typeof f.updated).toBe('number');
    // the node and the path to it, root first: company › … › service
    expect(p.nodes['service:billing']!.path.map((x) => x.kind).at(-1)).toBe('service');
    expect(p.nodes['service:billing']!.path[0]!.id).toBe('org:acme-co');
    expect(p.nodes['org:acme-co']!.path.map((x) => x.id)).toEqual(['org:acme-co']);
    expect(items.find((i) => i.ref === `F${top.id}`)).toMatchObject({ why: 'always', always: true });
    expect(p.calls[0]!.knowledge.excluded).toEqual([]);
    // Mark wrong: a correction waits in To review and replaces the fact once confirmed; the fact itself stays
    const c = view.act('ben', own.id, { action: 'wrong', task: 'PAY-12' });
    expect(c).toMatchObject({ status: 'proposed', node: 'service:billing', replaces: own.id });
    expect(c.text).toMatch(/\[to fill: what is true instead\]$/);
    expect(k.getFact(own.id)!.status).toBe('confirmed');
    expect(view.act('ben', own.id, { action: 'wrong', text: 'Billing terraform moved to acme/billing-infra.' }).text).toBe('Billing terraform moved to acme/billing-infra.');
    expect(() => view.act('ben', own.id, { action: 'wrong', text: 'token ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB' })).toThrow(/secret/);
    // Pin for this service: its own fact becomes always-on; one from above is copied onto the service, always-on
    expect(view.act('ben', own.id, { action: 'pin', service: 'billing' }).always).toBe(true);
    const copy = view.act('ben', top.id, { action: 'pin', service: 'billing', task: 'PAY-12' });
    expect(copy).toMatchObject({ node: 'service:billing', always: true, status: 'confirmed', text: top.text });
    expect(() => view.act('ben', c.id, { action: 'pin', service: 'billing' })).toThrow(/not confirmed/);
    expect(() => view.act('ben', own.id, { action: 'pin', service: 'nowhere' })).toThrow(/which service/);
    expect(store.auditOf(['knowledge.wrong', 'knowledge.pin'], {}).map((r) => r.kind).sort()).toEqual(['knowledge.pin', 'knowledge.pin', 'knowledge.wrong', 'knowledge.wrong']);
  });
});

describe('docs import', () => {
  const md = (n: number) => `# Runbook ${n}\n\nIntro for ${n}.\n\n## Restart\n\nRestart the service ${n} with care.\n\n\`\`\`sh\n# not a heading\nkubectl rollout restart\n\`\`\`\n`;
  function fakeHost(files: Record<string, string | Buffer>, commit = { v: 'c1' }) {
    const calls: string[] = [];
    const host: DocsHost = {
      async head() { calls.push('head'); return commit.v; },
      async list() { calls.push('list'); return Object.entries(files).map(([path, t]): DocsFile => ({ path, sha: `sha-${Buffer.from(t).toString('base64').slice(0, 24)}-${Buffer.byteLength(t)}`, size: Buffer.byteLength(t) })); },
      async read(_r, _c, f) { calls.push(`read ${f.path}`); return Buffer.from(files[f.path]!); },
    };
    return { host, calls, commit };
  }

  it('chunks by headings, not inside code blocks; small sections joined, large ones cut', () => {
    const c = chunkMarkdown(md(1));
    expect(c).toHaveLength(1);
    expect(c[0]!.heading).toBe('Runbook 1');
    expect(c[0]!.text).toContain('## Restart');
    expect(c[0]!.text).toContain('# not a heading');
    const big = `# A\n\n${'word '.repeat(400)}\n\n## B\n\n${'more '.repeat(400)}\n\n### C\n\n${Array.from({ length: 10 }, (_, i) => `para ${i} ${'x'.repeat(500)}`).join('\n\n')}`;
    const parts = chunkMarkdown(big);
    expect(parts.map((p) => p.heading)).toEqual(['A', 'A > B', 'A > B > C', 'A > B > C']);
    expect(parts.every((p) => p.text.length <= 3200)).toBe(true);
  });

  it('only changed files, removed ones dropped, caps, binary and credential files skipped, secrets redacted', async () => {
    const store = memState();
    const k = store.knowledge('acme');
    const files: Record<string, string | Buffer> = {
      'docs/a.md': md(1), 'docs/b.md': `# B\n\nDeploy key: ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB\n`, 'docs/c.md': 'x'.repeat(3000), 'docs/.env.md': 'TOKEN=1',
      'docs/bin.md': Buffer.from([0x23, 0x00, 0x01]), 'docs/img.png': 'png', 'src/readme.md': '# not docs', 'docs/d.md': '# D\n\nfour',
    };
    const f = fakeHost(files);
    const spec = { host: 'gitea' as const, credential: 'gitea-docs', repo: 'acme/billing', docsPath: 'docs/' };
    let now = 1000;
    const sync = (force = false) => syncRepo({ know: k, service: 'billing', spec, host: f.host, limits: { maxFiles: 3, maxFileKb: 2 }, now: () => now, force });
    const s1 = await sync();
    expect(s1).toMatchObject({ ok: true, commit: 'c1', files: 2 });
    expect(s1.skipped).toEqual([
      { path: 'docs/.env.md', why: 'looks like a file with credentials' },
      { path: 'docs/c.md', why: 'larger than 2 KiB' },
      { path: 'docs/d.md', why: 'over the limit of 3 files' },
      { path: 'docs/bin.md', why: 'binary' },
    ]);
    expect(k.chunks({ service: 'billing' }).map((c) => c.text).join('\n')).toContain('[REDACTED:github-token]');
    expect(k.chunks({ service: 'billing' }).map((c) => c.text).join('\n')).not.toContain('ghp_');
    expect(f.calls.filter((c) => c.startsWith('read'))).toEqual(['read docs/a.md', 'read docs/b.md', 'read docs/bin.md']);
    // the same commit: one look, nothing else
    f.calls.length = 0; now += 10;
    await sync();
    expect(f.calls).toEqual(['head']);
    // a new commit: only the changed file is read; a removed one is dropped
    f.commit.v = 'c2';
    files['docs/a.md'] = md(2);
    delete files['docs/b.md'];
    f.calls.length = 0;
    const s3 = await sync();
    expect(f.calls.filter((c) => c.startsWith('read'))).toEqual(['read docs/a.md', 'read docs/bin.md', 'read docs/d.md']);
    expect(s3.files).toBe(2);
    expect(k.chunks({ service: 'billing' }).map((c) => `${c.path}@${c.commit}`)).toEqual(['docs/a.md@c2', 'docs/d.md@c2']);
    expect(k.repos('billing')[0]).toMatchObject({ repo: 'gitea:acme/billing', commit: 'c2', ok: true });
    // a host that fails keeps what was imported and says why
    const bad: DocsHost = { ...f.host, head: async () => { throw new Error('Gitea does not answer'); } };
    const s4 = await syncRepo({ know: k, service: 'billing', spec, host: bad, limits: { maxFiles: 3, maxFileKb: 2 }, now: () => now });
    expect(s4).toMatchObject({ ok: false, errors: ['Gitea does not answer'], files: 2 });
    expect(k.chunks({ service: 'billing' }).length).toBeGreaterThan(0);
  });

  it('Gitea: commit, tree and blobs with the token, only listed repositories', async () => {
    const urls: string[] = [];
    const fetchLike = async (u: string, i?: RequestInit) => {
      urls.push(u);
      expect((i?.headers as Record<string, string>).Authorization).toBe('token t0k3n');
      const body = u.includes('/commits?') ? [{ sha: 'abc' }] : u.includes('/git/trees/') ? { tree: [{ path: 'docs/a.md', type: 'blob', sha: 'b1', size: 5 }, { path: 'docs', type: 'tree', sha: 't' }], truncated: false } : { content: Buffer.from('# A\n\nhi').toString('base64') };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const h = giteaDocs({ url: 'https://git.example.org', token: 't0k3n', repositories: ['acme/*'] }, fetchLike);
    expect(await h.head('acme/billing', 'main')).toBe('abc');
    expect(await h.list('acme/billing', 'abc', 'docs/')).toEqual([{ path: 'docs/a.md', sha: 'b1', size: 5 }]);
    expect((await h.read('acme/billing', 'abc', { path: 'docs/a.md', sha: 'b1', size: 5 })).toString()).toBe('# A\n\nhi');
    expect(urls[0]).toBe('https://git.example.org/api/v1/repos/acme/billing/commits?limit=1&stat=false&files=false&verification=false&sha=main');
    await expect(h.head('other/x')).rejects.toThrow(/not in the repositories/);
  });
});
