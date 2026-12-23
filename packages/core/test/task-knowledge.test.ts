/**
 * What a task needs to know (SPEC §5.6.13): search_knowledge scoped and capped, the Before I start check, answers as
 * confirmed facts (and undo), ask_person mid-step, fetch_doc only through core from the allow-list, gaps per node.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  KnowledgeTree, Operator, ScriptedModel, Watcher, checkDocUrl, clearDocCache, cleanHtml, docTool, fetchDoc, getAsk, knowledgeGaps, knowledgeTools, makeRedactor,
  needsOf, privateAddress, resolveNeeds, scopesOf, siteCovers, type AgentTool, type DocGet, type Runner,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, match: { projects: [PAY] } }`,
  `${H('Service', 'shop')}spec: { title: Shop, team: payments, match: { projects: [SHOP] } }`,
  `${H('Playbook', 'p-needs')}spec:
  title: Change billing
  providers: []
  agent: terraform-specialist
  inputs: [{ name: repo, required: false }]
  needs: [owner, deploy-method, repo, { name: freeze, label: Freeze, question: "Is there a freeze this week?", search: "freeze", on: team }]
  steps:
    - { id: look, do: "look around", tier: R }
    - { id: write, do: "write the change", tier: W0 }`,
  `${H('Playbook', 'p-ro')}spec:
  title: Look first
  providers: []
  agent: terraform-specialist
  needs: [owner]
  preflight: read-only
  steps:
    - { id: look, do: "look around", tier: R }
    - { id: write, do: "write the change", tier: W0 }`,
].join('\n---\n');

function catalogue(docSites?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tk-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'tree.yaml'), TREE);
  if (docSites) {
    const p = join(dir, 'policy.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('  wip: 3\n', `  wip: 3\n  knowledge: { docSites: [${docSites.join(', ')}], fetchCalls: 2, searchCalls: 2 }\n`));
  }
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return cat;
}

const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
const run = (tools: AgentTool[], name: string, input: Record<string, string>) => tools.find((t) => t.name === name)!.run(input, new AbortController().signal);

function setup(o: { playbook?: string; agent?: (req: { prompt: string; tools: { name: string }[] }) => { calls: { tool: string; input: Record<string, string> }[]; text: string }; docSites?: string[]; docGet?: DocGet } = {}) {
  const cat = catalogue(o.docSites);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const prompts: string[] = [];
  const offered: string[][] = [];
  const model = new ScriptedModel({
    structured: {
      triage: () => ({ summary: 's', playbook: o.playbook ?? 'p-needs', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/billing' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: '' })), risks: [], rollback: 'r' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => { prompts.push(req.prompt); offered.push(req.tools.map((t) => t.name)); return o.agent ? o.agent(req) : { calls: [], text: 'ok' }; },
  });
  const watcher = new Watcher({ store, deps: { fetch: async () => new Response('') }, notify: () => undefined, workspace: 'acme' });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 't', knowledge: know, watcher, ...(o.docGet ? { docGet: o.docGet } : {}) });
  return { cat, store, know, op, watcher, prompts, offered };
}

describe('search_knowledge for a task agent', () => {
  it('its service first, then the company; nothing of another service; capped per task; $0 in the Activity', async () => {
    const cat = catalogue();
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    const tree = new KnowledgeTree(cat, 'acme', k);
    k.addFact({ node: 'org:acme-co', text: 'Restarts at Acme are announced in #ops first.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    k.addFact({ node: 'service:billing', text: 'Billing restarts: the api first, then the workers.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    k.addFact({ node: 'service:shop', text: 'Shop restarts never on Fridays.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const audit: { kind: string; data: Record<string, unknown> }[] = [];
    let used = 0;
    const tools = knowledgeTools({ tree, know: k, scopes: scopesOf(tree, 'PAY-1', 'billing'), task: 'PAY-1', step: 's', agent: 'a', redact: makeRedactor(), cap: 2, used: () => used,
      audit: (kind, data) => { audit.push({ kind, data: data as Record<string, unknown> }); if (kind === 'knowledge.search') used++; } });
    const r = await run(tools, 'search_knowledge', { query: 'restarts' });
    expect(r.text.indexOf('api first')).toBeGreaterThanOrEqual(0);
    expect(r.text.indexOf('api first')).toBeLessThan(r.text.indexOf('announced in #ops'));
    expect(r.text).not.toContain('Fridays');
    expect(audit[0]).toMatchObject({ kind: 'knowledge.search', data: { costUsd: 0 } });
    expect((audit[0]!.data.hits as string[])[0]).toMatch(/^F\d+$/);
    await run(tools, 'search_knowledge', { query: 'restarts' });
    const third = await run(tools, 'search_knowledge', { query: 'restarts' });
    expect(third).toMatchObject({ isError: true });
    expect(third.text).toMatch(/cap is 2/);
  });
});

describe('fetch_doc: through core, only the allowed doc sites', () => {
  beforeEach(() => clearDocCache());
  const sites = ['kubernetes.io', 'cloud.google.com/docs'];

  it('refuses every URL outside the allow-list or with metacharacters, before any request', async () => {
    const bad = [
      'http://kubernetes.io/docs/', 'https://kubernetes.io:8443/docs', 'https://u:p@kubernetes.io/', 'https://10.0.0.1/docs', 'https://[::1]/',
      'https://kubernetes.io/docs;rm -rf', 'https://kubernetes.io/$(id)', 'https://kubernetes.io/`id`', 'https://kubernetes.io/a b', 'https://kubernetes.io/a|b',
      'https://kubernetes.io/a&b', "https://kubernetes.io/a'b", 'https://kubernetes.io/{x}', 'https://kubernetes.io/a\\b', 'https://kubernetes.io/%2e%2e/x', 'https://kubernetes.io/docs/../x',
      'https://cloud.google.com/docsx/run', 'https://cloud.google.com/run', 'https://evil.com/kubernetes.io', 'https://kubernetes.io.evil.com/', 'file:///etc/passwd', 'not a url',
    ];
    let calls = 0;
    const get: DocGet = async () => { calls++; return { status: 200, type: 'text/html', body: Buffer.from('x') }; };
    for (const u of bad) {
      expect('refused' in checkDocUrl(u, sites), u).toBe(true);
      await expect(fetchDoc(u, { sites, get })).rejects.toThrow();
    }
    expect(calls).toBe(0);
    expect('url' in checkDocUrl('https://kubernetes.io/docs/concepts/', sites)).toBe(true);
    expect('url' in checkDocUrl('https://www.kubernetes.io/docs/', sites)).toBe(true);
    expect('url' in checkDocUrl('https://cloud.google.com/docs/run?hl=en', sites)).toBe(true);
    expect(siteCovers('cloud.google.com/docs', 'cloud.google.com', '/docs')).toBe(true);
    expect('refused' in checkDocUrl('https://kubernetes.io/', [])).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) expect(privateAddress(ip), ip).toBe(true);
    expect(privateAddress('151.101.1.1')).toBe(false);
  });

  it('a redirect off the list ends it; text only; cleaned, cut and cached; capped per task; logged', async () => {
    const seen: string[] = [];
    const pages: Record<string, { status: number; location?: string; type?: string; body?: string }> = {
      'https://kubernetes.io/docs/a': { status: 301, location: 'https://evil.example/x' },
      'https://kubernetes.io/docs/b': { status: 302, location: '/docs/c' },
      'https://kubernetes.io/docs/c': { status: 200, type: 'text/html; charset=utf-8', body: '<html><title>Pods</title><script>steal()</script><nav>menu</nav><main><h1>Pods</h1><p>A Pod is &lt;the&gt; smallest unit.</p>' + '<p>more text</p>'.repeat(200) + '</main></html>' },
      'https://kubernetes.io/docs/bin': { status: 200, type: 'application/octet-stream', body: 'x' },
    };
    const get: DocGet = async (u) => { seen.push(u.href); const p = pages[u.href] ?? { status: 404 }; return { status: p.status, ...(p.location ? { location: p.location } : {}), ...(p.type ? { type: p.type } : {}), body: Buffer.from(p.body ?? '') }; };
    await expect(fetchDoc('https://kubernetes.io/docs/a', { sites, get })).rejects.toThrow(/redirected to https:\/\/evil.example\/x/);
    expect(seen).not.toContain('https://evil.example/x');
    await expect(fetchDoc('https://kubernetes.io/docs/bin', { sites, get })).rejects.toThrow(/not a page of text/);
    const d = await fetchDoc('https://kubernetes.io/docs/b', { sites, get, maxChars: 1000 });
    expect(d).toMatchObject({ title: 'Pods', cut: true, cached: false });
    expect(d.text).toContain('# Pods');
    expect(d.text).toContain('A Pod is <the> smallest unit.');
    expect(d.text).not.toMatch(/steal|menu/);
    expect(d.text.length).toBe(1000);
    const n = seen.length;
    expect((await fetchDoc('https://kubernetes.io/docs/b', { sites, get })).cached).toBe(true);
    expect(seen.length).toBe(n);
    expect(cleanHtml('<p>a&amp;b&#33;</p>').text).toBe('a&b!');
    const audit: string[] = [];
    let used = 0;
    const tool = docTool({ sites, cap: 1, maxChars: 500, step: 's', redact: makeRedactor(), used: () => used, get, audit: (k) => { audit.push(k); if (k === 'docs.fetched') used++; } });
    expect((await tool.run({ url: 'https://kubernetes.io/docs/b' }, new AbortController().signal)).text).toContain('Pods');
    expect((await tool.run({ url: 'https://kubernetes.io/docs/b' }, new AbortController().signal)).text).toMatch(/cap is 1/);
    expect(audit).toEqual(['docs.fetched', 'docs.refused']);
  });

  it('offered to the task agent only when the Policy allows doc sites; the page comes through core', async () => {
    const without = setup({ playbook: 'p-ro' });
    without.know.addFact({ node: 'service:billing', text: 'Owner: the payments team (dana).', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    without.op.intake({ key: 'PAY-1', title: 'billing change' }, 'jira:platform-jira');
    await without.op.run('PAY-1');
    expect(without.offered[0]).not.toContain('fetch_doc');
    expect(without.offered[0]).toEqual(expect.arrayContaining(['search_knowledge', 'ask_person']));
    const get: DocGet = async () => ({ status: 200, type: 'text/plain', body: Buffer.from('kubectl rollout undo goes back one revision') });
    const w = setup({ playbook: 'p-ro', docSites: ['kubernetes.io'], docGet: get, agent: (req) => (req.tools.some((t) => t.name === 'fetch_doc') ? { calls: [{ tool: 'fetch_doc', input: { url: 'https://kubernetes.io/docs/reference/kubectl/' } }, { tool: 'fetch_doc', input: { url: 'https://example.org/' } }], text: 'read' } : { calls: [], text: 'ok' }) });
    w.know.addFact({ node: 'service:billing', text: 'Owner: the payments team (dana).', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    w.op.intake({ key: 'PAY-2', title: 'billing change' }, 'jira:platform-jira');
    await w.op.run('PAY-2');
    expect(w.offered[0]).toContain('fetch_doc');
    expect(w.store.auditOf(['docs.fetched'], { task: 'PAY-2' })[0]!.data).toMatchObject({ url: 'https://kubernetes.io/docs/reference/kubectl/', cached: false });
    expect(w.store.auditOf(['docs.refused'], { task: 'PAY-2' })[0]!.data).toMatchObject({ why: expect.stringMatching(/not on the allowed doc sites/) });
  });
});

describe('Before I start: needs resolved from the knowledge, the rest asked once', () => {
  it('resolveNeeds: an input, a fact the search finds, the rest missing with the node its answer goes to', () => {
    const cat = catalogue();
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    k.addFact({ node: 'service:billing', text: 'Billing is deployed by the Argo CD app billing-prod.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    k.addFact({ node: 'service:shop', text: 'The owner of shop is Ben.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const tree = new KnowledgeTree(cat, 'acme', k);
    const pb = cat.find('Playbook', 'p-needs', 'acme')!.resource as { spec: Parameters<typeof needsOf>[0] };
    const r = resolveNeeds({ needs: needsOf(pb.spec), know: k, tree, scopes: scopesOf(tree, 'PAY-1', 'billing'), inputs: new Map([['repo', 'acme/billing']]) });
    expect(r.resolved.map((x) => [x.need, x.how])).toEqual([['deploy-method', 'fact'], ['repo', 'input']]);
    expect(r.missing.map((x) => [x.need, x.node])).toEqual([['owner', 'service:billing'], ['freeze', 'org:payments']]);
  });

  it('the task waits for ONE ask; the answers become confirmed facts under the person; the next task does not ask again; undo archives', async () => {
    const s = setup();
    s.know.addFact({ node: 'service:billing', text: 'Billing is deployed by the Argo CD app billing-prod.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    s.op.intake({ key: 'PAY-1', title: 'billing change' }, 'jira:platform-jira');
    const out = await s.op.run('PAY-1');
    expect(out).toMatchObject({ state: 'Waiting', step: 'look', what: 'answer' });
    expect(s.prompts).toHaveLength(0);                       // no step started, no model call of a step
    const asks = s.op.asks({ task: 'PAY-1' });
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ kind: 'preflight', status: 'open', mode: 'wait' });
    expect(asks[0]!.questions.map((q) => q.id)).toEqual(['owner', 'freeze']);
    expect(asks[0]!.resolved!.map((x) => x.need)).toEqual(['deploy-method', 'repo']);
    // another pass asks nothing new
    expect(await s.op.run('PAY-1')).toMatchObject({ state: 'Waiting' });
    expect(s.op.asks({ task: 'PAY-1' })).toHaveLength(1);
    // a seat never answers; an empty answer is refused
    await expect(s.op.answer(asks[0]!.id, 'mcp:bot', { answers: { owner: 'x' } })).rejects.toThrow(/may not answer/);
    await expect(s.op.answer(asks[0]!.id, 'anna', { answers: {} })).rejects.toThrow(/at least one/);
    const a = await s.op.answer(asks[0]!.id, 'anna', { answers: { owner: 'Dana of payments', freeze: 'No freeze until Friday' }, save: { freeze: false } });
    expect(a.status).toBe('answered');
    const own = a.answers!.find((x) => x.q === 'owner')!;
    expect(own).toMatchObject({ node: 'service:billing', where: 'Billing API' });
    expect(s.know.getFact(own.fact!)).toMatchObject({ status: 'confirmed', text: 'Owner: Dana of payments', by: 'anna', source: { kind: 'person', by: 'anna', task: 'PAY-1', note: 'need:owner' } });
    expect(a.answers!.find((x) => x.q === 'freeze')).toMatchObject({ why: expect.stringMatching(/unticked/) });
    expect(s.watcher && s.store.listWatches({ task: 'PAY-1' })[0]!.status).toBe('fired');
    await expect(s.op.answer(asks[0]!.id, 'anna', { answers: { owner: 'again' } })).rejects.toThrow(/answered already/);
    // the step runs now and gets the answers
    const done = await s.op.run('PAY-1');
    expect(done.state).toBe('Done');
    expect(s.prompts[0]).toContain('What people answered');
    expect(s.prompts[0]).toContain('Dana of payments');
    expect(s.prompts[0]).not.toContain('You asked to wait');
    // the next task of the service: owner is known now (the saved fact), only the unsaved one is asked
    s.op.intake({ key: 'PAY-2', title: 'another billing change' }, 'jira:platform-jira');
    await s.op.run('PAY-2');
    expect(s.op.asks({ task: 'PAY-2' })[0]!.questions.map((q) => q.id)).toEqual(['freeze']);
    // undo: the fact is archived, the ask shows it
    const u = s.op.undoAnswerFact(asks[0]!.id, own.fact!, 'anna');
    expect(u.answers!.find((x) => x.q === 'owner')!.undone).toBe(true);
    expect(s.know.getFact(own.fact!)!.status).toBe('retired');
    expect(() => s.op.undoAnswerFact(asks[0]!.id, own.fact!, 'anna')).toThrow(/already/);
    // gaps: billing was asked about once (answered), the team twice (open once)
    const g = knowledgeGaps(s.store, new KnowledgeTree(s.cat, 'acme', s.know));
    expect(g.nodes.find((x) => x.node === 'service:billing')).toMatchObject({ asked: 1, open: 0, where: 'Billing API' });
    expect(g.nodes.find((x) => x.node === 'org:payments')).toMatchObject({ asked: 2, open: 1 });
    expect(g).toMatchObject({ total: 3, open: 1 });
  });

  it('read-only: the R steps run while the ask waits; the first other step waits', async () => {
    const s = setup({ playbook: 'p-ro' });
    s.op.intake({ key: 'PAY-3', title: 'billing change' }, 'jira:platform-jira');
    const out = await s.op.run('PAY-3');
    expect(out).toMatchObject({ state: 'Waiting', step: 'write', what: 'answer' });
    expect(s.store.getSteps('PAY-3').find((x) => x.step === 'look')!.state).toBe('done');
    const a = s.op.asks({ task: 'PAY-3' })[0]!;
    expect(a.mode).toBe('read-only');
    await s.op.answer(a.id, 'anna', { answers: { owner: 'Dana' } });
    expect((await s.op.run('PAY-3')).state).toBe('Done');
  });
});

describe('ask_person mid-step', () => {
  it('the step sleeps on the answer, is woken with it; capped per task; never a secret', async () => {
    let n = 0;
    const s = setup({ playbook: 'p-ro', agent: (req) => {
      n++;
      if (n === 1) return { calls: [{ tool: 'ask_person', input: { questions: '1. Which namespace runs billing?\n2. May I restart it at noon?' } }], text: 'asking' };
      return { calls: [], text: req.prompt.includes('billing-ns') ? 'got it' : 'no answer seen' };
    } });
    s.know.addFact({ node: 'service:billing', text: 'Owner: the payments team (dana).', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    s.op.intake({ key: 'PAY-4', title: 'billing change' }, 'jira:platform-jira');
    const out = await s.op.run('PAY-4');
    expect(out).toMatchObject({ state: 'Waiting', step: 'look', what: 'answer' });
    const a = s.op.asks({ task: 'PAY-4' })[0]!;
    expect(a).toMatchObject({ kind: 'step', step: 'look', by: 'task-agent' });
    expect(a.questions.map((q) => q.text)).toEqual(['Which namespace runs billing?', 'May I restart it at noon?']);
    await s.op.answer(a.id, 'ben', { answers: { q1: 'billing-ns' } });
    expect(getAsk(s.store, a.id)!.answers![0]!.fact).toBeGreaterThan(0);
    expect(s.know.getFact(getAsk(s.store, a.id)!.answers![0]!.fact!)!.text).toBe('Which namespace runs billing: billing-ns');
    const done = await s.op.run('PAY-4');
    expect(done.state).toBe('Done');
    expect(s.prompts[1]).toMatch(/You asked the team \(question \d+\)\. They answered/);
    expect(s.prompts[1]).toContain('billing-ns');
    // the tool's own checks
    const tree = new KnowledgeTree(s.cat, 'acme', s.know);
    const { askTool } = await import('../src/task-knowledge.js');
    const t = askTool({ store: s.store, tree, scopes: scopesOf(tree, 'PAY-4', 'billing'), task: 'PAY-4', step: 'look', cap: 1, redact: makeRedactor(), wait: () => ({ id: 0 }) });
    expect((await t.run({ questions: 'again?' }, new AbortController().signal)).text).toMatch(/cap is 1/);
    const t2 = askTool({ store: s.store, tree, scopes: scopesOf(tree, 'PAY-9', 'billing'), task: 'PAY-9', step: 'look', cap: 3, redact: makeRedactor(), wait: () => ({ id: 0 }) });
    expect((await t2.run({ questions: 'Is ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB the token?' }, new AbortController().signal)).text).toMatch(/secret/);
    expect((await t2.run({ questions: 'a\nb\nc\nd\ne\nf' }, new AbortController().signal)).text).toMatch(/at most 5/);
  });
});
