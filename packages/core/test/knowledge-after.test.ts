/**
 * Knowledge after a task (SPEC §5.6.21): a task that changed something (or saw a contradiction, or whose pull request
 * was merged) gets one cheap check of the facts it used and touched. still-true → a stamp; outdated → a replacing
 * proposal; unsure → one read-only look, then a second call; new → proposals. Bounds, budget, dry-run, Undo, redaction.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ageFacts, memState } from '../../state/test/stores.js';
import { AFTER_MAX_FACTS, AfterTask, Recheck, ScriptedModel, LEARN_DEFAULTS, taskNode, type StructuredRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const MIN = 60_000;
const DAY = 86_400_000;
const SECRET = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789';

type Answer = (r: StructuredRequest, n: number) => unknown;
function world(o: { autonomy?: string | null; recheck?: string; answer?: Answer; blocked?: string } = {}) {
  const clock = { t: Date.UTC(2026, 11, 28, 12) };
  const store = memState({ now: () => clock.t });
  const dir = mkdtempSync(join(tmpdir(), 'dop-after-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co, namespaces: [billing] }`,
  ].join('\n---\n'));
  const pol = join(dir, 'policy.yaml');
  const extra = [o.autonomy === null ? '' : `  autonomy: ${o.autonomy ?? 'auto'}\n`, o.recheck ? `  context: { recheck: ${o.recheck} }\n` : ''].join('');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n${extra}`));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { report: (r) => { requests.push(r); return (o.answer ?? (() => ({ facts: [], new: [] })))(r, requests.length); } }, costUsd: 0.004 });
  const looks: { tool: string; input: Record<string, string> }[] = [];
  const merged = new Set<string>();
  const after = new AfterTask({ store, know, catalogue: () => cat, workspace: 'acme', model, now: () => clock.t, blocked: () => o.blocked,
    verifiers: { k8s_get: async (i) => { looks.push({ tool: 'k8s_get', input: i }); return 'Deployment billing in namespace billing: 3 replicas, image billing:2.4'; } },
    prMerged: async (task, pr) => merged.has(`${task}|${pr.repo}#${pr.number}`) });
  const fact = (text: string, x: { node?: string; status?: 'confirmed' | 'proposed' } = {}) => know.addFact({ node: x.node ?? 'service:billing', text, status: x.status ?? 'confirmed', source: { kind: 'person', by: 'anna' } });
  /** A task of the billing service: ended Done; `write` adds a W1 step that ran and a W1 command. */
  const task = (key: string, x: { write?: boolean; cite?: number[]; result?: string; state?: 'Done' | 'Failed' } = {}) => {
    store.upsertTask({ key, workspace: 'acme', title: `Scale billing (${key})`, state: 'New' });
    store.audit({ task: key, actor: 'core', kind: 'task.service', data: { service: 'billing', by: 'core', why: 'test' } });
    store.addPlan(key, [{ id: 'look', do: 'look at the billing deployment', tier: 'R' }, ...(x.write ? [{ id: 'scale', do: 'scale billing to 3 replicas', tier: 'W1' as const }] : [])]);
    store.setStep({ task: key, step: 'look', planVersion: 1, tier: 'R', state: 'done', result: x.result ?? 'billing has 2 replicas' });
    if (x.write) {
      store.setStep({ task: key, step: 'scale', planVersion: 1, tier: 'W1', state: 'done', result: 'scaled to 3 replicas' });
      store.audit({ task: key, actor: 'task-agent', kind: 'run', data: { argv: ['kubectl', 'scale', 'deploy/billing', '--replicas=3'], tier: 'W1', code: 0 } });
    }
    if (x.cite?.length) store.audit({ task: key, actor: 'core', kind: 'step.context', data: { step: 'look', items: x.cite.map((id) => ({ ref: `F${id}`, why: 'own', tokens: 10, label: 'x' })) } });
    store.audit({ task: key, actor: 'core', kind: 'report', data: { outcome: 'done', summary: 'Billing now runs 3 replicas.' } });
    store.setTaskState(key, x.state ?? 'Done');
    store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Verifying', to: x.state ?? 'Done', reason: 'verified' } });
  };
  /** The first tick marks when checks began; later ticks check. */
  const begin = async () => { await after.tick(); clock.t += 2 * MIN; };
  const tick = async () => { clock.t += 2 * MIN; await after.tick(); };
  return { store, know, cat, after, model, requests, looks, merged, clock, fact, task, begin, tick };
}

describe('knowledge after a task: when', () => {
  it('a task that changed something is checked once; a read-only one only when it contradicts a fact; a merge again', async () => {
    const w = world();
    await w.begin();
    w.task('acme/billing#1', { write: true });
    w.task('acme/billing#2');
    expect(w.after.changesOf('acme/billing#1')).toEqual(['step scale (W1) ran', 'a W1 command ran']);
    expect(w.after.changesOf('acme/billing#2')).toEqual([]);
    expect(w.after.pending()).toEqual([{ task: 'acme/billing#1', trigger: 'change', mark: expect.stringMatching(/^end:\d+$/) }]);
    await w.tick();
    expect(w.requests.length).toBe(1);
    expect(w.after.pending()).toEqual([]);
    await w.tick();
    expect(w.requests.length).toBe(1); // once per trigger
    // the read-only task: its learn step says a fact it used is wrong now
    const old = w.fact('Billing runs 2 replicas in prod.');
    w.know.addFact({ node: 'service:billing', text: 'Billing runs 3 replicas in prod.', status: 'proposed', replaces: old.id, source: { kind: 'learned', by: 'learn', task: 'acme/billing#2', confidence: 0.6 } });
    expect(w.after.contradictionsOf('acme/billing#2')).toEqual([old.id]);
    expect(w.after.pending()).toEqual([{ task: 'acme/billing#2', trigger: 'contradiction', mark: expect.stringMatching(/^end:/) }]);
    await w.tick();
    expect(w.requests.length).toBe(2);
    expect(w.requests[1]!.prompt).toContain(`this task's record says F${old.id} is no longer right`);
    // the pull request of the first one is merged: checked again, with the merge as a change line
    w.store.audit({ task: 'acme/billing#1', actor: 'core', kind: 'pr.opened', data: { repo: 'acme/billing', number: 7, url: 'https://git.example/acme/billing/pulls/7', title: 'scale billing' } });
    await w.tick();
    expect(w.requests.length).toBe(2); // not merged yet
    w.merged.add('acme/billing#1|acme/billing#7');
    w.clock.t += 16 * MIN;
    await w.after.tick();
    expect(w.store.auditOf(['pr.merged'])).toEqual([expect.objectContaining({ task: 'acme/billing#1', data: expect.objectContaining({ repo: 'acme/billing', number: 7 }) })]);
    await w.tick();
    expect(w.requests.length).toBe(3);
    expect(w.requests[2]!.prompt).toMatch(/checked because its pull request was merged/);
    expect(w.requests[2]!.prompt).toContain('the pull request acme/billing#7 was merged');
    expect(w.after.merged('acme/billing#1', { repo: 'acme/billing', number: 7 })).toBe(false); // recorded once
    const runs = w.store.auditOf(['knowledge.recheck']).map((r) => r.data as { trigger: string; after: boolean });
    expect(runs.map((r) => r.trigger)).toEqual(['change', 'contradiction', 'merge']);
    expect(w.requests.every((r) => (r as StructuredRequest & { use?: string }).use === 'recheck')).toBe(true);
  });

  it('tasks that ended before checks began, or long ago, are not checked by themselves', async () => {
    const w = world();
    w.task('acme/billing#1', { write: true });
    w.clock.t += MIN;
    await w.begin();
    expect(w.after.pending()).toEqual([]);
    w.task('acme/billing#2', { write: true });
    w.clock.t += 8 * DAY;
    expect(w.after.pending()).toEqual([]);
  });
});

describe('knowledge after a task: what goes in', () => {
  it('the cited facts first, then the facts of its service by relevance; at most 40; change lines with tiers and exits', () => {
    const w = world();
    const cited = w.fact('Billing is deployed by Argo CD from acme/billing-deploy.', { node: 'org:acme-co' });
    for (let i = 0; i < 60; i++) w.fact(`Billing note ${i}: replicas and limits of pod ${i}.`);
    const retired = w.fact('Billing used to run on host old-1.');
    w.know.decideFact(retired.id, 'retired', 'anna');
    w.task('acme/billing#3', { write: true, cite: [cited.id, retired.id] });
    const c = w.after.collect('acme/billing#3');
    expect(c.facts.length).toBe(AFTER_MAX_FACTS);
    expect(c.facts[0]!.id).toBe(cited.id);
    expect(c.cited).toBe(1);
    expect(c.facts.some((f) => f.id === retired.id)).toBe(false);
    expect(c.nodes).toEqual(['service:billing', 'org:acme-co']);
    expect(c.changes.map((l) => l.text)).toEqual([
      'step look (R) done: look at the billing deployment → billing has 2 replicas',
      'step scale (W1) done: scale billing to 3 replicas → scaled to 3 replicas',
      'ran `kubectl scale deploy/billing --replicas=3` (W1) → exit 0',
      'report (done): Billing now runs 3 replicas.',
    ]);
  });

  it('secrets never reach the model, and a proposed text that holds one is dropped', async () => {
    const w = world({ answer: (r) => {
      const id = /\[F(\d+)\]/.exec(r.prompt)![1];
      return { facts: [{ fact: `F${id}`, verdict: 'outdated', text: `The billing token is ${SECRET}.`, reason: 'rotated', evidence: ['C1'] }], new: [{ text: `Use ${SECRET} to log in.`, confidence: 0.9, evidence: ['C1'] }] };
    } });
    const f = w.fact('Billing reads its token from the keychain.');
    w.task('acme/billing#4', { write: true, cite: [f.id], result: `token ${SECRET} rotated` });
    const r = await w.after.run('acme/billing#4', { by: 'dana' });
    expect(w.requests[0]!.prompt).not.toContain(SECRET);
    expect(r.items).toEqual([]);
    expect(w.know.listFacts({ status: ['proposed'] })).toEqual([]);
    expect(JSON.stringify(w.store.auditOf(['knowledge.recheck']))).not.toContain(SECRET);
  });
});

describe('knowledge after a task: what it does', () => {
  it('still-true → a stamp; outdated → a replacing proposal; unsure → one read-only look, then a second call; new → a proposal', async () => {
    const ids: Record<string, number> = {};
    const w = world({ answer: (_r, n) => n === 1 ? {
      facts: [
        { fact: `F${ids.argo}`, verdict: 'still-true', evidence: ['C1'], reason: 'the step read it' },
        { fact: `F${ids.reps}`, verdict: 'outdated', text: 'Billing runs 3 replicas in prod.', reason: 'scaled to 3', evidence: ['C2', 'C3'] },
        { fact: `F${ids.image}`, verdict: 'unsure', reason: 'the image may have changed', verify: { tool: 'k8s_get', kind: 'deployment', name: 'billing', namespace: 'billing' } },
        { fact: `F${ids.owner}`, verdict: 'still-true', evidence: ['C99'] },   // a line it was not given: nothing
        { fact: 'F99999', verdict: 'still-true', evidence: ['C1'] },            // a fact it was not given: nothing
      ],
      new: [{ text: 'Billing is scaled with kubectl scale on deploy/billing.', about: 'service:billing', confidence: 0.8, evidence: ['C3'] }],
    } : { facts: [{ fact: `F${ids.image}`, verdict: 'outdated', text: 'Billing runs the image billing:2.4.', reason: 'the deployment says so', evidence: ['V1'] }], new: [] } });
    ids.argo = w.fact('Billing is deployed by Argo CD.').id;
    ids.reps = w.fact('Billing runs 2 replicas in prod.').id;
    ids.image = w.fact('Billing runs the image billing:2.3.').id;
    ids.owner = w.fact('Billing is owned by the payments team.').id;
    w.task('acme/billing#5', { write: true, cite: [ids.argo, ids.reps] });
    const r = await w.after.run('acme/billing#5', { trigger: 'change', mark: 'end:1', by: 'core' });
    expect(r.counts).toEqual({ verified: 1, outdated: 2, unsure: 0, new: 1 });
    expect(r.costUsd).toBe(0.008);
    expect(w.requests.length).toBe(2);
    expect(w.requests[1]!.prompt).toContain('[V1] (k8s_get');
    // the look: the allowed read tool, its input as the model asked
    expect(w.looks).toEqual([{ tool: 'k8s_get', input: { kind: 'deployment', name: 'billing', namespace: 'billing' } }]);
    expect(w.store.auditOf(['knowledge.recheck.verify'])).toEqual([expect.objectContaining({ data: expect.objectContaining({ fact: ids.image, tool: 'k8s_get', ok: true }) })]);
    // still-true: stamped by the task (no proposal), as the recheck before asking reads it
    const rc = new Recheck({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', readers: [], learner: { blocked: () => undefined, settings: () => LEARN_DEFAULTS }, now: () => w.clock.t });
    expect(rc.stamp(ids.argo)).toMatchObject({ verdict: 'same', by: ['task acme/billing#5'] });
    expect(w.after.verifiedAt().get(ids.argo)).toBe(w.clock.t);
    expect(rc.stamp(ids.owner)).toBeUndefined();
    // outdated: a proposal that replaces it; the old one stays until it is accepted, then it is retired (history kept)
    const fix = w.know.listFacts({ status: ['proposed'] }).find((f) => f.replaces === ids.reps)!;
    expect(fix).toMatchObject({ text: 'Billing runs 3 replicas in prod.', source: { kind: 'learned', by: 'recheck', task: 'acme/billing#5', origin: { kind: 'task', ref: 'acme/billing#5' } } });
    expect(w.know.getFact(ids.reps)!.status).toBe('confirmed');
    expect(w.know.listFacts({ status: ['proposed'] }).find((f) => f.replaces === ids.image)!.text).toBe('Billing runs the image billing:2.4.');
    expect(w.know.listFacts({ status: ['proposed'] }).find((f) => !f.replaces)!.text).toBe('Billing is scaled with kubectl scale on deploy/billing.');
    // one card: grouped per task, with Accept all
    const v = w.after.forTask('acme/billing#5').runs[0]!;
    expect(v.summary).toBe('Knowledge after acme/billing#5: 2 outdated, 1 new, 1 verified');
    expect(v).toMatchObject({ waiting: 3, canAccept: true, canUndo: true });
    w.after.accept('dana', r.run);
    expect(w.know.getFact(ids.reps)!.status).toBe('retired');
    expect(w.know.getFact(fix.id)!.status).toBe('confirmed');
    expect(w.know.history(ids.reps).map((x) => x.action)).toContain(`replaced by #${fix.id}`);
    expect(() => w.after.accept('dana', r.run)).toThrow(/accepted already/);
  });

  it('unsure: only an allow-listed read tool is ever called; a write or an unknown tool is not', async () => {
    const ids: Record<string, number> = {};
    const w = world({ answer: () => ({ facts: [
      { fact: `F${ids.a}`, verdict: 'unsure', verify: { tool: 'kubectl_apply', kind: 'deployment', name: 'billing' } },
      { fact: `F${ids.b}`, verdict: 'unsure', verify: { tool: 'k8s_list' } },        // no reader for it in this install
    ], new: [] }) });
    ids.a = w.fact('Billing has a PodDisruptionBudget.').id;
    ids.b = w.fact('Billing has a HorizontalPodAutoscaler.').id;
    w.task('acme/billing#6', { write: true, cite: [ids.a, ids.b] });
    const r = await w.after.run('acme/billing#6');
    expect(w.looks).toEqual([]);
    expect(w.requests.length).toBe(1);
    expect(r.counts).toMatchObject({ unsure: 2, outdated: 0 });
    expect(w.know.listFacts({ status: ['proposed'] })).toEqual([]);
  });

  it('Undo: an Accept all is put back, what waits is rejected, the stamps no longer count', async () => {
    const ids: Record<string, number> = {};
    const w = world({ answer: () => ({ facts: [
      { fact: `F${ids.argo}`, verdict: 'still-true', evidence: ['C1'] },
      { fact: `F${ids.reps}`, verdict: 'outdated', text: 'Billing runs 3 replicas in prod.', evidence: ['C2'] },
    ], new: [{ text: 'Billing scales with kubectl scale.', confidence: 0.9, evidence: ['C3'] }] }) });
    ids.argo = w.fact('Billing is deployed by Argo CD.').id;
    ids.reps = w.fact('Billing runs 2 replicas in prod.').id;
    w.task('acme/billing#7', { write: true, cite: [ids.argo, ids.reps] });
    const r = await w.after.run('acme/billing#7');
    const [fix, added] = r.items.filter((i) => i.proposal).map((i) => i.proposal!);
    w.after.accept('dana', r.run);
    expect(w.know.getFact(ids.reps)!.status).toBe('retired');
    expect(() => w.after.undo('mcp:helper', r.run)).toThrow(/a person of the profile/);
    const u = w.after.undo('dana', r.run);
    expect(u.undone).toBe(true);
    expect(w.know.getFact(ids.reps)!.status).toBe('confirmed');
    expect(w.know.getFact(fix!)!.status).toBe('retired');
    expect(w.know.getFact(added!)!.status).toBe('retired');
    expect(w.after.verifiedAt().has(ids.argo)).toBe(false);
    expect(() => w.after.undo('dana', r.run)).toThrow(/undone already/);
    // without an Accept all: the proposals that wait are rejected; one a person accepted alone is left, and said
    const r2 = await w.after.run('acme/billing#7');
    const p2 = r2.items.filter((i) => i.proposal).map((i) => i.proposal!);
    w.know.decideFact(p2[0]!, 'confirmed', 'anna');
    const u2 = w.after.undo('dana', r2.run);
    expect(u2.left).toEqual([`F${p2[0]} was accepted on its own: undo it where it was accepted`]);
    expect(w.know.getFact(p2[1]!)!.status).toBe('retired');
  });
});

describe('knowledge after a task: where a new fact goes', () => {
  it('a task that touched no node of the tree keeps what it taught on its own node, never the company\'s', async () => {
    const w = world({ answer: () => ({ facts: [], new: [{ text: 'The nightly export of this run took 40 minutes.', confidence: 0.8, evidence: ['C1'] }] }) });
    w.task('acme/billing#9', { write: true });
    // no service any more: the task touched nothing of the tree
    w.store.audit({ task: 'acme/billing#9', actor: 'anna', kind: 'task.service', data: { service: null, by: 'anna', why: 'not billing' } });
    const r = await w.after.run('acme/billing#9');
    const added = r.items.find((i) => i.verdict === 'new');
    expect(added).toBeDefined();
    expect(added!.node).not.toBe('org:acme-co');
    expect(added!.node).toBe(taskNode('acme/billing#9'));
  });
});

describe('knowledge after a task: what stops it', () => {
  it('the day budget, the kill switch, off: no model call, the trigger waits', async () => {
    const w = world({ recheck: '{ usdPerDay: 0.01, usdPerCheck: 0.007 }', answer: () => ({ facts: [], new: [] }) });
    await w.begin();
    w.task('acme/billing#8', { write: true });
    await w.tick();
    expect(w.requests.length).toBe(1);
    w.task('acme/billing#9', { write: true });
    await w.tick();
    expect(w.requests.length).toBe(1); // 0.004 spent + 0.007 > 0.01
    expect(w.after.blocked()).toMatch(/budget of today is spent/);
    expect(w.after.pending().map((p) => p.task)).toEqual(['acme/billing#9']);
    const r = await w.after.run('acme/billing#9', { by: 'dana' });
    expect(r).toMatchObject({ skipped: true, why: expect.stringMatching(/budget/) });
    expect(w.after.pending().map((p) => p.task)).toEqual(['acme/billing#9']); // a skipped run does not use the trigger up
    w.clock.t += DAY;
    w.store.addDeny('workspace:acme', 'test');
    expect(w.after.blocked()).toBe('the kill switch is on');
    await w.tick();
    expect(w.requests.length).toBe(1);
    w.store.removeDeny('workspace:acme');
    await w.tick();
    expect(w.requests.length).toBe(2);
    const off = world({ recheck: '{ on: false }' });
    await off.begin();
    off.task('acme/billing#10', { write: true });
    await off.tick();
    expect(off.requests.length).toBe(0);
    expect(off.after.blocked()).toMatch(/off/);
  });

  it('dry-run: the check runs and says what it would do; nothing is stamped, proposed or looked at', async () => {
    const ids: Record<string, number> = {};
    const w = world({ autonomy: null, answer: () => ({ facts: [
      { fact: `F${ids.argo}`, verdict: 'still-true', evidence: ['C1'] },
      { fact: `F${ids.reps}`, verdict: 'outdated', text: 'Billing runs 3 replicas in prod.', evidence: ['C2'] },
      { fact: `F${ids.image}`, verdict: 'unsure', verify: { tool: 'k8s_get', kind: 'deployment', name: 'billing', namespace: 'billing' } },
    ], new: [{ text: 'Billing scales with kubectl scale.', confidence: 0.9, evidence: ['C3'] }] }) });
    ids.argo = w.fact('Billing is deployed by Argo CD.').id;
    ids.reps = w.fact('Billing runs 2 replicas in prod.').id;
    ids.image = w.fact('Billing runs the image billing:2.3.').id;
    w.task('acme/billing#11', { write: true, cite: [ids.argo, ids.reps, ids.image] });
    expect(w.after.dryRun()).toBe(true);
    const r = await w.after.run('acme/billing#11');
    expect(r).toMatchObject({ dry: true, counts: { verified: 1, outdated: 1, unsure: 1, new: 1 } });
    expect(r.items.find((i) => i.verdict === 'outdated')).toMatchObject({ text: 'Billing runs 3 replicas in prod.' });
    expect(r.items.find((i) => i.verdict === 'unsure')!.look).toMatchObject({ ok: false, text: /dry-run/ });
    expect(w.looks).toEqual([]);
    expect(w.store.auditOf(['knowledge.checked', 'knowledge.recheck.verify'])).toEqual([]);
    expect(w.know.listFacts({ status: ['proposed'] })).toEqual([]);
    expect(w.after.view(r)).toMatchObject({ canAccept: false, canUndo: false });
  });
});

describe('knowledge after a task: not checked for a while', () => {
  it('a fact neither changed nor found still true for staleDays is marked; a check makes it fresh again', async () => {
    const ids: Record<string, number> = {};
    const w = world({ recheck: '{ staleDays: 30 }', answer: () => ({ facts: [{ fact: `F${ids.old}`, verdict: 'still-true', evidence: ['C1'] }], new: [] }) });
    ids.old = w.fact('Billing is deployed by Argo CD.').id;
    ids.other = w.fact('Billing logs go to Loki.').id;
    ageFacts(w.store, [ids.old!, ids.other!], { updated: w.clock.t - 40 * DAY });
    expect(w.after.staleMs()).toBe(30 * DAY);
    w.task('acme/billing#12', { write: true, cite: [ids.old] });
    await w.after.run('acme/billing#12');
    const { KnowledgeView } = await import('../src/index.js');
    const view = new KnowledgeView({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', now: () => w.clock.t } as ConstructorParameters<typeof KnowledgeView>[0]);
    const v = view.node('service', 'billing', { filter: 'stale', verified: w.after.verifiedAt(), staleMs: w.after.staleMs() });
    expect((v.facts.items as { id: number }[]).map((f) => f.id)).toEqual([ids.other]);
  });
});
