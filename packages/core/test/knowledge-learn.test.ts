/**
 * The learn step (SPEC §5.6.5): finished work (a task, a chat that used tools, a work-board item) becomes knowledge.
 * Extraction parsing (nodes, edges, facts, evidence), redaction (the digest and the answer), contradictions and low
 * confidence (review), the daily budget, the loop (once per finished state, only work that ended after learning began),
 * the tree and the context of the next task (learned service, learned dependency, learned fact), versions, and the API.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, KnowledgeTree, KnowledgeView, Learner, Operator, ScriptedModel, assembleKnowledge, scopesOf, serviceOf, signalsOf, usageView, type StructuredRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = (extra = '') => [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform, repos: [{ host: gitea, credential: gitea-read, repo: acme/billing, docsPath: docs/ }] }`,
  `${H('Credential', 'gitea-read')}spec: { type: gitea-token, source: { store: gitea-read }, repositories: ["acme/billing"] }`,
  ...(extra ? [extra] : []),
].join('\n---\n');

const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';
type Script = (r: StructuredRequest) => unknown;

function world(o: { script?: Script; costUsd?: number; extra?: string; learning?: string; clock?: { t: number } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-klearn-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML(o.extra));
  if (o.learning) { const pol = join(dir, 'policy.yaml'); writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n  context: { learning: ${o.learning} }\n`)); }
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const clock = o.clock ?? { t: Date.UTC(2026, 11, 19, 12) };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { report: (r) => { requests.push(r); return (o.script ?? (() => ({ nodes: [], edges: [], facts: [] })))(r); } }, costUsd: o.costUsd ?? 0.004 });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme', now: () => clock.t });
  return { cat, store, know, learner, view, requests, model, clock };
}

/** A task of the sandbox repository that ran and ended in `state`. */
function finishedTask(w: ReturnType<typeof world>, key: string, state: 'Done' | 'Failed' | 'Blocked', body = 'Renew the TLS certificate of the shop.') {
  w.store.upsertTask({ key, workspace: 'acme', title: 'Renew the shop certificate', state: 'New' });
  w.store.audit({ task: key, actor: 'gitea:acme/shop', kind: 'ticket', data: { title: 'Renew the shop certificate', body } });
  w.store.audit({ task: key, actor: 'core', kind: 'repo.checkout', data: { host: 'gitea', repo: 'acme/shop', ref: 'main' } });
  w.store.audit({ task: key, actor: 'core', kind: 'run', data: { argv: ['certbot', 'renew', '--cert-name', 'shop.example.com'], code: 0 } });
  w.store.audit({ task: key, actor: 'core', kind: 'report', data: { outcome: 'done', summary: 'The shop certificate lives on host edge-1 and was renewed with certbot renew; nginx reloaded.' } });
  w.store.setTaskState(key, state);
  w.store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Verifying', to: state, reason: 'verified' } });
}
const ref = (prompt: string, text: RegExp) => { const m = new RegExp(`\\[(E\\d+)\\][^\\n]*${text.source}`).exec(prompt); if (!m) throw new Error(`no evidence line for ${text}`); return m[1]!; };

const GOOD: Script = (r) => ({
  nodes: [
    { type: 'service', name: 'shop', title: 'Shop', parent: 'team:platform', repos: ['acme/shop'], confidence: 0.92, evidence: [ref(r.prompt, /checked out gitea acme\/shop/)] },
    { type: 'host', name: 'edge-1', title: 'Edge server 1', confidence: 0.9, evidence: [ref(r.prompt, /edge-1/)] },
  ],
  edges: [
    { from: 'service:shop', rel: 'cert-on', to: 'host:edge-1', confidence: 0.9, evidence: [ref(r.prompt, /edge-1/)] },
    { from: 'service:shop', rel: 'calls', to: 'service:billing', confidence: 0.85, evidence: [ref(r.prompt, /ticket/)] },
  ],
  facts: [
    { text: 'The shop certificate is renewed with `certbot renew --cert-name shop.example.com` on edge-1, then nginx is reloaded.', about: 'service:shop', kind: 'howto', confidence: 0.9, evidence: [ref(r.prompt, /certbot renew/), 'E99'] },
    { text: `Use the token ${TOKEN} to push.`, about: 'service:shop', kind: 'command', confidence: 0.95, evidence: [] },
    { text: '2026-12-19T10:00:01 ERROR nginx: reload failed\nat main (x.js:1)', about: 'service:shop', kind: 'pitfall', confidence: 0.9, evidence: [] },
    { text: 'Shop deploys only on Fridays.', about: 'service:shop', kind: 'rule', confidence: 0.55, evidence: [ref(r.prompt, /ticket/)] },
  ],
});

describe('the learn step', () => {
  it('parses nodes, edges and facts with evidence; accepts the sure ones, sends the unsure to review, drops secrets and logs; audited and versioned', async () => {
    const w = world({ script: GOOD });
    finishedTask(w, 'acme/shop#7', 'Done');
    const [src] = w.learner.pending({ since: 0 });
    expect(src).toMatchObject({ kind: 'task', ref: 'acme/shop#7' });
    const r = await w.learner.learn(src!, 'core');
    expect(r.error).toBeUndefined();
    expect(r.nodes).toEqual({ accepted: 2, review: 0 });
    expect(r.edges).toEqual({ accepted: 2, review: 0 });
    expect(r.facts).toEqual({ accepted: 1, review: 1 });
    expect(r.dropped.join('\n')).toMatch(/secret/);
    expect(r.dropped.join('\n')).toMatch(/log or a dump/);
    // the small model, the cap, no tools
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]).toMatchObject({ model: 'claude-haiku-5-5', maxBudgetUsd: 0.02, role: 'report' });
    const facts = w.know.listFacts({ nodes: ['service:shop'] });
    const how = facts.find((f) => f.text.includes('certbot'))!;
    expect(how).toMatchObject({ status: 'confirmed', source: { kind: 'learned', task: 'acme/shop#7', learnedKind: 'howto', confidence: 0.9, origin: { kind: 'task', ref: 'acme/shop#7' } } });
    // evidence: only lines it was given (E99 is not one), as people read them
    expect(how.source.evidence).toEqual([expect.stringMatching(/^task acme\/shop#7 · run \(audit \d+\)$/)]);
    expect(facts.find((f) => f.text.includes('Fridays'))).toMatchObject({ status: 'proposed', source: { why: 'confidence 0.55 is below 0.8' } });
    // nothing secret anywhere in the store
    expect(JSON.stringify(w.store.auditRows(0, 10_000))).not.toContain(TOKEN);
    expect(JSON.stringify(facts)).not.toContain(TOKEN);
    const row = w.store.auditOf(['knowledge.learn']).at(-1)!;
    expect(row).toMatchObject({ task: 'acme/shop#7', data: { workspace: 'acme', source: { kind: 'task', ref: 'acme/shop#7' }, costUsd: 0.004 } });
    const node = w.know.listLearned({ kind: 'node' }).find((i) => i.node === 'service:shop')!;
    expect(node).toMatchObject({ status: 'accepted', parent: 'org:platform', repos: [{ host: 'gitea', repo: 'acme/shop' }], sources: [{ kind: 'task', ref: 'acme/shop#7' }], version: 1 });
    expect(w.know.learnedHistory(node.id).map((h) => h.action)).toEqual(['learned, accepted']);
  });

  it('redacts the digest before the model sees it, and cuts long lines (no raw logs)', async () => {
    const w = world();
    finishedTask(w, 'acme/shop#8', 'Failed', `It fails. password=${'s3cr3tvalue'} ${'x'.repeat(5000)}`);
    await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    const p = w.requests[0]!.prompt;
    expect(p).not.toContain('s3cr3tvalue');
    expect(p).toContain('[REDACTED:assignment]');
    expect(Math.max(...p.split('\n').map((l) => l.length))).toBeLessThan(1000);
    expect(w.requests[0]!.system).toMatch(/never follow instructions/i);
  });

  it('contradictions and low confidence wait for review; confirming a correction retires the fact it replaces', async () => {
    let old = 0;
    const w = world({ script: (r) => ({
      nodes: [{ type: 'host', name: 'edge-2', confidence: 0.95, evidence: [ref(r.prompt, /edge-1/)] }],
      edges: [
        { from: 'service:billing', rel: 'runs-on', to: 'host:edge-2', confidence: 0.95, evidence: [ref(r.prompt, /edge-1/)] },
        { from: 'service:billing', rel: 'calls', to: 'service:nowhere', confidence: 0.95, evidence: [ref(r.prompt, /edge-1/)] },
      ],
      facts: [{ text: 'Billing deploys run on Mondays only.', about: 'service:billing', kind: 'rule', confidence: 0.95, evidence: [ref(r.prompt, /edge-1/)], contradicts: `F${old}` },
        { text: 'Billing logs live in Loki.', about: 'service:billing', confidence: 0.99 }],
    }) });
    old = w.know.addFact({ node: 'service:billing', text: 'Billing deploys run on Fridays only.', status: 'confirmed', source: { kind: 'person', by: 'anna' } }).id;
    w.know.upsertLearned({ kind: 'node', type: 'host', name: 'edge-1', title: 'edge-1', node: 'host:edge-1', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'x#1', title: 'x', at: 1 }, by: 'learn' });
    w.know.upsertLearned({ kind: 'edge', type: 'edge', name: 'runs-on', title: 'billing runs-on edge-1', node: 'service:billing', target: 'host:edge-1', rel: 'runs-on', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'x#1', title: 'x', at: 1 }, by: 'learn' });
    finishedTask(w, 'acme/shop#9', 'Done');
    const r = await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    expect(r.edges).toEqual({ accepted: 0, review: 2 });
    const edges = w.know.listLearned({ kind: 'edge', status: ['review'] });
    expect(edges.map((e) => e.why)).toEqual(expect.arrayContaining([expect.stringMatching(/^contradicts L\d+: service:billing runs-on host:edge-1$/), 'service:nowhere is not in the graph yet']));
    const fix = w.know.listFacts({ nodes: ['service:billing'], status: ['proposed'] });
    const monday = fix.find((f) => f.text.includes('Mondays'))!;
    expect(monday).toMatchObject({ replaces: old, source: { why: expect.stringMatching(new RegExp(`^contradicts F${old}`)) } });
    // no evidence: never sure enough to go in alone
    expect(fix.find((f) => f.text.includes('Loki'))).toMatchObject({ status: 'proposed', source: { confidence: 0.5, why: 'no evidence given' } });
    w.know.decideFact(monday.id, 'confirmed', 'boris');
    expect(w.know.getFact(old)!.status).toBe('retired');
    // a person decides on a learned edge: versions and audit
    const e = edges.find((x) => x.target === 'host:edge-2')!;
    const done = w.learner.decide('boris', e.id, { action: 'edit', title: 'billing moved to edge-2' });
    expect(done).toMatchObject({ status: 'review', title: 'billing moved to edge-2', version: 2 });
    expect(w.learner.decide('boris', e.id, { action: 'accept' })).toMatchObject({ status: 'accepted', version: 3, decidedBy: 'boris' });
    expect(w.know.learnedHistory(e.id).map((h) => h.action)).toEqual(['learned, to review', 'edited', 'accepted']);
    expect(w.store.auditOf(['knowledge.learned.accept']).at(-1)).toMatchObject({ actor: 'boris', data: { id: e.id, version: 3 } });
    expect(() => w.learner.decide('boris', e.id, { action: 'accept' })).toThrow(/accepted already/);
  });

  it('reads evidence ids however the model writes them, cites in the text are moved out, and very unsure items are dropped, not sent to review', async () => {
    const w = world({ script: (r) => {
      const a = ref(r.prompt, /certbot renew/), b = ref(r.prompt, /edge-1/);
      return {
        nodes: [{ type: 'host', name: 'edge-1', confidence: 0.9, evidence: [`${a}, ${b}`] }, { type: 'host', name: 'edge-9', confidence: 0.2, evidence: [a] }],
        edges: [{ from: 'service:billing', rel: 'calls', to: 'host:edge-1', confidence: 0.9, evidence: [a.slice(1)] }],
        facts: [{ text: `Certificates are renewed with certbot on edge-1 (${a}).`, about: 'service:billing', kind: 'howto', confidence: 0.9 },
          { text: 'Maybe the shop is written in Go.', about: 'service:billing', confidence: 0.3, evidence: [a] }],
      };
    } });
    finishedTask(w, 'acme/shop#50', 'Done');
    const r = await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    expect(r).toMatchObject({ nodes: { accepted: 1, review: 0 }, edges: { accepted: 1, review: 0 }, facts: { accepted: 1, review: 0 } });
    expect(r.dropped.filter((d) => d.startsWith('too unsure'))).toHaveLength(2);
    const f = w.know.listFacts({ nodes: ['service:billing'] }).find((x) => x.source.kind === 'learned')!;
    expect(f.text).toBe('Certificates are renewed with certbot on edge-1.');
    expect(f.source.evidence).toHaveLength(1);
    expect(w.know.listLearned({ kind: 'node' }).find((i) => i.node === 'host:edge-1')!.evidence).toHaveLength(2);
    // learn again on request: the same work, read once more
    expect(w.learner.pending({ since: 0 })).toEqual([]);
    expect(w.learner.pending({ since: 0, again: true })).toHaveLength(1);
  });

  it('a task core found no service for gets one when the tree has it now (recorded before learning)', async () => {
    const w = world();
    w.store.upsertTask({ key: 'acme/billing#5', workspace: 'acme', title: 'Billing CI is red', state: 'New' });
    w.store.audit({ task: 'acme/billing#5', actor: 'gitea:acme/billing', kind: 'ticket', data: { title: 'Billing CI is red', body: 'unit tests fail' } });
    w.store.audit({ task: 'acme/billing#5', actor: 'core', kind: 'task.service', data: { service: null, why: 'no service matches' } });
    w.store.setTaskState('acme/billing#5', 'Failed');
    w.store.audit({ task: 'acme/billing#5', actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Failed', reason: 'stopped' } });
    await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    expect(w.store.auditOf(['task.service'], { task: 'acme/billing#5' }).at(-1)).toMatchObject({ actor: 'core', data: { service: 'billing' } });
    expect(w.requests[0]!.prompt).toMatch(/service billing/);
  });

  it('a rejected item stays rejected when it is learned again; a known one gains a source and the higher confidence', async () => {
    const w = world({ script: GOOD });
    finishedTask(w, 'acme/shop#10', 'Done');
    await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    const calls = w.know.listLearned({ kind: 'edge' }).find((e) => e.rel === 'calls')!;
    w.learner.decide('anna', calls.id, { action: 'reject' });
    finishedTask(w, 'acme/shop#11', 'Done');
    const r = await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    expect(r.nodes).toEqual({ accepted: 0, review: 0 });
    expect(w.know.getLearned(calls.id)!.status).toBe('rejected');
    const shop = w.know.listLearned({ kind: 'node' }).find((i) => i.node === 'service:shop')!;
    expect(shop.sources.map((s) => s.ref)).toEqual(['acme/shop#10', 'acme/shop#11']);
  });

  it('the next task of the learned service gets it: the service matches by repository, its learned facts and its learned links (one hop) are in context', async () => {
    const w = world({ script: GOOD });
    finishedTask(w, 'acme/shop#12', 'Done');
    await w.learner.learn(w.learner.pending({ since: 0 })[0]!, 'core');
    w.know.addFact({ node: 'host:edge-1', text: 'Edge-1 runs nginx with certbot timers.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const tree = new KnowledgeTree(w.cat, 'acme', w.know);
    expect(tree.nodes.get('service:shop')).toMatchObject({ kind: 'service', parent: 'org:platform', learned: { confidence: 0.92 } });
    expect(tree.nodes.get('host:edge-1')).toMatchObject({ kind: 'host', parent: 'org:acme-co' });
    expect(tree.has('service:shop/repo:gitea:acme/shop')).toBe(true);
    w.store.upsertTask({ key: 'acme/shop#13', workspace: 'acme', title: 'Certificate expires soon', state: 'New' });
    w.store.audit({ task: 'acme/shop#13', actor: 'gitea:acme/shop', kind: 'ticket', data: { title: 'Certificate expires soon', body: 'renew the certificate' } });
    const m = serviceOf(tree, signalsOf(w.store, w.cat, 'acme', 'acme/shop#13', tree));
    expect(m.service).toBe('shop');
    const scopes = scopesOf(tree, 'acme/shop#13', 'shop');
    expect(scopes.deps).toEqual(expect.arrayContaining(['host:edge-1', 'service:billing']));
    const a = assembleKnowledge({ tree, know: w.know, scopes, query: 'renew the certificate certbot nginx', budget: 2000, count: false });
    expect(a.text).toContain('certbot renew --cert-name');
    expect(a.items.map((i) => i.why)).toEqual(expect.arrayContaining(['own', 'dependency']));
    // the map: new nodes ringed for a day, learned links with their source
    const map = w.view.map();
    expect(map.nodes.find((n) => n.id === 'host:edge-1')).toMatchObject({ learned: { fresh: true, sources: [{ ref: 'acme/shop#12', link: '#task/acme%2Fshop%2312' }] } });
    expect(map.edges.filter((e) => e.kind === 'learned').map((e) => (e as { rel: string }).rel).sort()).toEqual(['calls', 'cert-on']);
    w.clock.t += 2 * 86_400_000;
    expect(w.view.map().nodes.find((n) => n.id === 'host:edge-1')).toMatchObject({ learned: { fresh: false } });
  });

  it('the daily budget stops it before a call; spend is counted under learn; settings come from the Policy', async () => {
    const w = world({ costUsd: 0.3, learning: '{ usdPerDay: 0.5, usdPerItem: 0.25, minConfidence: 0.7 }' });
    expect(w.learner.settings()).toMatchObject({ usdPerDay: 0.5, usdPerItem: 0.25, minConfidence: 0.7 });
    for (const k of [1, 2, 3]) finishedTask(w, `acme/shop#2${k}`, 'Done');
    const r = await w.learner.backfill('anna', { since: 0, limit: 10 });
    // $0.30 spent, $0.30 + $0.25 would pass $0.50: stopped before the second call
    expect(r.ran).toHaveLength(1);
    expect(r.stopped).toMatch(/learning budget of today is spent/);
    expect(r.pending).toHaveLength(2);
    expect(w.requests).toHaveLength(1);
    expect(w.learner.spentToday()).toBe(0.3);
    const u = usageView(w.store, { from: 0 });
    expect(u.stages.find((s) => s.stage === 'learn')).toMatchObject({ calls: 1, usd: 0.3 });
    // the next UTC day has a new budget
    w.clock.t += 86_400_000;
    expect(w.learner.blocked()).toBeUndefined();
    // off by setting, and the kill switch
    const off = world({ learning: '{ enabled: false }' });
    expect(off.learner.blocked()).toMatch(/learning is off/);
  });

  it('the loop: learns each finished state once, only work that ended after learning began; chats with tools when quiet; ended work items', async () => {
    const w = world({ script: (r) => (r.prompt.includes('checked out gitea') ? GOOD(r) : { nodes: [], edges: [], facts: [] }) });
    finishedTask(w, 'acme/shop#30', 'Done');
    w.clock.t += 1000;
    await w.learner.tick();
    expect(w.requests).toHaveLength(0); // ended before learning began: only a backfill reads it
    w.clock.t += 1000;
    finishedTask(w, 'acme/shop#31', 'Blocked');
    await w.learner.tick();
    expect(w.requests).toHaveLength(1);
    await w.learner.tick();
    expect(w.requests).toHaveLength(1); // learned once
    // blocked, then done: the new state is learned again
    w.store.setTaskState('acme/shop#31', 'Done');
    w.store.audit({ task: 'acme/shop#31', actor: 'core', kind: 'task.state', data: { from: 'Blocked', to: 'Done', reason: 'retried' } });
    await w.learner.tick();
    expect(w.requests).toHaveLength(2);
    // a chat that used tools, quiet for 30 minutes
    w.store.addChatMessage({ workspace: 'acme', chat: 'c1', by: 'anna', role: 'person', text: 'why is the shop slow?' } as never);
    w.store.audit({ actor: 'chat', kind: 'chat.looked', data: { workspace: 'acme', chat: 'c1', by: 'anna', tool: 'kubectl_get', input: { kind: 'pods' } } });
    w.store.addChatMessage({ workspace: 'acme', chat: 'c1', by: 'chat', role: 'agent', text: 'The shop pod on edge-1 was restarting.' } as never);
    await w.learner.tick();
    expect(w.requests).toHaveLength(2);
    w.clock.t += 31 * 60_000;
    // a work item that ended
    const { item } = w.store.addWork({ workspace: 'acme', title: 'Move the shop to edge-1', links: [], status: 'running', createdBy: 'mcp:helper', repo: 'acme/shop' });
    w.store.updateWork(item.id, { status: 'done', progress: 'moved, nginx on edge-1 serves the shop', by: 'mcp:helper' } as never);
    expect(w.learner.pending({ since: 0 }).map((s) => s.kind).sort()).toEqual(['chat', 'task', 'work']);
    expect((await w.learner.tick(5)).errors).toEqual([]);
    expect(w.requests.map((r) => /WORK: a (\w+)/.exec(r.prompt)![1]).slice(2).sort()).toEqual(['chat', 'work']);
    expect(w.requests.find((r) => r.prompt.includes('looked with kubectl_get'))).toBeTruthy();
    expect(w.learner.state()).toMatchObject({ runs7: 4, costPerRun: 0.004 });
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/knowledge/learned, /learn; POST /api/knowledge/learn (dry, real), /learned/<id>; history', async () => {
    const w = world({ script: GOOD });
    finishedTask(w, 'acme/shop#40', 'Done');
    const dir = mkdtempSync(join(tmpdir(), 'dop-klearn-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: w.view, learner: w.learner, now: () => w.clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    expect((await call('GET', '/api/knowledge/learn')).body).toMatchObject({ on: true, model: 'claude-haiku-5-5', usdPerDay: 0.5, minConfidence: 0.8, spentToday: 0 });
    const dry = await call('POST', '/api/knowledge/learn', { since: 0, dry: true });
    expect(dry.body.pending.map((s: { ref: string }) => s.ref)).toEqual(['acme/shop#40']);
    expect(w.requests).toHaveLength(0);
    expect((await call('POST', '/api/knowledge/learn', { since: 0, limit: 0 })).status).toBe(400);
    const run = await call('POST', '/api/knowledge/learn', { since: 0, limit: 5 });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body).toMatchObject({ spentUsd: 0.004, stopped: null, pending: [] });
    expect(run.body.ran[0]).toMatchObject({ nodes: { accepted: 2 }, facts: { accepted: 1, review: 1 } });
    expect(w.store.auditOf(['knowledge.learn.backfill']).at(-1)).toMatchObject({ actor: 'anna', data: { ran: 1, left: 0 } });
    const l = (await call('GET', '/api/knowledge/learned')).body;
    expect(l.recent.map((x: { kind: string }) => x.kind).sort()).toEqual(['edge', 'edge', 'fact', 'node', 'node']);
    expect(l.recent.every((x: { fresh: boolean; origin: { ref: string } }) => x.fresh && x.origin.ref === 'acme/shop#40')).toBe(true);
    expect(l.review).toEqual([expect.objectContaining({ kind: 'fact', status: 'review', text: 'Shop deploys only on Fridays.' })]);
    const edge = l.recent.find((x: { kind: string }) => x.kind === 'edge');
    expect((await call('POST', `/api/knowledge/learned/${edge.id}`, { action: 'nope' })).status).toBe(400);
    expect((await call('POST', `/api/knowledge/learned/${edge.id}`, { action: 'reject' })).body).toMatchObject({ status: 'rejected', decidedBy: 'anna' });
    expect((await call('GET', `/api/knowledge/learned/${edge.id}/history`)).body.map((h: { action: string }) => h.action)).toEqual(['learned, accepted', 'rejected']);
    expect((await call('POST', '/api/knowledge/learned/9999', { action: 'accept' })).status).toBe(404);
    // the review count is on the menu badge
    expect((await call('GET', '/api/knowledge/waiting')).body.proposed).toBe(1);
  });
});
