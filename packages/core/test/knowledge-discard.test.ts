/**
 * Auto-discard (SPEC §5.22.8): the four rules, what is never discarded, Bring back with its audit rows, the setting,
 * rule 4's model only for what the patterns left; and the second-opinion disagreements the arbiter and a live read settle.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import {
  AutoApply, DISCARD_BELOW, KnowledgeWorker, Learner, OneOffModel, QUICK_SYSTEM, QuickReview, Reviewer, ScriptedModel, SCORE_V, discardReason, itemStamp, oneOffByRule, type RepoLook,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform, repos: [{ host: gitea, repo: acme/billing, credential: gitea-ro }] }`,
].join('\n---\n');
const HOUR = 3_600_000;

function world(o: { pulls?: Record<string, { merged: boolean; state: string; sha?: string } | null>; inBuild?: Record<string, boolean>; live?: string; oneOff?: (ids: string[]) => { id: string; kind: string; reason: string }[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kdiscard-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  const clock = { t: Date.UTC(2026, 11, 30, 12) };
  const store = memState({ now: () => clock.t });
  const know = store.knowledge('acme');
  const asked: string[][] = [];
  const model = new ScriptedModel({
    structured: {
      report: (r) => {
        if (r.system === QUICK_SYSTEM) return { questions: [] };
        if (r.prompt.startsWith('NOTE ')) { const ids = [...r.prompt.matchAll(/^NOTE (F\d+):/gm)].map((m) => m[1]!); asked.push(ids); return { notes: o.oneOff?.(ids) ?? ids.map((id) => ({ id, kind: 'knowledge', reason: '' })) }; }
        return { verdict: 'edit', why: '', fields: [], groups: [] };
      },
    },
    costUsd: 0.001,
  });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model, now: () => clock.t });
  const auto = new AutoApply({ store, know, workspace: 'acme', quick, reviewer, now: () => clock.t });
  const calls: string[] = [];
  const look: RepoLook = {
    pull: async (repo, n) => { calls.push(`pull ${repo}#${n}`); return o.pulls?.[`${repo}#${n}`] ?? null; },
    commit: async () => false, tag: async () => false, file: async () => false,
    inBuild: async (_r, _l, sha) => o.inBuild?.[sha],
  };
  const oneOff = new OneOffModel({ store, know, workspace: 'acme', model, modelName: () => 'claude-haiku-5', now: () => clock.t });
  const worker = new KnowledgeWorker({ store, know, workspace: 'acme', catalogue: () => cat, mode: 'inline', quick, auto, oneOff, now: () => clock.t, lookFor: (r) => (r === 'acme/billing' ? look : undefined), live: () => o.live });
  const learned = (text: string, x: { task?: string; status?: 'proposed' | 'confirmed'; kind?: 'learned' | 'person' } = {}) =>
    know.addFact({ node: 'service:billing', text, status: x.status ?? 'proposed', source: x.kind === 'person' ? { kind: 'person', by: 'anna' } : { kind: 'learned', by: 'learn', task: x.task ?? 'OPS-1', confidence: 0.7, origin: { kind: 'task', ref: x.task ?? 'OPS-1', title: 't', at: clock.t - HOUR }, learnedKind: 'howto' } });
  return { store, know, auto, worker, oneOff, clock, learned, asked, calls };
}

describe('rule 4 by pattern: a one-off event or development chatter, English and Russian', () => {
  it('names the event; a text that also says how something works is knowledge', () => {
    expect(oneOffByRule('PR #412 was merged into main.')).toMatch(/pull request/);
    expect(oneOffByRule('The work item for the billing alerts was marked done.')).toMatch(/marked done/);
    expect(oneOffByRule('Tests were run on the M5 runner and passed.')).toMatch(/run once/);
    expect(oneOffByRule('PRs #501-#505 track the knowledge worker.')).toMatch(/track/);
    expect(oneOffByRule('PR #41 смержен в main.')).toMatch(/слит/);
    expect(oneOffByRule('Задача по алертам отмечена как сделанная.')).toMatch(/отмечена/);
    // knowledge, even with a pull request in it
    expect(oneOffByRule('Billing deploys must go through the release job; PR #41 was merged to add it.')).toBeUndefined();
    expect(oneOffByRule('Billing logs go to Loki under the billing label.')).toBeUndefined();
    expect(oneOffByRule('Секреты биллинга хранятся в Vault, PR #9 смержен.')).toBeUndefined();
  });
});

describe('the four rules', () => {
  it('a duplicate of an accepted fact on the same node, linked; a different number is never a duplicate', () => {
    const w = world();
    const kept = w.learned('Billing logs go to Loki.', { status: 'confirmed' });
    const accepted = [{ f: w.know.getFact(kept.id)! }];
    const dup = w.learned('billing logs go to loki');
    expect(discardReason({ fact: dup, score: undefined, accepted, dups: new Map(), rec: null, below: DISCARD_BELOW })).toEqual({ rule: 'duplicate', why: `duplicate of F${kept.id}`, link: `F${kept.id}` });
    // the review's group says so too, but the texts differ in a value: a possible replacement, never a duplicate
    const t1 = w.learned('Billing keeps 30 days of logs.', { status: 'confirmed' });
    const t2 = w.learned('Billing keeps 14 days of logs.');
    expect(discardReason({ fact: t2, score: undefined, accepted: [{ f: t1 }], dups: new Map([[`F${t2.id}`, [`F${t1.id}`]]]), rec: null, below: DISCARD_BELOW })).toBeUndefined();
  });

  it('contradicted by a live read; a low score only when the review says drop too; a person\'s words never', async () => {
    const w = world({ pulls: { 'acme/billing#41': { merged: true, state: 'closed', sha: 'abc1234def' } }, inBuild: { abc1234def: true }, live: 'feed0001' });
    const stale = w.learned('acme/billing PR #41 is not deployed yet: wait before using the new invoice API.');
    await w.worker.scoreNow([stale]);
    const f = w.know.getFact(stale.id)!;
    expect(discardReason({ fact: f, score: f.source.score, accepted: [], dups: new Map(), rec: null, below: DISCARD_BELOW })).toMatchObject({ rule: 'contradicted', why: expect.stringContaining('contradicted by a live read') });
    const low = w.learned('Billing might use Redis for something.');
    const lowF = w.know.setScore(low.id, { value: 0.12, grounds: [], unchecked: [], v: SCORE_V, by: 'core', at: w.clock.t, stamp: itemStamp(w.know.getFact(low.id)!) });
    expect(discardReason({ fact: lowF, score: lowF.source.score, accepted: [], dups: new Map(), rec: null, below: DISCARD_BELOW })).toBeUndefined();
    expect(discardReason({ fact: lowF, score: lowF.source.score, accepted: [], dups: new Map(), rec: 'reject', below: DISCARD_BELOW })).toMatchObject({ rule: 'low-score', why: 'low score 0.12, and dop\'s review says drop' });
    expect(discardReason({ fact: lowF, score: lowF.source.score, accepted: [], dups: new Map(), rec: 'reject', below: 0.1 })).toBeUndefined();
    const said = w.learned('PR #412 was merged into main.', { kind: 'person' });
    expect(discardReason({ fact: said, score: undefined, accepted: [], dups: new Map(), rec: 'reject', below: DISCARD_BELOW })).toBeUndefined();
  });
});

describe('discarded automatically, with Bring back', () => {
  it('drops the drafts in one batch with the reason and audit rows; Bring back puts it under To review again', async () => {
    const w = world();
    const kept = w.learned('Billing logs go to Loki.', { status: 'confirmed' });
    const dup = w.learned('Billing logs go to Loki!');
    const event = w.learned('PR #412 was merged into main.');
    const good = w.learned('Billing alerts page the platform on-call.');
    const b = await w.worker.discardNow();
    expect(b?.mode).toBe('discard');
    expect(w.know.getFact(dup.id)!.status).toBe('retired');
    expect(w.know.getFact(event.id)!.status).toBe('retired');
    expect(w.know.getFact(good.id)!.status).toBe('proposed');
    const list = w.auto.discarded();
    expect(list.map((x) => [x.ref, x.rule])).toEqual(expect.arrayContaining([[`F${dup.id}`, 'duplicate'], [`F${event.id}`, 'one-off']]));
    expect(list.find((x) => x.ref === `F${dup.id}`)).toMatchObject({ why: `duplicate of F${kept.id}`, link: `F${kept.id}`, undone: null });
    expect(w.store.auditOf(['knowledge.auto.discard']).map((r) => (r.data as { fact: string }).fact).sort()).toEqual([`F${dup.id}`, `F${event.id}`].sort());
    // the model was asked only about what the patterns left (the good one), once
    expect(w.asked).toEqual([[`F${good.id}`]]);
    await w.worker.discardNow();
    expect(w.asked.length).toBe(1);
    // Bring back
    const key = list.find((x) => x.ref === `F${event.id}`)!.key;
    expect(w.auto.restore('anna', key)).toMatchObject({ restored: true });
    expect(w.know.getFact(event.id)!.status).toBe('proposed');
    expect(w.store.auditOf(['knowledge.auto.restore'])[0]).toMatchObject({ actor: 'anna', data: expect.objectContaining({ fact: `F${event.id}`, rule: 'one-off' }) });
    expect(() => w.auto.restore('anna', key)).toThrow(/brought back already/);
    expect(w.auto.discarded().find((x) => x.key === key)!.undone).toMatchObject({ by: 'anna' });
  });

  it('the model\'s one-off verdict discards; the setting turns it off; the kill switch stops it', async () => {
    const w = world({ oneOff: (ids) => ids.map((id) => ({ id, kind: 'one-off', reason: 'a status note about one release' })) });
    const note = w.learned('The 1.4 release notes went out to the team channel.');
    w.auto.setPolicy('anna', { discard: false });
    expect(await w.worker.discardNow()).toBeUndefined();
    expect(w.auto.policy()).toMatchObject({ discard: false, discardBelow: DISCARD_BELOW });
    w.auto.setPolicy('anna', { discard: true, discardBelow: 0.3 });
    expect(() => w.auto.setPolicy('anna', { discardBelow: 0.9 })).toThrow(/0 to 0.5/);
    w.store.addDeny('workspace:acme', 'stop');
    expect(await w.worker.discardNow()).toBeUndefined();
    w.store.removeDeny('workspace:acme');
    const plan = () => w.worker.discardPlan().map((x) => x.reason.why);
    await w.worker.discardNow();
    expect(w.know.getFact(note.id)!.status).toBe('retired');
    expect(plan()).toEqual([]);
    expect(w.auto.discarded()[0]!.why).toBe('one-off event (the model): a status note about one release');
  });

  it('the default is on, at 0.20', () => {
    const w = world();
    expect(w.auto.policy()).toMatchObject({ discard: true, discardBelow: 0.2 });
  });
});

describe('second opinions the arbiter and a live read settle', () => {
  const seed = (w: ReturnType<typeof world>, ref: string, side: 'decision' | 'second') => {
    const id = 'auto-mjq0a0-a1b2c3';
    w.know.setDraft(`X:${id}`, {
      id, mode: 'auto', by: 'anna', at: w.clock.t - HOUR, skipped: [], decisions: [{
        n: 1, id: ref, question: 'Keep this fact?', answer: 'accept', label: 'Yes', action: 'accept', scope: 'facts', group: 'accept', refs: [ref], recommended: true, confidence: 0.9, why: '',
        alternatives: [{ id: 'reject', label: 'No', action: 'reject' }], before: [], after: [], at: w.clock.t - HOUR,
        opinion: { verdict: 'disagree', reason: 'looks stale', score: 0.7, suggest: 'reject', evidence: [], model: 'm', costUsd: 0, at: w.clock.t - HOUR, state: 'open', arbiter: { side, reason: 'r', confidence: 0.9, model: 'm', costUsd: 0, at: w.clock.t - 30 * 60_000, by: 'arbiter' } },
      }],
    });
    return `${id}/1`;
  };
  it('the arbiter sides with the decision and a fresh read holds: kept, listed, Undo opens it again; no read: it waits for a person', async () => {
    const w = world({ pulls: { 'acme/billing#41': { merged: true, state: 'closed' } } });
    const f = w.learned('acme/billing PR #41 added the invoice retry; its merge is what enables retries.', { status: 'confirmed' });
    const key = seed(w, `F${f.id}`, 'decision');
    const done = await w.worker.resolveNow();
    expect(done).toEqual([expect.objectContaining({ key, action: 'kept', why: expect.stringContaining('a live read holds') })]);
    expect(w.auto.decision(key)!.d.opinion).toMatchObject({ state: 'kept', by: 'policy' });
    expect(w.worker.resolved().map((r) => r.key)).toEqual([key]);
    w.worker.unresolve('anna', key, () => {});
    expect(w.auto.decision(key)!.d.opinion!.state).toBe('open');
    expect(w.store.auditOf(['knowledge.auto.unresolve'])).toHaveLength(1);
    // a fact nothing can read stays for a person
    const w2 = world();
    const g = w2.learned('Billing alerts page the platform on-call.', { status: 'confirmed' });
    const k2 = seed(w2, `F${g.id}`, 'decision');
    expect(await w2.worker.resolveNow()).toEqual([]);
    expect(w2.auto.decision(k2)!.d.opinion!.state).toBe('open');
  });
  it('the arbiter sides with the second opinion, and the read disagrees with the decision: corrected with Undo; a read that holds: a real conflict, left', async () => {
    const w = world({ pulls: { 'acme/billing#41': { merged: false, state: 'open' } } });
    const f = w.learned('acme/billing PR #41 is merged.', { status: 'confirmed' });
    const key = seed(w, `F${f.id}`, 'second');
    const corrected: string[] = [];
    (w.auto as unknown as { correct: AutoApply['correct'] }).correct = (by, k, answer) => { corrected.push(`${by} ${k} ${answer}`); return { id: 'correction-x-000000' } as never; };
    const done = await w.worker.resolveNow();
    expect(corrected).toEqual([`dop:auto-resolve ${key} reject`]);
    expect(done[0]).toMatchObject({ action: 'corrected', batch: 'correction-x-000000' });
    const undone: string[] = [];
    w.worker.unresolve('anna', key, (b) => undone.push(b));
    expect(undone).toEqual(['correction-x-000000']);
    const w2 = world({ pulls: { 'acme/billing#41': { merged: true, state: 'closed' } } });
    const g = w2.learned('acme/billing PR #41 is merged.', { status: 'confirmed' });
    seed(w2, `F${g.id}`, 'second');
    expect(await w2.worker.resolveNow()).toEqual([]);
  });
});
