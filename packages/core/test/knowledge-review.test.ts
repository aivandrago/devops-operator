/**
 * Review help (SPEC §5.6.6): drafts for what waits (parsing, evidence, "needs you"), possible duplicates (by code and by
 * the model, grouping, distinct pairs, only changed parts asked again), merge / keep one / undo, many at once, the API.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, DEDUPE_SYSTEM, KnowledgeView, Learner, Operator, Reviewer, ScriptedModel, parseDraft, parseGroups, usageView, wordDiff, type StructuredRequest } from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform }`,
  `${H('Service', 'edge')}spec: { title: Server edge, team: platform }`,
].join('\n---\n');
const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';

type Script = (r: StructuredRequest) => unknown;
function world(o: { draft?: Script; dedupe?: Script; costUsd?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kreview-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const clock = { t: Date.UTC(2026, 11, 19, 12) };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({
    structured: { report: (r) => { requests.push(r); return r.system === DEDUPE_SYSTEM ? (o.dedupe ?? (() => ({ groups: [] })))(r) : (o.draft ?? (() => ({ verdict: 'edit', why: '', fields: [] })))(r); } },
    costUsd: o.costUsd ?? 0.003,
  });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const fact = (text: string, node = 'service:billing', status: 'proposed' | 'confirmed' = 'proposed', kind: 'agent' | 'import' | 'person' | 'learned' = 'agent', extra: Record<string, unknown> = {}) =>
    know.addFact({ node, text, status, source: { kind, by: kind === 'person' ? 'anna' : 'core', ...extra } as never });
  return { cat, store, know, learner, reviewer, requests, clock, fact };
}
const ev = (prompt: string, text: RegExp) => { const m = new RegExp(`\\[(E\\d+)\\][^\\n]*${text.source}`).exec(prompt); if (!m) throw new Error(`no evidence for ${text}`); return m[1]!; };

describe('review help: drafts', () => {
  const redact = makeRedactor();
  const base = { want: ['text', 'where'] as ('text' | 'where')[], labels: new Map([['E1', 'task acme/billing#5 · run (audit 7)'], ['E2', 'fact F3 (Billing API)']]), redact, nodes: new Set(['service:billing', 'org:platform']), teams: new Set(['org:platform']) };

  it('parses a draft: evidence ids in any form, a blank filled from nothing stays "needs you", a bad node or a secret is not taken', () => {
    const blank = { ...base, original: { text: 'Deploys go through [to fill: the pipeline].', where: 'service:billing' }, blanks: ['the pipeline'] };
    const ok = parseDraft({ verdict: 'accept', why: 'shown by the run', fields: [{ name: 'text', found: true, value: 'Deploys go through the deploy job of Gitea CI.', evidence: ['E1, e2'], hint: '' }, { name: 'where', found: true, value: 'service:billing', evidence: '1' as never, hint: '' }] }, blank);
    expect(ok.verdict).toBe('accept');
    expect(ok.fields[0]).toEqual({ name: 'text', value: 'Deploys go through the deploy job of Gitea CI.', status: 'filled', sources: ['task acme/billing#5 · run (audit 7)', 'fact F3 (Billing API)'] });
    expect(ok.fields[1]).toMatchObject({ name: 'where', status: 'filled', sources: ['task acme/billing#5 · run (audit 7)'] });
    // filled without evidence: needs you, with the blank as the hint; the verdict cannot be accept then
    const none = parseDraft({ verdict: 'accept', fields: [{ name: 'text', found: true, value: 'Deploys go through Jenkins.', evidence: [], hint: '' }] }, blank);
    expect(none.fields[0]).toMatchObject({ status: 'needs-you', hint: 'add the pipeline', value: '' });
    expect(none.verdict).toBe('edit');
    // not found: the model's hint
    expect(parseDraft({ fields: [{ name: 'text', found: false, value: '', evidence: [], hint: 'name the CI system' }] }, blank).fields[0]).toMatchObject({ status: 'needs-you', hint: 'name the CI system' });
    // a secret, a node that is not one: the original stays
    const plain = { ...base, original: { text: 'Billing deploys on Mondays.', where: 'service:billing' }, blanks: [] };
    const bad = parseDraft({ verdict: 'accept', fields: [{ name: 'text', found: true, value: `Push with ${TOKEN}.`, evidence: ['E1'], hint: '' }, { name: 'where', found: true, value: 'service:nope', evidence: ['E1'], hint: '' }] }, plain);
    expect(bad.fields[0]).toMatchObject({ status: 'needs-you', value: 'Billing deploys on Mondays.', hint: expect.stringMatching(/secret/) });
    expect(bad.fields[1]).toMatchObject({ status: 'filled', value: 'service:billing', hint: expect.stringMatching(/not a node/) });
    // a rewording of the item itself needs no evidence
    expect(parseDraft({ verdict: 'accept', fields: [{ name: 'text', found: true, value: 'Billing deploys only on Mondays.', evidence: [], hint: '' }] }, plain).fields[0]).toMatchObject({ status: 'filled', value: 'Billing deploys only on Mondays.' });
  });

  it('Fill all drafts every waiting item in the background within its budget (stage learn in Spend); Accept takes the draft; a blank left stops Accept', async () => {
    const w = world({
      draft: (r) => (/ITEM: fact F1/.test(r.prompt)
        ? { verdict: 'edit', why: 'the pipeline is not named anywhere', fields: [{ name: 'text', found: false, value: '', evidence: [], hint: 'name the pipeline' }, { name: 'where', found: true, value: 'service:billing', evidence: [], hint: '' }] }
        : { verdict: 'accept', why: 'a lasting rule', fields: [{ name: 'text', found: true, value: 'Billing deploys run on Mondays only.', evidence: [ev(r.prompt, /freeze/)], hint: '' }, { name: 'where', found: true, value: 'service:billing', evidence: [], hint: '' }] }),
    });
    const starter = w.fact('Deploys go through [to fill: the pipeline every team uses].', 'org:acme-co', 'proposed', 'import');
    w.fact('A deploy freeze keeps billing deploys to Mondays.', 'service:billing', 'confirmed', 'person');
    const agent = w.fact('billing deploys mondays', 'service:billing');
    const run = w.reviewer.fill('anna');
    expect(run).toMatchObject({ total: 2, running: true });
    await w.reviewer.settle();
    const v = w.reviewer.view();
    expect(v.fill).toMatchObject({ drafted: 2, running: false });
    const d1 = v.items.find((x) => x.ref === `F${starter.id}`)!.draft!;
    expect(d1.fields[0]).toMatchObject({ status: 'needs-you', hint: 'name the pipeline' });
    const d2 = v.items.find((x) => x.ref === `F${agent.id}`)!.draft!;
    expect(d2).toMatchObject({ verdict: 'accept', fields: [{ value: 'Billing deploys run on Mondays only.', status: 'filled', sources: [expect.stringMatching(/^fact F\d+/)] }, { value: 'service:billing' }] });
    expect(d2.sources[0]!.label).toMatch(/^fact F/);
    // the learn step's small model and cap; the spend is stage "learn"
    expect(w.requests.every((r) => r.model === 'claude-haiku-5-5' && r.maxBudgetUsd === 0.02)).toBe(true);
    expect(usageView(w.store, { days: 1 }).stages.find((s) => s.stage === 'learn')!.calls).toBe(w.requests.length);
    expect(w.store.auditOf(['knowledge.review.fill']).at(-1)!.data).toMatchObject({ drafted: 2 });
    // Accept: the draft's text goes in, confirmed; the draft is gone
    w.reviewer.decide('anna', `F${agent.id}`, { action: 'accept' });
    expect(w.know.getFact(agent.id)).toMatchObject({ status: 'confirmed', text: 'Billing deploys run on Mondays only.' });
    expect(w.know.getDraft(`F${agent.id}`)).toBeUndefined();
    expect(w.know.history(agent.id).map((h) => h.action)).toEqual(['proposed', 'edited', 'confirmed']);
    // a blank that is still there: refused; the person's own value: taken
    expect(() => w.reviewer.decide('anna', `F${starter.id}`, { action: 'accept' })).toThrow(/to fill/);
    w.reviewer.decide('anna', `F${starter.id}`, { action: 'accept', fields: { text: 'Deploys go through Gitea Actions.' } });
    expect(w.know.getFact(starter.id)).toMatchObject({ status: 'confirmed', text: 'Deploys go through Gitea Actions.' });
    // nothing waits: Fill all has nothing to do
    expect(w.reviewer.fill('anna')).toMatchObject({ total: 0 });
  });

  it('a run stops at its budget, and the kill switch stops drafts', async () => {
    const w = world({ costUsd: 0.02 });
    for (let i = 0; i < 14; i++) w.fact(`Billing fact number ${i} about queues.`);
    w.reviewer.fill('anna');
    await w.reviewer.settle();
    const f = w.reviewer.view().fill!;
    expect(f.stopped).toMatch(/budget of this run/);
    expect(f.spent).toBeLessThanOrEqual(0.2);
    w.store.addDeny('workspace:acme', 'stop');
    await expect(w.reviewer.draft('anna', 'F1')).rejects.toThrow(/kill switch/);
  });
});

describe('review help: duplicates', () => {
  it('groups by code: the same text, a proposal that replaces a fact, a learned node with the name of a configured one', () => {
    const w = world();
    const a = w.fact('Billing deploys run on Fridays.', 'service:billing', 'confirmed', 'person');
    const b = w.fact('billing deploys run on fridays', 'service:billing', 'proposed', 'learned', { confidence: 0.7 });
    const c = w.know.addFact({ node: 'service:billing', text: 'Billing deploys run on Mondays since the freeze.', status: 'proposed', replaces: a.id, source: { kind: 'learned', by: 'core', confidence: 0.85 } });
    w.know.upsertLearned({ kind: 'node', type: 'host', name: 'edge', title: 'edge host', node: 'host:edge', status: 'review', confidence: 0.7, source: { kind: 'task', ref: 'acme/billing#1', title: 't', at: 1 }, by: 'core' });
    const g = w.reviewer.groups();
    const exact = g.find((x) => x.how === 'exact')!;
    expect(exact).toMatchObject({ kind: 'duplicate', keep: `F${a.id}`, safe: true });
    expect(exact.members.map((m) => m.ref).sort()).toEqual([`F${a.id}`, `F${b.id}`].sort());
    // a is taken by the exact group already; the replaces pair needs its own group of free items
    expect(g.find((x) => x.how === 'replaces')).toBeUndefined();
    const name = g.find((x) => x.how === 'name')!;
    expect(name.members.map((m) => m.ref)).toEqual(['service:edge', expect.stringMatching(/^L\d+$/)]);
    expect(name.keep).toBe('service:edge');
    // after the exact pair is resolved, the conflict shows, the newer proposal suggested
    w.reviewer.resolve('anna', { action: 'keep', items: [`F${a.id}`, `F${b.id}`], keep: `F${a.id}` });
    const conflict = w.reviewer.groups().find((x) => x.how === 'replaces')!;
    expect(conflict).toMatchObject({ kind: 'conflict', keep: `F${c.id}`, safe: false });
  });

  it('the duplicate pass reads the facts and learned nodes once, not one by one (each single read is a round trip on the store)', () => {
    const w = world();
    const a = w.fact('Billing deploys run on Fridays.', 'service:billing', 'confirmed', 'person');
    w.fact('billing deploys run on fridays', 'service:billing', 'proposed', 'learned', { confidence: 0.7 });
    w.know.addFact({ node: 'service:billing', text: 'Billing deploys run on Mondays since the freeze.', status: 'proposed', replaces: a.id, source: { kind: 'learned', by: 'core', confidence: 0.85 } });
    w.know.upsertLearned({ kind: 'node', type: 'host', name: 'edge', title: 'edge host', node: 'host:edge', status: 'review', confidence: 0.7, source: { kind: 'task', ref: 'acme/billing#1', title: 't', at: 1 }, by: 'core' });
    const before = JSON.stringify(w.reviewer.groups());
    let singles = 0;
    const gf = w.know.getFact.bind(w.know), gl = w.know.getLearned.bind(w.know);
    w.know.getFact = (id) => { singles++; return gf(id); };
    w.know.getLearned = (id) => { singles++; return gl(id); };
    expect(JSON.stringify(w.reviewer.groups())).toBe(before);
    expect(singles).toBe(0);
  });

  it('the model pass: groups parsed (known ids only, sure enough), asked again only for parts that changed; Keep both is never asked again', async () => {
    const w = world({ dedupe: (r) => ({ groups: [
      { ids: ['F1', 'f2', 'F99'], kind: 'duplicate', merged: 'Changing the worker size replaces the nodes; plan before you apply.', keep: 'F2', why: 'both say a size change replaces nodes', confidence: 0.9 },
      { ids: ['F3', 'F4'], kind: 'duplicate', merged: 'x', keep: 'F3', why: 'unsure', confidence: 0.3 },
      { ids: ['F3'], kind: 'conflict', merged: '', keep: 'F3', why: '', confidence: 0.9 },
    ].filter(() => /FACTS/.test(r.prompt)) }) });
    w.fact('Changing instance_size may replace the node pool.', 'service:billing', 'confirmed', 'learned', { confidence: 0.85 });
    w.fact('Changing the worker size can force the provider to replace nodes; plan first.', 'service:billing', 'proposed', 'learned', { confidence: 0.7 });
    w.fact('Billing uses Postgres 16.', 'service:billing', 'confirmed', 'person');
    w.fact('Billing logs go to Loki.', 'service:billing', 'confirmed', 'person');
    const r1 = await w.reviewer.dedupe('anna');
    expect(r1).toMatchObject({ scopes: 1, groups: 1 });
    const g = w.reviewer.groups().find((x) => x.how === 'model')!;
    expect(g).toMatchObject({ kind: 'duplicate', keep: 'F2', merged: 'Changing the worker size replaces the nodes; plan before you apply.', safe: true });
    expect(g.members.map((m) => m.ref)).toEqual(['F1', 'F2']);
    // nothing changed: no call
    const calls = w.requests.length;
    expect(await w.reviewer.dedupe('anna')).toMatchObject({ scopes: 0 });
    expect(w.requests.length).toBe(calls);
    // Keep both: never grouped again, even if the model says so again
    w.reviewer.resolve('anna', { action: 'distinct', items: ['F1', 'F2'] });
    w.fact('Billing alerts page the platform team.', 'service:billing', 'confirmed', 'person');
    await w.reviewer.dedupe('anna');
    expect(w.reviewer.groups().find((x) => x.how === 'model')).toBeUndefined();
    // parsing on its own: unknown ids, secrets in the merged text
    const p = parseGroups({ groups: [{ ids: ['F1', 'F2'], kind: 'duplicate', merged: `token ${TOKEN}`, keep: 'F9', why: 'w', confidence: 0.8 }] }, new Set(['F1', 'F2']), makeRedactor());
    expect(p).toEqual([{ kind: 'duplicate', ids: ['F1', 'F2'], merged: '', keep: 'F2', why: 'w', confidence: 0.8 }]);
  });

  it('merge keeps both provenances and can be undone; a change since blocks the undo; keep one; learned nodes too', () => {
    const w = world();
    const a = w.fact('Changing instance_size may replace the node pool.', 'service:billing', 'proposed', 'learned', { confidence: 0.7, origin: { kind: 'task', ref: 'acme/billing#4', title: 'a', at: 1 } });
    const b = w.fact('Changing node_count can replace instances.', 'service:billing', 'confirmed', 'learned', { confidence: 0.9, origin: { kind: 'task', ref: 'acme/billing#7', title: 'b', at: 2 } });
    const c = w.reviewer.resolve('anna', { action: 'merge', items: [`F${a.id}`, `F${b.id}`], keep: `F${b.id}`, text: 'Changing instance_size or node_count can replace the pool or its instances.' }) as { id: number };
    expect(w.know.getFact(b.id)).toMatchObject({ status: 'confirmed', text: 'Changing instance_size or node_count can replace the pool or its instances.', source: { origin: { ref: 'acme/billing#7' }, merged: [{ ref: `F${a.id}`, source: { origin: { ref: 'acme/billing#4' } } }] } });
    expect(w.know.getFact(a.id)!.status).toBe('retired');
    expect(w.know.history(a.id).at(-1)!.action).toBe(`merged into F${b.id}`);
    expect(w.store.auditOf(['knowledge.review.merge']).at(-1)!.data).toMatchObject({ keep: `F${b.id}`, combine: c.id });
    expect(w.reviewer.view().combines.map((x) => x.id)).toContain(c.id);
    // undo: both as they were
    w.reviewer.undo('anna', c.id);
    expect(w.know.getFact(b.id)).toMatchObject({ status: 'confirmed', text: 'Changing node_count can replace instances.' });
    expect(w.know.getFact(b.id)!.source.merged).toBeUndefined();
    expect(w.know.getFact(a.id)!.status).toBe('proposed');
    expect(() => w.reviewer.undo('anna', c.id)).toThrow(/undone already/);
    // a change since: the undo is refused, nothing moves
    const c2 = w.reviewer.resolve('anna', { action: 'keep', items: [`F${a.id}`, `F${b.id}`], keep: `F${a.id}` }) as { id: number };
    expect(w.know.getFact(a.id)!.status).toBe('confirmed');
    expect(w.know.getFact(b.id)!.status).toBe('retired');
    w.know.updateFact(a.id, { text: 'Changing instance_size replaces the node pool.' }, 'bob');
    expect(() => w.reviewer.undo('anna', c2.id)).toThrow(/changed since/);
    // learned nodes: the twin of a configured node is set aside; undo brings it back
    const l = w.know.upsertLearned({ kind: 'node', type: 'host', name: 'edge', title: 'edge host', node: 'host:edge', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'acme/billing#9', title: 't', at: 1 }, by: 'core' }).item;
    const c3 = w.reviewer.resolve('anna', { action: 'merge', items: ['service:edge', `L${l.id}`], keep: 'service:edge' }) as { id: number };
    expect(w.know.getLearned(l.id)!.status).toBe('rejected');
    w.reviewer.undo('anna', c3.id);
    expect(w.know.getLearned(l.id)!.status).toBe('accepted');
    // the diff the card shows
    expect(wordDiff('replace the pool', 'replace the whole pool')).toEqual([{ op: '=', text: 'replace the ' }, { op: '+', text: 'whole ' }, { op: '=', text: 'pool' }]);
  });
});

describe('review help: merging learned nodes moves their links', () => {
  it('the links of a node set aside move to the one kept; a link that would point at itself or twice goes; undo puts every one back', () => {
    const w = world();
    const src = { kind: 'task' as const, ref: 'acme/billing#9', title: 't', at: 1 };
    const node = (name: string) => w.know.upsertLearned({ kind: 'node', type: 'host', name, title: name, node: `host:${name}`, status: 'accepted', confidence: 0.9, source: src, by: 'core' }).item;
    const edge = (from: string, rel: string, to: string) => w.know.upsertLearned({ kind: 'edge', type: 'edge', name: rel, title: `${from} ${rel} ${to}`, node: from, rel, target: to, status: 'accepted', confidence: 0.9, source: src, by: 'core' }).item;
    const a = node('web-1'), b = node('web1');
    const out = edge('service:billing', 'runs-on', 'host:web1');      // moves: billing runs on web-1 now
    const back = edge('host:web1', 'deploys-to', 'service:edge');     // moves its start
    const loop = edge('host:web-1', 'calls', 'host:web1');            // would point at itself: set aside
    const twin = edge('service:edge', 'uses', 'host:web1');           // the kept node has it already: set aside
    const have = edge('service:edge', 'uses', 'host:web-1');
    const c = w.reviewer.resolve('anna', { action: 'merge', items: [`L${a.id}`, `L${b.id}`], keep: `L${a.id}` }) as { id: number };
    expect(w.know.getLearned(b.id)!.status).toBe('rejected');
    expect(w.know.getLearned(out.id)).toMatchObject({ node: 'service:billing', target: 'host:web-1', status: 'accepted', key: 'edge:service:billing|runs-on|host:web-1' });
    expect(w.know.getLearned(back.id)).toMatchObject({ node: 'host:web-1', target: 'service:edge', status: 'accepted' });
    expect(w.know.getLearned(loop.id)!.status).toBe('rejected');
    expect(w.know.getLearned(twin.id)).toMatchObject({ status: 'rejected', target: 'host:web1' });
    expect(w.know.getLearned(have.id)!.status).toBe('accepted');
    expect(w.know.learnedHistory(out.id).at(-1)!.action).toMatch(/moved with L\d+: .*host:web1 → host:web-1/);
    // a configured node kept: the learned twin's links move to it
    const t = node('edge');
    const toT = edge('service:billing', 'calls', 'host:edge');
    w.reviewer.resolve('anna', { action: 'merge', items: ['service:edge', `L${t.id}`], keep: 'service:edge' });
    expect(w.know.getLearned(toT.id)).toMatchObject({ target: 'service:edge', status: 'accepted' });
    // undo of the first merge: every link has its old ends and status again
    w.reviewer.undo('anna', c.id);
    expect(w.know.getLearned(b.id)!.status).toBe('accepted');
    expect(w.know.getLearned(out.id)).toMatchObject({ target: 'host:web1', key: 'edge:service:billing|runs-on|host:web1' });
    expect(w.know.getLearned(back.id)!.node).toBe('host:web1');
    expect(w.know.getLearned(loop.id)!.status).toBe('accepted');
    expect(w.know.getLearned(twin.id)!.status).toBe('accepted');
  });

  it('what was learned from a task: its runs and every item from it as it stands now', () => {
    const w = world();
    const src = { kind: 'task' as const, ref: 'acme/billing#9', title: 't', at: 1 };
    const n = w.know.upsertLearned({ kind: 'node', type: 'host', name: 'db-1', title: 'db-1', node: 'host:db-1', status: 'review', confidence: 0.6, source: src, by: 'core' }).item;
    w.know.upsertLearned({ kind: 'node', type: 'host', name: 'other', title: 'other', node: 'host:other', status: 'accepted', confidence: 0.9, source: { ...src, ref: 'acme/billing#8' }, by: 'core' });
    const f = w.fact('Billing restarts need the queue drained first.', 'service:billing', 'confirmed', 'learned', { task: 'acme/billing#9', origin: src });
    w.store.audit({ task: 'acme/billing#9', actor: 'core', kind: 'knowledge.learn', data: { workspace: 'acme', model: 'small', costUsd: 0.002, nodes: { accepted: 0, review: 1 }, edges: { accepted: 0, review: 0 }, facts: { accepted: 1, review: 0 }, items: [`L${n.id}`, `F${f.id}`], dropped: ['known already: x'] } });
    const r = w.learner.forTask('acme/billing#9');
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]).toMatchObject({ costUsd: 0.002, items: [`L${n.id}`, `F${f.id}`], dropped: ['known already: x'] });
    expect(r.items.map((x) => `${x.ref}:${x.status}`).sort()).toEqual([`F${f.id}:confirmed`, `L${n.id}:review`].sort());
    expect(r.items.find((x) => x.ref === `L${n.id}`)!.text).toBe('db-1');
    expect(w.learner.forTask('acme/billing#7')).toEqual({ task: 'acme/billing#7', runs: [], items: [] });
  });
});

describe('review help: many at once and the API', () => {
  it('bulk accept and reject: each on its own, what cannot be is said', () => {
    const w = world();
    const a = w.fact('Billing runs three replicas.');
    const b = w.fact('Billing owns the invoices table.');
    const s = w.fact('Deploys go through [to fill: the pipeline].', 'org:acme-co', 'proposed', 'import');
    const r = w.reviewer.bulk('anna', { refs: [`F${a.id}`, `F${b.id}`, `F${s.id}`, 'F999'], action: 'accept' });
    expect(r.done).toEqual([`F${a.id}`, `F${b.id}`]);
    expect(r.failed.map((f) => f.ref)).toEqual([`F${s.id}`, 'F999']);
    expect(w.reviewer.bulk('anna', { refs: [`F${s.id}`], action: 'reject' })).toEqual({ done: [`F${s.id}`], failed: [] });
    expect(w.know.getFact(s.id)!.status).toBe('retired');
  });

  it('a reject may say why: kept in the audit, cut and without secrets; an accept keeps no reason', () => {
    const w = world();
    const a = w.fact('Billing runs three replicas.');
    const b = w.fact('Billing owns the invoices table.');
    w.reviewer.decide('anna', `F${a.id}`, { action: 'reject', reason: '  out of date  ' });
    expect(w.store.auditOf(['knowledge.review.reject']).at(-1)!.data).toMatchObject({ item: `F${a.id}`, reason: 'out of date' });
    w.reviewer.decide('anna', `F${b.id}`, { action: 'accept', reason: 'ignored' });
    expect(w.store.auditOf(['knowledge.review.accept']).at(-1)!.data).not.toHaveProperty('reason');
    const c = w.fact('Billing logs go to Loki.');
    w.reviewer.bulk('anna', { refs: [`F${c.id}`], action: 'reject', reason: 'x'.repeat(300) });
    expect(String((w.store.auditOf(['knowledge.review.reject']).at(-1)!.data as { reason: string }).reason).length).toBeLessThanOrEqual(201);
  });

  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('the API: the list, a draft, Fill all, decide, a group, undo', async () => {
    const w = world({ draft: () => ({ verdict: 'accept', why: 'fine', fields: [{ name: 'text', found: true, value: 'Billing runs three replicas.', evidence: [], hint: '' }, { name: 'where', found: true, value: 'service:billing', evidence: [], hint: '' }] }) });
    const dir = mkdtempSync(join(tmpdir(), 'dop-kreview-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: undefined as never, workspace: 'acme', owner: 't' });
    const view = new KnowledgeView({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', now: () => w.clock.t });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: view, learner: w.learner, reviewer: w.reviewer, now: () => w.clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const a = w.fact('billing three replicas');
    w.fact('Billing runs 3 replicas!', 'service:billing', 'confirmed', 'person');
    const list = await call('GET', '/api/knowledge/review');
    expect(list.status).toBe(200);
    expect((list.body.items as { ref: string }[]).map((x) => x.ref)).toEqual([`F${a.id}`]);
    expect((await call('POST', `/api/knowledge/review/F${a.id}/draft`)).body).toMatchObject({ item: `F${a.id}`, verdict: 'accept' });
    expect((await call('POST', '/api/knowledge/review/F999/draft')).status).toBe(404);
    expect((await call('POST', `/api/knowledge/review/F${a.id}`, { action: 'nope' })).status).toBe(400);
    expect((await call('POST', `/api/knowledge/review/F${a.id}`, { action: 'accept' })).status).toBe(200);
    expect(w.know.getFact(a.id)!.text).toBe('Billing runs three replicas.');
    const g = await call('POST', '/api/knowledge/review/group', { action: 'merge', items: [`F${a.id}`, 'F2'], keep: 'F2' });
    expect(g.status).toBe(200);
    expect((await call('POST', `/api/knowledge/combines/${g.body.id}/undo`)).status).toBe(200);
    expect((await call('POST', '/api/knowledge/review/bulk', { refs: [], action: 'accept' })).status).toBe(400);
    expect((await call('POST', '/api/knowledge/review/fill', {})).body).toMatchObject({ total: 0 });
  });
});
