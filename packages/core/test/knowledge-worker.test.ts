/**
 * The knowledge worker (SPEC §5.22.8): the score and its grounds, independence of sources, the permission class that
 * always goes to a person, the scored auto-add with Undo, Check all, and the worker as a component (heartbeat, lease,
 * push, silence, stop switch, the day's cap, its token on the internal API).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { Fact } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, AutoApply, Chains, KnowledgeRunner, KnowledgeView, KnowledgeWorker, Learner, Operator, QUICK_SYSTEM, QuickReview, ReviewDesk, Reviewer, SCORE_LINE, ScriptedModel,
  WORKER_PER_DAY, recordKnowledgeUsed, anchorsOf, chainOf, differsInValue, eligible, giteaLook, liveScore, permissionRule, planChecks, recommendedWhy, runChecks, scoreOf, settingCheck, sourceType,
  type ScoreCheckResult as CheckResult, type RecEntry, type RepoLook, type ScoreInput,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform, repos: [{ host: gitea, repo: acme/billing, credential: gitea-ro }] }`,
].join('\n---\n');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A code host that answers from a table: pulls, commits, files; `calls` lists every GET. */
function fakeHost(t: { pulls?: Record<string, { merged: boolean; state: string; sha?: string; title?: string } | null>; files?: string[]; commits?: string[]; inBuild?: Record<string, boolean> } = {}) {
  const calls: string[] = [];
  const look: RepoLook = {
    pull: async (repo, n) => { calls.push(`pull ${repo}#${n}`); return t.pulls?.[`${repo}#${n}`] ?? null; },
    commit: async (repo, sha) => { calls.push(`commit ${sha}`); return (t.commits ?? []).some((c) => c.startsWith(sha)); },
    tag: async () => false,
    file: async (repo, path) => { calls.push(`file ${path}`); return (t.files ?? []).includes(path); },
    inBuild: async (_r, _live, sha) => { calls.push(`compare ${sha}`); return t.inBuild?.[sha]; },
  };
  return { look, calls };
}

function world(o: { host?: ReturnType<typeof fakeHost>; mode?: 'inline' | 'external' | 'off'; live?: string; settings?: Record<string, boolean> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kworker-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  const clock = { t: Date.UTC(2026, 11, 28, 12) };
  const store = memState({ now: () => clock.t });
  const know = store.knowledge('acme');
  const model = new ScriptedModel({ structured: { report: (r) => (r.system === QUICK_SYSTEM ? { questions: [] } : { verdict: 'edit', why: '', fields: [], groups: [] }) }, costUsd: 0.001 });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model, now: () => clock.t });
  const auto = new AutoApply({ store, know, workspace: 'acme', quick, reviewer, now: () => clock.t });
  const desk = new ReviewDesk({ store, know, workspace: 'acme', quick, auto, learner, now: () => clock.t });
  const host = o.host ?? fakeHost();
  const worker = new KnowledgeWorker({
    store, know, workspace: 'acme', catalogue: () => cat, mode: o.mode ?? 'inline', quick, now: () => clock.t,
    lookFor: (repo) => (repo === 'acme/billing' ? host.look : undefined),
    signinFor: (repo) => (repo === 'acme/billing' ? { url: 'https://git.example.com', token: 'gitea-read-token-0123456789' } : undefined),
    live: () => o.live, settings: () => o.settings ?? {},
  });
  const origin = (ref: string, title = `Task ${ref}`) => ({ kind: 'task' as const, ref, title, at: clock.t - HOUR });
  const learned = (text: string, o2: { task?: string; title?: string; confidence?: number; status?: 'proposed' | 'confirmed'; node?: string; always?: boolean } = {}) =>
    know.addFact({ node: o2.node ?? 'service:billing', text, status: o2.status ?? 'proposed', ...(o2.always ? { always: true } : {}), source: { kind: 'learned', by: 'learn', task: o2.task ?? 'OPS-1', confidence: o2.confidence ?? 0.7, origin: origin(o2.task ?? 'OPS-1', o2.title), learnedKind: 'howto' } });
  return { cat, store, know, learner, reviewer, quick, auto, desk, worker, host, clock, learned, dir };
}
const input = (x: Partial<ScoreInput> = {}): ScoreInput => ({ source: 'learn-task', confidence: 0.7, rec: null, corroborators: [], contradictions: [], outcome: null, text: 'Billing logs go to Loki.', ageDays: 0, checks: [], superseded: [], replacements: [], effect: 'info', ...x });
const entry = (x: Partial<RecEntry> = {}): RecEntry => ({ id: 'F1', stamp: 's', scope: 'facts', group: 'accept', question: 'q', answer: 'accept', label: 'Yes', action: 'accept', refs: ['F1'], confidence: 0.9, why: '', person: false, alternatives: [], ...x });

describe('the score: one formula, its grounds, the line', () => {
  it('who said it weighs most: a person, then a quoted repository document, then an agent, then the learn step', () => {
    const v = (source: ScoreInput['source']) => scoreOf(input({ source, confidence: null })).value;
    expect(v('person')).toBeGreaterThan(v('doc'));
    expect(v('owner')).toBe(v('doc'));
    expect(v('doc')).toBeGreaterThan(v('agent'));
    expect(v('agent')).toBeGreaterThan(v('learn-task'));
    // the model's own number moves it a little only
    expect(Math.abs(scoreOf(input({ confidence: 0.95 })).value - scoreOf(input({ confidence: 0.55 })).value)).toBeLessThan(0.1);
    const s = scoreOf(input({ source: 'person' }));
    expect(s.grounds[0]).toMatchObject({ kind: 'source', points: 85 });
    expect(s.value).toBeGreaterThanOrEqual(0); expect(s.value).toBeLessThanOrEqual(1);
  });

  it('checks: a held anchor adds, a false one takes 40 off; what could not be checked is said, never "fine"', () => {
    const ok: CheckResult = { id: 'pr:acme/billing#12', label: 'acme/billing#12', ok: true, note: 'merged' };
    const no: CheckResult = { id: 'file:x', label: 'acme/billing:docs/x.md', ok: false, note: 'no such file' };
    const unk: CheckResult = { id: 'unit:x', label: 'x.service', ok: null, note: 'a unit on a server' };
    const base = scoreOf(input()).value;
    expect(scoreOf(input({ checks: [ok] })).value).toBeCloseTo(base + 0.08, 5);
    expect(scoreOf(input({ checks: [ok, no] })).value).toBeCloseTo(Math.max(0, base - 0.4), 5);
    const u = scoreOf(input({ checks: [unk] }));
    expect(u.value).toBeCloseTo(base, 5);
    expect(u.unchecked).toEqual(['x.service: a unit on a server']);
  });

  it('a passing state no check settled is held below the line; a check that settles it lifts the hold', () => {
    const t = 'The Jobs to Tasks rename was not deployed when the work ended.';
    const held = scoreOf(input({ source: 'person', text: t }));
    expect(held.value).toBeLessThan(SCORE_LINE);
    expect(held.capped).toMatch(/passing state/);
    const settled = scoreOf(input({ source: 'person', text: t, checks: [{ id: 'live:acme/billing#5', label: 'the live build', ok: true, note: 'not in it yet', settles: true }] }));
    expect(settled.capped).toBeUndefined();
    expect(settled.value).toBeGreaterThan(SCORE_LINE);
  });

  it('a possible replacement (the same subject with another value) is held below the line and never corroborates', () => {
    expect(differsInValue('Billing runs 3 replicas in production.', 'Billing runs 5 replicas in production.')).toBe('3replicas against 5replicas');
    expect(differsInValue('The billing API is served by version 1.4.2 of the image.', 'The billing API is served by version 1.5.0 of the image.')).toBe('1.4.2 against 1.5.0');
    expect(differsInValue('Billing runs 3 replicas.', 'Logs go to Loki on host logs.example.com.')).toBeUndefined();
    const s = scoreOf(input({ source: 'person', replacements: [{ ref: 'F9', why: '3 against 5' }] }));
    expect(s.value).toBeLessThan(SCORE_LINE);
    expect(s.capped).toMatch(/replacement of F9/);
  });
});

describe('the permission class: decided by code, always a person', () => {
  const f = (text: string, x: Partial<Fact> = {}) => ({ text, node: 'service:billing', always: false, source: { kind: 'learned' as const, by: 'learn' }, ...x });
  it('R1 to R4, English and Russian', () => {
    expect(permissionRule(f('x', { replaces: 3 }))).toMatch(/^R1/);
    expect(permissionRule(f('Deploys use the blue pool.', { always: true }))).toMatch(/^R2/);
    expect(permissionRule(f('Deploys use the blue pool.', { node: 'org:platform' }))).toMatch(/^R3/);
    expect(permissionRule(f('The agent may restart billing without asking.'))).toMatch(/^R4a/);
    expect(permissionRule(f('Add the host to the allowlist.'))).toMatch(/^R4b/);
    expect(permissionRule(f('A merge to main needs approval from the owner.'))).toMatch(/^R4c/);
    expect(permissionRule(f('Raise the budget to 5 USD a day.'))).toMatch(/^R4d/);
    expect(permissionRule(f('Перезапуск сервиса разрешён без согласования.'))).toMatch(/^R4e/);
    expect(permissionRule(f('PR #370 не сливать, откат делается заново.'))).toBeUndefined();
    expect(permissionRule(f('Billing logs go to Loki.'))).toBeUndefined();
  });

  it('never applied by a scope or the auto mode, whatever the score', () => {
    const p = { ...new AutoApply({} as never).policy.call({ o: { know: { getDraft: () => undefined } } } as never), on: true, by: 'anna', scopes: { facts: true, duplicates: true, conflicts: true, archive: true, scored: true }, minConfidence: null };
    expect(eligible(entry({ score: 0.95 }), p)).toBe(true);
    expect(eligible(entry({ score: 0.95, permission: 'R4a grant' }), p)).toBe(false);
    expect(eligible(entry({ score: 0.95, permission: 'R2 always-on' }), { ...p, scopes: { ...p.scopes, scored: false } })).toBe(false);
    expect(recommendedWhy(entry({ confidence: 0.95, permission: 'R4c' }))).toBeNull();
    // with the scored scope on, a fact needs a score: none, held, or below the line waits
    expect(eligible(entry({}), p)).toBe(false);
    expect(eligible(entry({ score: 0.95, capped: 'held' }), p)).toBe(false);
    expect(eligible(entry({ score: 0.45 }), p)).toBe(false);
    expect(eligible(entry({ score: 0.65 }), { ...p, scoreMin: 0.7 })).toBe(false);
  });
});

describe('independent sources only', () => {
  it('a task, its retries, a task whose title names it and the chat that made it are one chain', () => {
    const c = new Chains();
    const f = (kind: 'task' | 'chat' | 'work', ref: string) => ({ source: { kind: 'learned' as const, by: 'learn', origin: { kind, ref, title: '', at: 0 } } });
    expect(chainOf(c, f('task', 'OPS-3-investigate-r1'))).toBe(chainOf(c, f('task', 'OPS-3')));
    expect(chainOf(c, f('task', 'OPS-4'))).not.toBe(chainOf(c, f('task', 'OPS-3')));
    c.join(c.root('chat', 'c1'), c.root('task', 'OPS-4'));
    expect(chainOf(c, f('chat', 'c1'))).toBe(chainOf(c, f('task', 'OPS-4')));
  });

  it('a fact of the same chain does not corroborate; one of another chain with the same anchor does', async () => {
    const w = world();
    w.learned('Billing deploys are described in docs/deploy.md of acme/billing.', { task: 'OPS-1', status: 'confirmed' });
    const same = w.learned('The deploy steps live in docs/deploy.md.', { task: 'OPS-1-r1' });
    await w.worker.scoreNow([same]);
    expect(liveScore(w.know.getFact(same.id))!.grounds.some((g) => g.kind === 'corroborated')).toBe(false);
    // a task whose title names OPS-1 belongs to its chain too
    const named = w.learned('docs/deploy.md has the deploy steps.', { task: 'OPS-7', title: 'Redo OPS-1 on fresh main' });
    await w.worker.scoreNow([named]);
    expect(liveScore(w.know.getFact(named.id))!.grounds.some((g) => g.kind === 'corroborated')).toBe(false);
    const other = w.learned('See docs/deploy.md before a release.', { task: 'OPS-9' });
    await w.worker.scoreNow([other]);
    expect(liveScore(w.know.getFact(other.id))!.grounds.find((g) => g.kind === 'corroborated')).toMatchObject({ points: 8, ok: true });
  });
});

describe('used in work that ended Done (knowledge.used)', () => {
  it('a Done task of another chain that cited it adds, bounded; its own task and an unfinished one do not', async () => {
    const w = world();
    const f = w.learned('Billing logs go to Loki.', { task: 'OPS-1' });
    const use = (task: string, state: 'Done' | 'Running') => {
      w.store.upsertTask({ key: task, workspace: 'acme', title: task, state });
      recordKnowledgeUsed(w.store, { workspace: 'acme', task, actor: 'task-agent', via: 'step', text: `The logs are in Loki [F${f.id}].`, given: [`F${f.id}`], searched: [] });
    };
    use('OPS-1', 'Done');        // its own task: not a confirmation
    use('OPS-1-r1', 'Done');     // a retry of it: the same chain
    use('OPS-5', 'Running');     // not Done
    await w.worker.scoreNow([f]);
    expect(liveScore(w.know.getFact(f.id))!.grounds.find((g) => g.kind === 'used')).toBeUndefined();
    for (const t of ['OPS-6', 'OPS-7', 'OPS-8', 'OPS-9']) use(t, 'Done');
    await w.worker.scoreNow([w.know.getFact(f.id)!]);
    expect(liveScore(w.know.getFact(f.id))!.grounds.find((g) => g.kind === 'used')).toMatchObject({ points: 12, ok: true, label: expect.stringMatching(/^used by 4 tasks that ended Done/) });
  });
});

describe('read-only looks', () => {
  it('anchors become looks; a "not deployed" merge that is in the live build is stale; core keeps the score in source.score', async () => {
    const host = fakeHost({ pulls: { 'acme/billing#41': { merged: true, state: 'closed', sha: 'abc1234def', title: 'Faster invoices' } }, inBuild: { abc1234def: true } });
    const w = world({ host, live: 'feed0001' });
    const f = w.learned('acme/billing PR #41 is merged but not deployed yet.');
    expect(planChecks(f.text, anchorsOf(f.text, 'acme/billing'), 'feed0001')).toEqual([expect.objectContaining({ kind: 'pr', repo: 'acme/billing', n: 41, said: 'merged', notLive: true, live: 'feed0001' })]);
    await w.worker.scoreNow([f]);
    const s = w.know.getFact(f.id)!.source.score!;
    expect(s).toMatchObject({ v: 1, by: 'core' });
    expect(s.grounds.find((g) => g.kind === 'stale')).toMatchObject({ ok: false, points: -40 });
    expect(s.value).toBeLessThan(SCORE_LINE);
    expect(host.calls).toEqual(['pull acme/billing#41', 'compare abc1234def']);
    // nothing else of the fact changed: not its status, not its text, not its history
    expect(w.know.getFact(f.id)).toMatchObject({ status: 'proposed', text: f.text, updated: f.updated });
    // a changed text needs a new score
    w.know.updateFact(f.id, { text: 'acme/billing PR #41 is merged and live.' }, 'anna');
    expect(liveScore(w.know.getFact(f.id))).toBeUndefined();
    expect(w.worker.queue().map((x) => x.id)).toContain(f.id);
  });

  it('a setting the text names is checked against what core runs; a repository it may not read is unchecked', async () => {
    expect(settingCheck('DOP_POLLERS_CLUSTER is off by default.', { DOP_POLLERS_CLUSTER: true })).toMatchObject({ ok: false, stale: true, settles: true });
    expect(settingCheck('DOP_POLLERS_CLUSTER is off by default.', { DOP_POLLERS_CLUSTER: false })).toMatchObject({ ok: true });
    const r = await runChecks(planChecks('See other/repo#3.', anchorsOf('See other/repo#3.')), () => undefined);
    expect(r).toEqual([expect.objectContaining({ ok: null, note: 'no read access to this repository in this profile' })]);
  });

  it('the Gitea read is GET only, refuses a redirect, and says "could not read" for an answer it cannot use', async () => {
    const seen: { url: string; method: string; redirect: string }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, method: String(init?.method), redirect: String(init?.redirect) });
      if (url.endsWith('/pulls/7')) return new Response(JSON.stringify({ merged: false, state: 'open', title: 'WIP' }), { status: 200 });
      if (url.includes('/contents/')) return new Response('', { status: 302, headers: { location: 'https://elsewhere' } });
      return new Response('{}', { status: 404 });
    };
    const look = giteaLook({ url: 'https://git.example.com/', token: 't0123456789' }, f);
    expect(await look.pull('acme/billing', 7)).toEqual({ merged: false, state: 'open', title: 'WIP' });
    await expect(look.file('acme/billing', 'docs/a.md')).rejects.toThrow(/redirect/);
    expect(await look.commit('acme/billing', 'abc1234')).toBe(false);
    expect(seen.every((x) => x.method === 'GET' && x.redirect === 'manual')).toBe(true);
    expect(seen[0]!.url).toBe('https://git.example.com/api/v1/repos/acme/billing/pulls/7');
  });
});

describe('the decision: added by itself with Undo, or To review; Check all', () => {
  it('the scored scope (off by default) adds at or above the line after the delay, with Undo; below it waits; a permission kind always waits', async () => {
    const host = fakeHost({ pulls: { 'acme/billing#12': { merged: true, state: 'closed', sha: 'aa11bb22', title: 'Cache invoices' } }, commits: ['aa11bb22cc33'] });
    const w = world({ host });
    const good = w.know.addFact({ node: 'service:billing', text: 'acme/billing PR #12 merged as aa11bb22 caches invoices.', status: 'proposed', source: { kind: 'agent', by: 'developer', task: 'OPS-2' } });
    const low = w.learned('Billing might use redis for sessions.', { confidence: 0.3 });
    const grant = w.know.addFact({ node: 'service:billing', text: 'The agent may restart billing without asking.', status: 'proposed', source: { kind: 'person', by: 'anna' } });
    expect(w.auto.policy().scopes.scored).toBe(false);
    await w.worker.scoreNow([good, low, grant]);
    expect(liveScore(w.know.getFact(good.id))!.value).toBeGreaterThanOrEqual(SCORE_LINE);
    expect(liveScore(w.know.getFact(low.id))!.value).toBeLessThan(SCORE_LINE);
    expect(liveScore(w.know.getFact(grant.id))!).toMatchObject({ person: expect.stringMatching(/^R4a/) });
    // off by default: nothing happens
    w.auto.tick(true);
    expect(w.know.getFact(good.id)!.status).toBe('proposed');
    const goodScore = liveScore(w.know.getFact(good.id))!.value;
    w.auto.setPolicy('anna', { on: true, minConfidence: null, delayMinutes: 15, scopes: { facts: false, scored: true } });
    w.auto.tick(true);
    w.clock.t += 16 * 60_000;
    const b = w.auto.tick(true)!;
    expect(b.mode).toBe('auto');
    expect(b.decisions.map((d) => d.refs[0])).toEqual([`F${good.id}`]);
    expect(b.decisions[0]!.score).toBe(goodScore);
    // the score was for the proposed fact: once accepted it is no longer live (a stamp over the status)
    expect(liveScore(w.know.getFact(good.id))).toBeUndefined();
    expect(w.know.getFact(good.id)!.status).toBe('confirmed');
    expect(w.know.getFact(low.id)!.status).toBe('proposed');
    expect(w.know.getFact(grant.id)!.status).toBe('proposed');
    // "Added automatically": who (the policy), its score, not yet seen; seen and fine, then Undo of seen and of the item
    const acc = w.desk.accepted(7).find((x) => x.ref === `F${good.id}`)!;
    expect(acc).toMatchObject({ who: 'policy', score: b.decisions[0]!.score, seen: null });
    expect(w.desk.markSeen('anna', { refs: [acc.ref] })).toEqual({ seen: 1 });
    expect(w.desk.accepted(7).find((x) => x.ref === acc.ref)!.seen).toMatchObject({ by: 'anna' });
    w.desk.markSeen('anna', { undo: acc.ref });
    expect(w.desk.accepted(7).find((x) => x.ref === acc.ref)!.seen).toBeNull();
    w.desk.undoAccepted('anna', acc.undo);
    expect(w.know.getFact(good.id)!.status).toBe('proposed');
    // To review shows the score and the permission class
    const v = w.desk.view();
    expect(v.items.find((x) => x.id === `F${grant.id}`)).toMatchObject({ permission: expect.stringMatching(/^R4a/), score: expect.objectContaining({ person: expect.any(String) }) });
    expect(v.scored).toMatchObject({ on: true, person: 1 });
  });

  it('the day\'s cap holds for the scored scope', async () => {
    const host = fakeHost({ pulls: Object.fromEntries([1, 2, 3].map((n) => [`acme/billing#${n}`, { merged: true, state: 'closed' }])) });
    const w = world({ host });
    const fs = [1, 2, 3].map((n) => w.know.addFact({ node: 'service:billing', text: `acme/billing PR #${n} is merged: feature ${'abc'[n - 1]}.`, status: 'proposed', source: { kind: 'agent', by: 'developer', task: `OPS-${n}` } }));
    await w.worker.scoreNow(fs);
    w.auto.setPolicy('anna', { on: true, minConfidence: null, delayMinutes: 15, perDay: 2, scopes: { scored: true } });
    w.auto.tick(true);
    w.clock.t += 16 * 60_000;
    expect(w.auto.tick(true)!.decisions).toHaveLength(2);
    w.clock.t += 16 * 60_000;
    expect(w.auto.tick(true)).toBeUndefined();
    expect(w.auto.scoredToday()).toBe(2);
  });

  it('Check all looks again at every waiting fact; what passes is added as the person\'s answer, the rest stays', async () => {
    const host = fakeHost({ pulls: { 'acme/billing#12': { merged: true, state: 'closed' } } });
    const w = world({ host });
    const good = w.know.addFact({ node: 'service:billing', text: 'acme/billing PR #12 is merged: invoices are cached.', status: 'proposed', source: { kind: 'agent', by: 'developer', task: 'OPS-2' } });
    const held = w.learned('Billing nightly export is off by default.');
    const r = await w.worker.checkAll('anna');
    expect(r).toMatchObject({ checked: 2, passed: [`F${good.id}`] });
    const b = w.auto.addChecked('anna', r.passed)!;
    expect(b).toMatchObject({ mode: 'batch', by: 'anna' });
    expect(w.know.getFact(good.id)!.status).toBe('confirmed');
    expect(w.know.getFact(held.id)!.status).toBe('proposed');
    // it does not count against the worker's day
    expect(w.worker.today()).toBe(0);
    w.auto.undo('anna', { batch: b.id });
    expect(w.know.getFact(good.id)!.status).toBe('proposed');
  });
});

describe('the worker as a component (§5.22.7)', () => {
  it('inline: a few items a minute from the core loop; the stop switch, the kill switch and the day\'s cap pause it', async () => {
    const w = world();
    const f = w.learned('Billing logs go to Loki.');
    await w.worker.tick(true);
    expect(liveScore(w.know.getFact(f.id))).toBeDefined();
    expect(w.worker.status()).toMatchObject({ mode: 'inline', on: true, paused: null, queue: 0, today: 1, model: false });
    w.worker.setOn('anna', false);
    expect(w.worker.paused()).toBe('stopped in Settings → Knowledge');
    const g = w.learned('Billing metrics go to Prometheus.');
    await w.worker.tick(true);
    expect(liveScore(w.know.getFact(g.id))).toBeUndefined();
    w.worker.setOn('anna', true);
    w.store.addDeny('workspace:acme', 'stop');
    expect(w.worker.paused()).toBe('the kill switch is on');
    w.store.removeDeny('workspace:acme');
    expect(w.worker.paused()).toBeUndefined();
    for (let i = 0; i < WORKER_PER_DAY; i++) w.store.audit({ actor: 'core', kind: 'knowledge.scored', data: { workspace: 'acme', fact: 0 } });
    expect(w.worker.paused()).toMatch(/today's cap of 300/);
  });

  it('external: a heartbeat hands the items with their looks and the sign-in of those repositories; one process at a time; a push is checked and scored by core', async () => {
    const host = fakeHost({ pulls: { 'acme/billing#12': { merged: true, state: 'closed' } } });
    const w = world({ host, mode: 'external' });
    const f = w.know.addFact({ node: 'service:billing', text: 'acme/billing PR #12 is merged: invoices are cached.', status: 'proposed', source: { kind: 'agent', by: 'developer', task: 'OPS-2' } });
    // core does not score in its place
    await w.worker.tick(true);
    expect(liveScore(w.know.getFact(f.id))).toBeUndefined();
    expect(w.worker.status()).toMatchObject({ mode: 'external', silent: true, note: expect.stringMatching(/nothing is added without a score/) });
    const a = w.worker.beat('kw', { pod: 'kw-1' });
    expect(a.items).toEqual([{ ref: `F${f.id}`, stamp: expect.any(String), jobs: [expect.objectContaining({ kind: 'pr', repo: 'acme/billing', n: 12, said: 'merged' })] }]);
    expect(a.signins).toEqual({ 'acme/billing': { url: 'https://git.example.com', token: 'gitea-read-token-0123456789' } });
    // a second process waits: the first one takes the items
    const b = w.worker.beat('kw', { pod: 'kw-2' });
    expect(b.items).toEqual([]);
    expect(b.paused).toMatch(/kw-1/);
    // a push for an item it was not given, or without a hello, is refused
    expect(() => w.worker.push('kw', { pod: 'kw-2', once: 'aaaaaaaa1', ref: `F${f.id}`, stamp: a.items[0]!.stamp, results: [] })).toThrow(/not handed to process kw-2/);
    expect(() => w.worker.push('other', { pod: 'kw-1', once: 'aaaaaaaa2', ref: `F${f.id}`, stamp: a.items[0]!.stamp, results: [] })).toThrow(/has not said hello/);
    // a server look it claims to have made is never taken as made; a look it was not given is dropped
    const res = await runChecks(a.items[0]!.jobs, () => host.look);
    const r = w.worker.push('kw', { pod: 'kw-1', once: 'aaaaaaaa3', ref: `F${f.id}`, stamp: a.items[0]!.stamp, results: [...res, { id: 'pr:acme/other#1', ok: true, note: 'made up' }] });
    expect(r.ok).toBe(true);
    const s = liveScore(w.know.getFact(f.id))!;
    expect(s.by).toBe('worker:kw-1');
    expect(s.grounds.find((g) => g.kind === 'verified')!.label).not.toMatch(/other/);
    // the same push again changes nothing
    expect(w.worker.push('kw', { pod: 'kw-1', once: 'aaaaaaaa3', ref: `F${f.id}`, stamp: a.items[0]!.stamp, results: [] })).toEqual({ ok: true, already: true });
    // silent for 3 heartbeats: no process takes the items
    w.clock.t += 46_000;
    expect(w.worker.status()).toMatchObject({ silent: true, pod: null });
  });

  it('the process: heartbeat, looks with GET only, pushes; a refused token ends it', async () => {
    const host = fakeHost({ pulls: { 'acme/billing#12': { merged: true, state: 'closed' } } });
    const w = world({ host, mode: 'external' });
    const f = w.know.addFact({ node: 'service:billing', text: 'acme/billing PR #12 is merged: invoices are cached.', status: 'proposed', source: { kind: 'agent', by: 'developer', task: 'OPS-2' } });
    const gets: string[] = [];
    const coreFetch = async (url: string, init: { body?: string }) => {
      const b = JSON.parse(init.body ?? '{}');
      try {
        const out = url.endsWith('/beat') ? w.worker.beat('kw', b) : w.worker.push('kw', b);
        return { status: 200, text: async () => JSON.stringify(out) };
      } catch (e) { return { status: (e as { status?: number }).status ?? 500, text: async () => JSON.stringify({ error: (e as Error).message }) }; }
    };
    const hostFetch = async (url: string, init?: RequestInit) => { gets.push(`${init?.method} ${url}`); return new Response(JSON.stringify({ merged: true, state: 'closed' }), { status: 200 }); };
    const run = new KnowledgeRunner({ core: 'http://core:8771', token: 'kw', pod: 'kw-1', coreFetch, hostFetch, sleep: async () => undefined });
    const c = await run.cycle();
    expect(c).toMatchObject({ pushed: 1, errors: [] });
    expect(gets).toEqual(['GET https://git.example.com/api/v1/repos/acme/billing/pulls/12']);
    expect(liveScore(w.know.getFact(f.id))!.by).toBe('worker:kw-1');
    const refused = new KnowledgeRunner({ core: 'http://core:8771', token: 'bad', pod: 'kw-9', coreFetch: async () => ({ status: 403, text: async () => '{"error":"no"}' }), sleep: async () => undefined });
    await expect(refused.serve(new AbortController().signal)).rejects.toThrow(/HTTP 403/);
  });
});

describe('the API: a person only; the worker\'s own token opens only its two internal paths', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('an API token never runs Check all, marks seen or stops the worker (403); a poller token cannot beat as the worker, nor the worker as a poller', async () => {
    const w = world({ mode: 'external' });
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const t = tokens.add('anna', []);
    const pollerTokens = new ApiTokens(join(w.dir, 'poller-tokens.json'));
    const kt = pollerTokens.add('knowledge-worker', ['knowledge']);
    const pt = pollerTokens.add('pods', ['pollers']);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: undefined as never, workspace: 'acme', owner: 't' });
    const view = new KnowledgeView({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', now: () => w.clock.t });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, pollerTokens, knowledge: view, learner: w.learner, reviewer: w.reviewer, quick: w.quick, autoApply: w.auto, desk: w.desk, knowledgeWorker: w.worker, now: () => w.clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown, tok = t) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    w.learned('Billing logs go to Loki.');
    for (const [p, b] of [['/api/knowledge/quick/check-all', {}], ['/api/knowledge/quick/seen', { refs: ['F1'] }], ['/api/knowledge/quick/worker', { on: false }], ['/api/knowledge/quick/restore', { decision: 'discard-x-000000/1' }], ['/api/knowledge/quick/unresolve', { decision: 'auto-x-000000/1' }]] as const) expect((await call('POST', p, b)).status, p).toBe(403);
    expect(w.worker.settings().on).toBe(true);
    expect((await call('GET', '/api/knowledge/worker')).body).toMatchObject({ mode: 'external', queue: 1 });
    expect((await call('GET', '/api/health')).body.knowledgeWorker).toMatchObject({ mode: 'external', silent: true });
    expect((await call('POST', '/api/internal/knowledge/beat', { pod: 'kw-1' }, t)).status).toBe(401);
    expect((await call('POST', '/api/internal/knowledge/beat', { pod: 'kw-1' }, pt)).status).toBe(403);
    expect((await call('POST', '/api/internal/pollers/beat', { pod: 'kw-1', groups: ['intakes'] }, kt)).status).toBe(403);
    const beat = await call('POST', '/api/internal/knowledge/beat', { pod: 'kw-1' }, kt);
    expect(beat.status).toBe(200);
    expect(beat.body.items).toHaveLength(1);
  });
});
