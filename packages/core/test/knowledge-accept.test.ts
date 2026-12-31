/**
 * Accept all recommended and the standing auto-apply policy (SPEC §5.6.9), the second opinion (SPEC §5.6.10): the
 * batch mapping, undo of a batch and of one item, the policy's scopes and delay, the second opinion's verdicts, its
 * auto-correction only on auto-applied decisions, its budget; API tokens never act.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  ARBITER_SYSTEM, Arbiter, AUTO_DEFAULTS, ApiServer, ApiTokens, AutoApply, CORRECT_MIN, KnowledgeView, Learner, Operator, QUICK_SYSTEM, QuickReview, Reviewer, SECOND_RUN_USD, SECOND_SYSTEM, ScriptedModel, SecondOpinion,
  NEEDS_ROWS, RECOMMENDED_MIN, eligible, parseOpinions, parsePolicy, planOf, recommendedWhy, usageView, type RecEntry, type StructuredRequest,
} from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform }`,
].join('\n---\n');
const HOUR = 3_600_000;

type Script = (r: StructuredRequest) => unknown;
function world(o: { second?: Script; arbiter?: Script; costUsd?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kaccept-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  const clock = { t: Date.UTC(2026, 11, 20, 12) };
  const store = memState({ now: () => clock.t });
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({
    structured: { report: (r) => { requests.push(r); if (r.system === SECOND_SYSTEM) return (o.second ?? (() => ({ opinions: [] })))(r); if (r.system === ARBITER_SYSTEM) return (o.arbiter ?? (() => ({ verdicts: [] })))(r); return r.system === QUICK_SYSTEM ? { questions: [] } : { verdict: 'edit', why: '', fields: [], groups: [] }; } },
    costUsd: o.costUsd ?? 0.002,
  });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model, now: () => clock.t });
  const auto = new AutoApply({ store, know, workspace: 'acme', quick, reviewer, now: () => clock.t });
  const second = new SecondOpinion({ store, workspace: 'acme', auto, reviewer, learner, model, now: () => clock.t });
  const arbiter = new Arbiter({ store, know, workspace: 'acme', auto, second, learner, model, now: () => clock.t });
  const task = { kind: 'task' as const, ref: 'acme/billing#25', title: 'Move CI to the new runner', at: clock.t - HOUR };
  const learned = (text: string, confidence: number) => know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: task.ref, confidence, origin: task, learnedKind: 'howto' } as never });
  const fact = (text: string, status: 'proposed' | 'confirmed' = 'proposed', kind: 'agent' | 'person' = 'agent', confidence?: number) =>
    know.addFact({ node: 'service:billing', text, status, source: { kind, by: kind === 'person' ? 'anna' : 'core', ...(confidence !== undefined ? { confidence } : {}) } as never });
  return { cat, store, know, learner, reviewer, quick, auto, second, arbiter, requests, clock, learned, fact };
}
const audits = (w: { store: RecordStateStore }, kind: string) => w.store.auditRows(0, 10_000).filter((r) => r.kind === kind);
const items = (es: RecEntry[]) => es.map((e) => ({ id: e.id, stamp: e.stamp }));

/** A sample: a conflict, a duplicate with a person's fact, sure learned facts of one task, an unsure one. */
function sample(w: ReturnType<typeof world>) {
  const ciA = w.fact('CI runs on runner ci-a.', 'confirmed', 'person');
  const ciB = w.know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-b.', status: 'proposed', replaces: ciA.id, source: { kind: 'agent', by: 'core', confidence: 0.9 } } as never);
  const d1 = w.fact('Logs go to Loki.', 'confirmed', 'person');
  const d2 = w.fact('logs go to loki');
  const sure = ['The CI cache lives in /var/cache/ci.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry.'].map((t) => w.learned(t, 0.92));
  const unsure = w.learned('billing may use redis for sessions', 0.3);
  return { ciA, ciB, d1, d2, sure, unsure };
}

describe('accept all recommended: the batch', () => {
  it('maps every recommendation to its group (a batch question by its parts); a person applies them in one audited batch', () => {
    const w = world();
    const s = sample(w);
    const v = w.auto.view();
    expect(v.counts).toEqual({ accept: 3, merge: 1, conflict: 1, reject: 1, archive: 0, correction: 0 });
    expect(v.entries.find((e) => e.group === 'conflict')).toMatchObject({ id: `G:F${s.ciA.id},F${s.ciB.id}`, answer: `keep-F${s.ciB.id}`, person: true, scope: 'conflicts' });
    expect(v.entries.find((e) => e.group === 'merge')).toMatchObject({ answer: 'merge', person: true, scope: 'duplicates' });
    expect(v.entries.find((e) => e.group === 'reject')).toMatchObject({ id: `F${s.unsure.id}`, answer: 'reject', scope: 'facts' });
    // the three sure learned facts are one quick question, three entries here
    expect(v.entries.filter((e) => e.group === 'accept').map((e) => e.id).sort()).toEqual(s.sure.map((f) => `F${f.id}`).sort());
    const b = w.auto.acceptAll('anna', { items: items(w.auto.plan()) });
    expect(b).toMatchObject({ mode: 'batch', by: 'anna' });
    expect(b.decisions).toHaveLength(6);
    expect(b.skipped).toEqual([]);
    for (const f of s.sure) expect(w.know.getFact(f.id)).toMatchObject({ status: 'confirmed', decidedBy: 'anna' });
    expect(w.know.getFact(s.unsure.id)!.status).toBe('retired');
    expect(w.know.getFact(s.ciA.id)!.status).toBe('retired');
    expect(w.know.getFact(s.d2.id)!.status).toBe('retired');
    expect(w.auto.plan()).toEqual([]);
    expect(audits(w, 'knowledge.autoapply.batch')).toHaveLength(1);
    expect(audits(w, 'knowledge.autoapply.batch')[0]!.data).toMatchObject({ mode: 'batch', applied: 6, groups: { accept: 3, merge: 1, conflict: 1, reject: 1, archive: 0 } });
    expect(audits(w, 'knowledge.autoapply.item')).toHaveLength(6);
    expect(audits(w, 'knowledge.autoapply.item').every((r) => r.actor === 'anna')).toBe(true);
  });

  it('applies only what the person saw: a changed one is skipped and said; nothing given is refused', () => {
    const w = world();
    const a = w.fact('Billing runs three replicas.', 'proposed', 'agent', 0.9);
    const c = w.fact('Billing owns the invoices table.', 'proposed', 'agent', 0.9);
    const seen = items(w.auto.plan());
    w.know.updateFact(c.id, { text: 'Billing owns the invoices and refunds tables.' }, 'bob');
    const b = w.auto.acceptAll('anna', { items: [...seen, { id: 'F999', stamp: 'x' }] });
    expect(b.decisions.map((d) => d.id)).toEqual([`F${a.id}`]);
    expect(b.skipped).toEqual(expect.arrayContaining([{ id: `F${c.id}`, why: expect.stringMatching(/changed since you saw it/) }, { id: 'F999', why: expect.stringMatching(/answered or changed/) }]));
    expect(w.know.getFact(c.id)!.status).toBe('proposed');
    expect(() => w.auto.acceptAll('anna', {})).toThrow(/items/);
  });

  it('undo: the whole batch puts everything back; one item alone; not after 7 days', () => {
    const w = world();
    const s = sample(w);
    const b = w.auto.acceptAll('anna', { items: items(w.auto.plan()) });
    const r = w.auto.undo('anna', { batch: b.id });
    expect(r.failed).toEqual([]);
    expect(r.done).toHaveLength(6);
    for (const f of [...s.sure, s.unsure, s.ciB, s.d2]) expect(w.know.getFact(f.id)!.status).toBe('proposed');
    expect(w.know.getFact(s.ciA.id)!.status).toBe('confirmed');
    expect(w.know.getFact(s.d1.id)).toMatchObject({ status: 'confirmed', text: 'Logs go to Loki.' });
    expect(w.auto.plan()).toHaveLength(6);
    // again, then one item alone
    const b2 = w.auto.acceptAll('anna', { items: items(w.auto.plan()) });
    const one = b2.decisions.find((d) => d.id === `F${s.unsure.id}`)!;
    expect(w.auto.undo('anna', { decision: `${b2.id}/${one.n}` }).done).toEqual([`${b2.id}/${one.n}`]);
    expect(w.know.getFact(s.unsure.id)!.status).toBe('proposed');
    expect(w.know.getFact(s.sure[0]!.id)!.status).toBe('confirmed');
    // an item changed since its decision is left and said
    w.know.updateFact(s.sure[0]!.id, { text: 'The CI cache lives in /srv/cache.' }, 'bob');
    const r2 = w.auto.undo('anna', { batch: b2.id });
    expect(r2.failed.map((f) => f.why).join()).toMatch(/changed since/);
    expect(w.know.getFact(s.sure[1]!.id)!.status).toBe('proposed');
    // older than 7 days
    const x = w.fact('Billing has a staging copy.', 'proposed', 'agent', 0.9);
    const b3 = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((e) => e.id === `F${x.id}`)) });
    w.clock.t += 7 * 86_400_000 + 1;
    expect(w.auto.undo('anna', { batch: b3.id }).failed[0]!.why).toMatch(/older than 7 days/);
    expect(audits(w, 'knowledge.autoapply.undo').length).toBe(4);
  });

  it('a hand answer is recorded as a decision with its undo', () => {
    const w = world();
    const a = w.fact('Billing runs three replicas.');
    const r = w.auto.answer('anna', { id: `F${a.id}`, answer: 'reject' }) as { batch: string };
    expect(w.know.getFact(a.id)!.status).toBe('retired');
    expect(w.auto.batch(r.batch)).toMatchObject({ mode: 'hand', decisions: [{ id: `F${a.id}`, recommended: false, action: 'reject' }] });
    w.auto.undo('anna', { batch: r.batch });
    expect(w.know.getFact(a.id)!.status).toBe('proposed');
    // a skip passes through (nothing recorded)
    w.auto.answer('anna', { id: `F${a.id}`, answer: 'skip' });
    expect(w.auto.batches().filter((b) => b.mode === 'hand')).toHaveLength(1);
  });
});

describe('the standing policy', () => {
  it('checks what a person sets; off by default', () => {
    expect(AUTO_DEFAULTS.on).toBe(false);
    expect(() => parsePolicy({ scopes: { nope: true } }, AUTO_DEFAULTS)).toThrow(/scopes/);
    expect(() => parsePolicy({ delayMinutes: 5 }, AUTO_DEFAULTS)).toThrow(/15 to 1440/);
    expect(() => parsePolicy({ minConfidence: 2 }, AUTO_DEFAULTS)).toThrow(/0 to 1/);
    expect(parsePolicy({ correct: true }, AUTO_DEFAULTS).correct).toBe(false); // no correction without the second opinion
    expect(parsePolicy({ second: true, correct: true, minConfidence: null }, AUTO_DEFAULTS)).toMatchObject({ second: true, correct: true, minConfidence: null });
  });

  it('scopes, confidence and a person\'s fact decide what is eligible', () => {
    const e = (x: Partial<RecEntry>): RecEntry => ({ id: 'F1', stamp: 's', scope: 'facts', group: 'accept', question: '', answer: 'accept', label: '', action: 'accept', refs: ['F1'], confidence: 0.9, why: '', person: false, alternatives: [], ...x });
    const p = { ...AUTO_DEFAULTS, on: true };
    expect(eligible(e({}), p)).toBe(true);
    expect(eligible(e({ confidence: 0.5 }), p)).toBe(false);
    expect(eligible(e({ confidence: null }), p)).toBe(false);
    expect(eligible(e({ confidence: null }), { ...p, minConfidence: null })).toBe(true);
    expect(eligible(e({ scope: 'duplicates' }), p)).toBe(true);
    // a duplicate with a person's fact: only with the scope conflicts on
    expect(eligible(e({ scope: 'duplicates', person: true }), p)).toBe(false);
    expect(eligible(e({ scope: 'duplicates', person: true }), { ...p, scopes: { ...p.scopes, conflicts: true } })).toBe(true);
    expect(eligible(e({ scope: 'conflicts' }), p)).toBe(false);
    expect(eligible(e({ scope: 'archive' }), p)).toBe(false);
  });

  it('applies by itself after the delay, as the person who set it, marked auto; never when off or with the kill switch', () => {
    const w = world();
    const s = sample(w);
    expect(w.auto.tick(true)).toBeUndefined(); // off by default
    w.auto.setPolicy('anna', { on: true, delayMinutes: 60 });
    expect(audits(w, 'knowledge.autoapply.policy')[0]).toMatchObject({ actor: 'anna', data: { standing: true, on: true } });
    expect(w.auto.tick(true)).toBeUndefined(); // seen now, waits its hour
    const pend = w.auto.view().pending!;
    expect(pend.n).toBe(3); // the sure learned facts; the unsure rejection is below 0.8, the person's duplicate and the conflict are out
    expect(pend.next).toBe(w.clock.t + HOUR);
    w.clock.t += 30 * 60_000;
    expect(w.auto.tick(true)).toBeUndefined();
    w.store.addDeny('workspace:acme', 'stop');
    w.clock.t += 31 * 60_000;
    expect(w.auto.tick(true)).toBeUndefined();
    w.store.removeDeny('workspace:acme');
    const b = w.auto.tick(true)!;
    expect(b).toMatchObject({ mode: 'auto', by: 'anna' });
    expect(b.decisions.map((d) => d.id).sort()).toEqual(s.sure.map((f) => `F${f.id}`).sort());
    expect(w.know.getFact(s.ciA.id)!.status).toBe('confirmed');
    expect(w.know.getFact(s.d2.id)!.status).toBe('proposed');
    // the Inbox digest and its undo
    expect(w.auto.digest()).toMatchObject({ n: 3, batches: [b.id] });
    w.auto.undo('anna', { batches: w.auto.digest()!.batches });
    expect(w.auto.digest()).toBeNull();
    // a changed item waits its delay again
    const c = w.fact('Billing owns the invoices table.', 'proposed', 'agent', 0.95);
    w.auto.tick(true);
    w.clock.t += 50 * 60_000;
    w.know.updateFact(c.id, { text: 'Billing owns the invoices and refunds tables.' }, 'bob');
    w.auto.tick(true);
    w.clock.t += 20 * 60_000;
    expect(w.auto.tick(true)?.decisions.some((d) => d.id === `F${c.id}`) ?? false).toBe(false);
  });

  it('with the scope conflicts on, the conflict and the person\'s duplicate are applied too', () => {
    const w = world();
    const s = sample(w);
    w.auto.setPolicy('anna', { on: true, delayMinutes: 15, minConfidence: null, scopes: { conflicts: true } });
    w.auto.tick(true);
    w.clock.t += 16 * 60_000;
    const b = w.auto.tick(true)!;
    expect(b.decisions.map((d) => d.group).sort()).toEqual(['accept', 'accept', 'accept', 'conflict', 'merge', 'reject']);
    expect(w.know.getFact(s.ciA.id)!.status).toBe('retired');
  });
});

describe('the second opinion', () => {
  const redact = makeRedactor();
  it('parses agree / doubt / disagree; a disagreement without a usable answer is a doubt; evidence only of what was given', () => {
    const d = { alternatives: [{ id: 'reject', label: 'No', action: 'reject' }] } as never;
    const its = [{ key: 'b/1', d, evidence: [{ ref: 'E1', label: 'task #25', text: 'x', link: '#task/25' }] }, { key: 'b/2', d, evidence: [] }, { key: 'b/3', d, evidence: [] }];
    const m = parseOpinions({ opinions: [
      { id: 'b/1', verdict: 'disagree', reason: 'Task #25 says ci-b.', score: 0.9, suggest: 'reject', evidence: ['E1', 'E9'] },
      { id: 'b/2', verdict: 'disagree', reason: 'Wrong.', score: 2, suggest: 'nope' },
      { id: 'b/3', verdict: 'agree', reason: 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB', score: 0.8 },
      { id: 'b/9', verdict: 'agree', reason: 'x', score: 1 },
    ] }, its, redact);
    expect(m.get('b/1')).toEqual({ verdict: 'disagree', reason: 'Task #25 says ci-b.', score: 0.9, suggest: 'reject', evidence: [{ label: 'task #25', link: '#task/25' }] });
    expect(m.get('b/2')).toMatchObject({ verdict: 'doubt', score: 1 });
    expect(m.get('b/2')!.suggest).toBeUndefined();
    expect(m.get('b/3')!.reason).toBe('The evidence supports it.');
    expect(m.has('b/9')).toBe(false);
  });

  it('a second opinion\'s correction is a recommendation: Accept all applies it in the same batch, one audit; Undo puts the decision back and opens it again; the policy never applies it', async () => {
    const w = world({ second: (r) => ({ opinions: [...r.prompt.matchAll(/DECISION (\S+) \(/g)].map((m) => ({ id: m[1], verdict: 'disagree', reason: 'Task #25 rolled this back.', score: 0.95, suggest: 'reject', evidence: ['E1'] })) }) });
    const s = sample(w);
    const fid = s.sure[0]!.id;
    const mine = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((e) => e.id === `F${fid}`)) });
    expect(w.know.getFact(fid)!.status).toBe('confirmed');
    w.second.start('anna', { batch: mine.id }); await w.second.settle();
    const key = `${mine.id}/1`;
    const plan = w.auto.plan();
    const fix = plan.find((e) => e.id === `S:${key}`)!;
    expect(fix).toMatchObject({ group: 'correction', scope: 'corrections', answer: 'reject', action: 'correct', refs: [`F${fid}`], why: 'Task #25 rolled this back.' });
    expect(fix.question).toMatch(/^Second opinion · .+ · decided: .+$/);
    expect(w.auto.view().counts.correction).toBe(1);
    // the standing policy on, its scopes on (conflicts off, so what touches a person's fact waits): never the correction
    expect(() => w.auto.setPolicy('anna', { scopes: { corrections: true } })).toThrow(/scopes: facts, duplicates, conflicts, archive/);
    w.auto.setPolicy('anna', { on: true, scopes: { facts: true, duplicates: true, conflicts: false, archive: true }, minConfidence: null, delayMinutes: 15 });
    w.auto.tick(true); w.clock.t += 16 * 60_000; w.auto.tick(true);
    expect(w.know.getFact(fid)!.status).toBe('confirmed');
    expect(w.auto.batches().filter((b) => b.mode === 'auto').flatMap((b) => b.decisions).some((d) => d.corrects || d.group === 'correction')).toBe(false);
    w.auto.setPolicy('anna', { on: false });
    // Accept all with it and another one: one batch
    const other = w.auto.plan().find((e) => e.group !== 'correction');
    expect(other).toBeDefined(); // the conflict and the duplicate need a person (a person's fact): the policy left them
    const b = w.auto.acceptAll('anna', { items: items([fix, other!]) });
    expect(b.decisions).toHaveLength(2);
    expect(b.decisions.map((d) => [d.group, d.corrects ?? null])).toEqual(expect.arrayContaining([['correction', key], [other!.group, null]]));
    expect(w.know.getFact(fid)!.status).toBe('retired');
    expect(w.auto.decision(key)!.d).toMatchObject({ undone: expect.anything(), opinion: { state: 'corrected', by: 'anna', correction: b.id } });
    expect(w.second.view().cards.some((c) => c.decision === key)).toBe(false);
    expect(audits(w, 'knowledge.second_opinion.apply_batch').map((x) => x.data)).toEqual([expect.objectContaining({ batch: b.id, corrected: [key] })]);
    // Undo the batch: the fact as the decision had left it, the decision in force, its disagreement open again
    w.auto.undo('anna', { batch: b.id });
    expect(w.know.getFact(fid)!.status).toBe('confirmed');
    const back = w.auto.decision(key)!.d;
    expect(back.undone).toBeUndefined();
    expect(back.opinion).toMatchObject({ state: 'open' });
    expect(w.auto.plan().some((e) => e.id === `S:${key}`)).toBe(true);
  });

  it('the arbiter: sure for the second opinion → its correction recommended, 2 of 3; sure for the decision → keep recommended; unsure → left to a person; never applies by itself; Accept all with keep; stats; budget', async () => {
    let side: (key: string) => Record<string, unknown> = () => ({ side: 'second', reason: 'Task #25 shows the rollback.', confidence: 0.9 });
    const w = world({
      second: (r) => ({ opinions: [...r.prompt.matchAll(/DECISION (\S+) \(/g)].map((m) => ({ id: m[1], verdict: 'disagree', reason: 'Task #25 rolled this back.', score: 0.9, suggest: 'reject', evidence: ['E1'] })) }),
      arbiter: (r) => ({ verdicts: [...r.prompt.matchAll(/DISAGREEMENT (\S+) \(/g)].map((m) => ({ id: m[1], ...side(m[1]!) })) }),
    });
    const s = sample(w);
    const ids = s.sure.slice(0, 3).map((f) => f.id);
    const mine = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((e) => ids.map((i) => `F${i}`).includes(e.id))) });
    w.second.start('anna', { batch: mine.id }); await w.second.settle();
    const keys = ids.map((id) => `${mine.id}/${mine.decisions.find((d) => d.refs.includes(`F${id}`))!.n}`);
    expect(w.arbiter.waiting().map((x) => x.key).sort()).toEqual([...keys].sort());
    expect(w.arbiter.view()).toMatchObject({ waiting: keys.length, estimateUsd: expect.any(Number), after: false });
    // one now: sides with the second opinion
    const calls = w.requests.length;
    const one = await w.arbiter.ask('anna', { decision: keys[0] });
    expect(one).toMatchObject({ side: 'second', agree: 'apply', by: 'anna' });
    expect(w.requests.length).toBe(calls + 1);
    expect(w.requests.at(-1)!.prompt).toMatch(/SECOND OPINION: disagrees, would answer reject/);
    // the rest in a run: one sure for the decision, one unsure
    side = (k) => (k === keys[1] ? { side: 'decision', reason: 'Still true per the runbook.', confidence: 0.85 } : { side: 'unsure', reason: 'Mixed evidence.', confidence: 0.4 });
    w.arbiter.start('anna'); await w.arbiter.settle();
    expect(w.arbiter.waiting()).toEqual([]);
    // nothing applied by itself
    for (const id of ids) expect(w.know.getFact(id)!.status).toBe('confirmed');
    const plan = new Map(w.auto.plan().map((e) => [e.id, e]));
    expect(plan.get(`S:${keys[0]}`)).toMatchObject({ answer: 'reject', action: 'correct', via: 'arbiter', why: 'Task #25 shows the rollback.' });
    expect(plan.get(`S:${keys[0]}`)!.question).toMatch(/ · 2 of 3 agree$/);
    expect(plan.get(`S:${keys[1]}`)).toMatchObject({ answer: 'keep', action: 'keep-decision', via: 'arbiter' });
    expect(plan.has(`S:${keys[2]}`)).toBe(false); // unsure: a person decides on the desk
    expect(audits(w, 'knowledge.arbiter.verdict')).toHaveLength(3);
    expect(audits(w, 'knowledge.arbiter.run')).toHaveLength(1);
    // the policy never applies them
    w.auto.setPolicy('anna', { on: true, scopes: { facts: true, duplicates: true, conflicts: true, archive: true }, minConfidence: null, delayMinutes: 15 });
    w.auto.tick(true); w.clock.t += 16 * 60_000; w.auto.tick(true);
    expect(w.know.getFact(ids[0]!)!.status).toBe('confirmed');
    w.auto.setPolicy('anna', { on: false });
    // a person accepts both: the correction applied, the keep closes its card; Undo opens both again
    const b = w.auto.acceptAll('anna', { items: items([plan.get(`S:${keys[0]}`)!, plan.get(`S:${keys[1]}`)!]) });
    expect(b.decisions.map((d) => d.action).sort()).toEqual(['keep-decision', 'reject']);
    expect(w.know.getFact(ids[0]!)!.status).toBe('retired');
    expect(w.know.getFact(ids[1]!)!.status).toBe('confirmed');
    expect(w.auto.decision(keys[1]!)!.d.opinion).toMatchObject({ state: 'kept', by: 'anna' });
    // stats: both final choices went its way; the unsure one is not counted
    expect(w.arbiter.stats()).toMatchObject({ judged: 3, unsure: 1, decided: 2, agreed: 2, rate: 100 });
    w.auto.undo('anna', { batch: b.id });
    expect(w.know.getFact(ids[0]!)!.status).toBe('confirmed');
    expect(w.auto.decision(keys[1]!)!.d.opinion).toMatchObject({ state: 'open' });
    // the budget: spent, it refuses
    w.auto.setPolicy('anna', { secondUsdPerDay: 0 });
    expect(w.arbiter.blocked()).toMatch(/budget/);
    await expect(w.arbiter.ask('anna', { decision: keys[2] })).rejects.toMatchObject({ status: 409 });
  });

  it('Check again: one decision looked at now; still disagrees updates the card; once a minute (429); agrees now closes it; audited as the person', async () => {
    let verdict: () => Record<string, unknown> = () => ({ verdict: 'disagree', reason: 'Task #25 rolled this back.', score: 0.9, suggest: 'reject', evidence: ['E1'] });
    const w = world({ second: (r) => ({ opinions: [...r.prompt.matchAll(/DECISION (\S+) \(/g)].map((m) => ({ id: m[1], ...verdict() })) }) });
    const s = sample(w);
    w.auto.setPolicy('anna', { on: false, second: true, correct: false });
    const mine = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((e) => e.id === `F${s.sure[0]!.id}`)) });
    w.second.start('anna', { batch: mine.id }); await w.second.settle();
    const key = `${mine.id}/1`;
    expect(w.second.view().cards).toEqual([expect.objectContaining({ decision: key, verdict: 'disagree', refs: [`F${s.sure[0]!.id}`] })]);
    // still disagrees, with a new reason: the card stays, says it was checked just now; one model call for one decision
    verdict = () => ({ verdict: 'disagree', reason: 'Task #27 rolled it back again.', score: 0.85, suggest: 'reject', evidence: ['E1'] });
    const calls = w.requests.length;
    const r1 = await w.second.recheck('anna', { decision: key });
    expect(r1).toMatchObject({ decision: key, verdict: 'disagree', reason: 'Task #27 rolled it back again.', costUsd: 0.002 });
    expect(w.requests.length).toBe(calls + 1);
    expect(w.requests.at(-1)!.prompt.match(/DECISION /g)).toHaveLength(1);
    expect(w.second.view().cards).toEqual([expect.objectContaining({ decision: key, reason: 'Task #27 rolled it back again.', state: 'open', rechecked: w.clock.t, recheckedBy: 'anna' })]);
    // once a minute per decision
    await expect(w.second.recheck('anna', { decision: key })).rejects.toMatchObject({ status: 429 });
    expect(w.requests.length).toBe(calls + 1);
    // a minute later it agrees: the card closes; the decision stands
    w.clock.t += 61_000;
    verdict = () => ({ verdict: 'agree', reason: 'The rollback was reverted.', score: 0.9, evidence: [] });
    expect(await w.second.recheck('anna', { decision: key })).toMatchObject({ verdict: 'agree' });
    expect(w.second.view().cards).toEqual([]);
    expect(w.know.getFact(s.sure[0]!.id)!.status).toBe('confirmed');
    const rows = audits(w, 'knowledge.second_opinion.recheck');
    expect(rows.map((x) => [x.actor, (x.data as { verdict: string }).verdict])).toEqual([['anna', 'disagree'], ['anna', 'agree']]);
    // unknown decision: 404
    await expect(w.second.recheck('anna', { decision: 'nope/1' })).rejects.toMatchObject({ status: 404 });
  });

  it('auto-corrects only auto-applied decisions it surely disagrees with (undo, then the suggested answer); a person\'s are cards', async () => {
    let verdict: (key: string) => Record<string, unknown> = () => ({});
    const w = world({ second: (r) => ({ opinions: [...r.prompt.matchAll(/DECISION (\S+) \(/g)].map((m) => ({ id: m[1], ...verdict(m[1]!) })) }) });
    const s = sample(w);
    // a person's Accept all: a sure disagreement is only a card
    verdict = () => ({ verdict: 'disagree', reason: 'Task #25 rolled this back.', score: 0.95, suggest: 'reject', evidence: ['E1'] });
    w.auto.setPolicy('anna', { on: true, second: true, correct: true, delayMinutes: 15 });
    const mine = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((e) => e.id === `F${s.sure[0]!.id}`)) });
    w.second.start('anna', { batch: mine.id }); await w.second.settle();
    expect(w.know.getFact(s.sure[0]!.id)!.status).toBe('confirmed');
    expect(w.second.view().cards).toEqual([expect.objectContaining({ decision: `${mine.id}/1`, verdict: 'disagree', state: 'open', suggest: 'reject', suggestLabel: expect.any(String) })]);
    // the policy's own: corrected
    w.auto.tick(true); w.clock.t += 16 * 60_000;
    const auto = w.auto.tick(true)!;
    expect(auto.decisions).toHaveLength(2);
    verdict = (k) => (k.endsWith('/1') ? { verdict: 'disagree', reason: 'Task #25 says otherwise.', score: 0.95, suggest: 'reject' } : { verdict: 'disagree', reason: 'Not sure.', score: CORRECT_MIN - 0.2, suggest: 'reject' });
    w.second.start('second-opinion', { batch: auto.id }); await w.second.settle();
    const [d1, d2] = auto.decisions;
    expect(w.know.getFact(Number(d1!.refs[0]!.slice(1)))!.status).toBe('retired');
    expect(w.know.getFact(Number(d2!.refs[0]!.slice(1)))!.status).toBe('confirmed'); // not sure enough: a card
    expect(w.auto.decision(`${auto.id}/1`)!.d).toMatchObject({ undone: expect.anything(), opinion: { state: 'corrected', by: 'policy' } });
    const corr = w.auto.batches().find((b) => b.mode === 'correction')!;
    expect(corr).toMatchObject({ auto: true, by: 'anna', decisions: [{ corrects: `${auto.id}/1`, action: 'reject' }] });
    expect(w.auto.digest()).toMatchObject({ corrected: 1 });
    expect(audits(w, 'knowledge.second.correct')[0]!.data).toMatchObject({ auto: true });
    // its undo brings the fact back to review
    w.auto.undo('anna', { batch: corr.id });
    expect(w.know.getFact(Number(d1!.refs[0]!.slice(1)))!.status).toBe('proposed');
    // a person applies the correction on a card; Keep closes another
    const card = w.second.view().cards.find((c) => c.decision === `${mine.id}/1`)!;
    w.second.act('anna', { decision: card.decision, action: 'correct' });
    expect(w.know.getFact(s.sure[0]!.id)!.status).toBe('retired');
    w.second.act('anna', { decision: `${auto.id}/2`, action: 'keep' });
    expect(w.second.view().cards.some((c) => c.decision === `${auto.id}/2`)).toBe(false);
    const acc = w.second.accuracy();
    expect(acc).toMatchObject({ checked: 3, disagree: 3, kept: 1, corrected: 2, reverted: 1 });
    expect(acc.days).toHaveLength(1);
    // agree: no card, counted
    expect(w.second.view()).toMatchObject({ checked: 3, disagree: 3 });
    // a correction is not looked at again
    expect(w.second.candidates().some((c) => c.b.mode === 'correction')).toBe(false);
  });

  it('stays in its budget: a run cap, the day\'s cap, the kill switch; Spend has the stage', async () => {
    const w = world({ costUsd: 0.08, second: () => ({ opinions: [] }) });
    for (let i = 0; i < 30; i++) w.fact(`Billing fact ${i} is lasting.`, 'proposed', 'agent', 0.9);
    w.auto.setPolicy('anna', { second: true, secondUsdPerDay: 1 });
    w.auto.acceptAll('anna', { items: items(w.auto.plan()) });
    w.second.start('anna'); await w.second.settle();
    const calls = w.requests.filter((r) => r.system === SECOND_SYSTEM).length;
    expect(calls * 0.08).toBeLessThanOrEqual(SECOND_RUN_USD + 0.08);
    expect(audits(w, 'knowledge.second.run').at(-1)!.data).toMatchObject({ stopped: expect.stringMatching(/budget/) });
    expect(usageView(w.store, { days: 1 }).stages.find((x) => x.stage === 'second-opinion')!.calls).toBe(calls);
    w.auto.setPolicy('anna', { secondUsdPerDay: 0.05 });
    expect(() => w.second.start('anna')).toThrow(/budget of today/);
    w.auto.setPolicy('anna', { secondUsdPerDay: 1 });
    w.store.addDeny('workspace:acme', 'stop');
    expect(() => w.second.start('anna')).toThrow(/kill switch/);
    // the prompt is the second opinion's own, not the one that recommended
    expect(w.requests.every((r) => r.system === SECOND_SYSTEM)).toBe(true);
    // and it is routed as its own job (a client may send it to another model)
    expect(w.requests.every((r) => r.use === 'second-opinion')).toBe(true);
  });
});

describe('recommended: one click in Needs you, and the auto mode (owner 2026-12-29)', () => {
  const e = (x: Partial<RecEntry>): RecEntry => ({ id: 'F1', stamp: 's', scope: 'facts', group: 'accept', question: '', answer: 'accept', label: '', action: 'accept', refs: ['F1'], confidence: 0.9, why: 'Learned from task #25.', person: false, alternatives: [], ...x });

  it('is defined in one place: a sure accept of a learned item only, never a person\'s fact, a correction, a drop, a merge or a disputed item; the reason says why', () => {
    expect(RECOMMENDED_MIN).toBe(0.8);
    expect(recommendedWhy(e({}))).toMatch(/^90% sure \(recommended from 80%\) · no possible duplicate · touches no fact a person wrote · Learned from task #25\.$/);
    expect(recommendedWhy(e({ check: 'accept' }))).toMatch(/dop's review: good as drafted/);
    expect(recommendedWhy(e({ confidence: 0.8 }))).not.toBeNull();
    expect(recommendedWhy(e({ confidence: 0.79 }))).toBeNull();
    expect(recommendedWhy(e({ confidence: null }))).toBeNull();
    expect(recommendedWhy(e({ person: true }))).toBeNull();
    expect(recommendedWhy(e({ replaces: 'F7' }))).toBeNull();
    expect(recommendedWhy(e({ check: 'edit' }))).toBeNull();
    expect(recommendedWhy(e({ check: 'reject' }))).toBeNull();
    expect(recommendedWhy(e({ group: 'reject', action: 'reject', answer: 'reject' }))).toBeNull();
    expect(recommendedWhy(e({ scope: 'duplicates', group: 'merge', action: 'merge' }))).toBeNull();
    expect(recommendedWhy(e({ scope: 'conflicts', group: 'conflict', action: 'keep' }))).toBeNull();
    expect(recommendedWhy(e({ scope: 'archive', group: 'archive', action: 'archive' }))).toBeNull();
    expect(recommendedWhy(e({ scope: 'corrections', group: 'correction', action: 'correct' }))).toBeNull();
    expect(recommendedWhy(e({}), new Set(['F1']))).toBeNull();
  });

  it('Needs you: the first questions as rows with Accept and Reject, which are recommended and why, the ids to accept them all; Accept all recommended in one batch, Undo of the batch', () => {
    const w = world();
    const s = sample(w);
    const v = w.auto.needsView();
    expect(v.total).toBe(w.quick.questions().questions.length);
    expect(v.rows.length).toBeLessThanOrEqual(NEEDS_ROWS);
    // the three sure learned facts of task #25 are recommended (one row: a batch); the conflict, the person's duplicate and the unsure one are not
    expect(v.recommended.items.map((x) => x.id).sort()).toEqual(s.sure.map((f) => `F${f.id}`).sort());
    expect(v.recommended.n).toBe(3);
    const batch = v.rows.find((r) => r.kind === 'batch')!;
    expect(batch.recommended).toMatch(/^All 3 are recommended: 92% sure/);
    expect(batch.accept).toMatchObject({ answer: 'accept' });
    expect(batch.reject).toMatchObject({ answer: 'reject' });
    const conflict = v.rows.find((r) => r.kind === 'conflict')!;
    expect(conflict.recommended).toBeNull();
    expect(conflict.accept!.answer).toBe(`keep-F${s.ciB.id}`);
    expect(conflict.reject).toBeNull();
    const dup = v.rows.find((r) => r.kind === 'duplicate')!;
    expect(dup).toMatchObject({ recommended: null, accept: { answer: 'merge' }, reject: { answer: 'distinct' } });
    const low = v.rows.find((r) => r.id === `F${s.unsure.id}`)!;
    expect(low).toMatchObject({ recommended: null, accept: { answer: 'accept' }, reject: { answer: 'reject' }, suggests: { action: 'reject' } });
    // Accept all recommended: exactly those, one batch; the rest still wait
    const b = w.auto.acceptAll('anna', { items: v.recommended.items });
    expect(b.decisions.map((d) => d.id).sort()).toEqual(s.sure.map((f) => `F${f.id}`).sort());
    for (const f of s.sure) expect(w.know.getFact(f.id)!.status).toBe('confirmed');
    expect(w.know.getFact(s.unsure.id)!.status).toBe('proposed');
    expect(w.know.getFact(s.ciA.id)!.status).toBe('confirmed');
    const after = w.auto.needsView();
    expect(after.recommended.n).toBe(0);
    expect(after.rows.some((r) => r.kind === 'batch')).toBe(false);
    // Undo the whole batch: back where they were, recommended again
    expect(w.auto.undo('anna', { batch: b.id }).done).toHaveLength(3);
    for (const f of s.sure) expect(w.know.getFact(f.id)!.status).toBe('proposed');
    expect(w.auto.needsView().recommended.n).toBe(3);
    // one click on a row: a hand answer, its own batch to undo
    const one = w.auto.answer('anna', { id: low.id, answer: low.reject!.answer, stamp: low.stamp }) as { batch: string };
    expect(w.know.getFact(s.unsure.id)!.status).toBe('retired');
    w.auto.undo('anna', { batch: one.batch });
    expect(w.know.getFact(s.unsure.id)!.status).toBe('proposed');
  });

  it('a second opinion that doubts an item keeps it out of recommended', () => {
    const w = world();
    const a = w.learned('Billing deploys from the main branch.', 0.95);
    const b = w.auto.acceptAll('anna', { items: items(w.auto.plan()) });
    w.auto.update(`${b.id}/1`, (d) => { d.opinion = { verdict: 'doubt', reason: 'not sure', score: 0.5, evidence: [], model: 'm', costUsd: 0, at: w.clock.t, state: 'open' }; });
    w.auto.undo('anna', { decision: `${b.id}/1` });
    // undone: the decision's opinion is no longer counted (its item waits again, recommended)
    expect(w.auto.needsView().recommended.items.map((x) => x.id)).toEqual([`F${a.id}`]);
    const c = w.learned('Billing keeps 14 days of logs.', 0.95);
    const b2 = w.auto.acceptAll('anna', { items: items(w.auto.plan().filter((x) => x.id === `F${a.id}`)) });
    w.auto.update(`${b2.id}/1`, (d) => { d.opinion = { verdict: 'disagree', reason: 'no', score: 0.2, evidence: [], model: 'm', costUsd: 0, at: w.clock.t, state: 'open' }; d.refs = [`F${c.id}`]; });
    expect(w.auto.needsView().recommended.items.map((x) => x.id)).not.toContain(`F${c.id}`);
  });

  it('the auto mode: off by default; a person switches it on and the recommended are accepted at once, marked auto; the rest wait; Undo; the kill switch, dry-run and the day\'s cap stop it', () => {
    let dry = false;
    const w = world();
    const auto = new AutoApply({ store: w.store, know: w.know, workspace: 'acme', quick: w.quick, reviewer: w.reviewer, now: () => w.clock.t, dryRun: () => dry });
    expect(AUTO_DEFAULTS.recommended).toBe(false);
    expect(() => parsePolicy({ recommended: 'yes' }, AUTO_DEFAULTS)).toThrow(/true or false/);
    expect(() => parsePolicy({ perDay: 0 }, AUTO_DEFAULTS)).toThrow(/perDay is 1 to 500/);
    const s = sample(w);
    expect(auto.tick(true)).toBeUndefined();
    expect(auto.needsView().auto).toMatchObject({ on: false, blocked: null });
    // switched on: at once, no delay, as the person who switched it on
    auto.setPolicy('anna', { recommended: true });
    expect(audits(w, 'knowledge.autoapply.policy').at(-1)).toMatchObject({ actor: 'anna', data: { standing: true, recommended: true, perDay: 50 } });
    for (const f of s.sure) expect(w.know.getFact(f.id)).toMatchObject({ status: 'confirmed', decidedBy: 'anna' });
    const batch = auto.batches().find((b) => b.mode === 'auto' && b.rec)!;
    expect(batch.decisions).toHaveLength(3);
    expect(audits(w, 'knowledge.autoapply.batch').at(-1)!.data).toMatchObject({ mode: 'auto', applied: 3 });
    // the rest still wait for a person
    expect(w.know.getFact(s.unsure.id)!.status).toBe('proposed');
    expect(w.know.getFact(s.ciB.id)!.status).toBe('proposed');
    expect(w.know.getFact(s.d2.id)!.status).toBe('proposed');
    expect(auto.digest()).toMatchObject({ n: 3, recommended: 3, batches: [batch.id] });
    expect(auto.needsView().auto).toMatchObject({ on: true, by: 'anna', today: 3, perDay: 50, blocked: null });
    // Undo the batch (the Answered automatically fold): they wait again
    auto.undo('anna', { batches: auto.digest()!.batches });
    for (const f of s.sure) expect(w.know.getFact(f.id)!.status).toBe('proposed');
    // the kill switch stops it
    w.store.addDeny('workspace:acme', 'stop');
    expect(auto.applyRecommended()).toBeUndefined();
    expect(auto.needsView().auto.blocked).toMatch(/kill switch/);
    w.store.removeDeny('workspace:acme');
    // dry-run: nothing is accepted, it says so
    dry = true;
    expect(auto.applyRecommended()).toBeUndefined();
    expect(auto.recBlocked()).toMatch(/dry-run/);
    dry = false;
    // the day's cap: 3 accepted today already (undone ones count); a cap of 4 lets one more through
    auto.setPolicy('anna', { perDay: 4 });
    const fresh = w.learned('Billing alerts go to #billing-oncall.', 0.95);
    const b2 = auto.tick(true);
    expect(auto.batches().filter((b) => b.rec).flatMap((b) => b.decisions).length).toBe(4);
    expect(auto.recBlocked()).toMatch(/cap of 4/);
    expect(b2 === undefined || b2.mode === 'auto').toBe(true);
    void fresh;
    // switched off: nothing more
    auto.setPolicy('anna', { recommended: false, perDay: 50 });
    const later = w.learned('Billing uses Postgres 16.', 0.95);
    w.clock.t += 60_000;
    auto.tick(true);
    expect(w.know.getFact(later.id)!.status).toBe('proposed');
  });
});

describe('accept all: the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('an API token reads the preview but never accepts, undoes, sets the policy or acts on a card (403)', async () => {
    const w = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kaccept-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: undefined as never, workspace: 'acme', owner: 't' });
    const view = new KnowledgeView({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', now: () => w.clock.t });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: view, learner: w.learner, reviewer: w.reviewer, quick: w.quick, autoApply: w.auto, second: w.second, now: () => w.clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const a = w.fact('Billing runs three replicas.', 'proposed', 'agent', 0.9);
    const pv = await call('GET', '/api/knowledge/quick/recommended');
    expect(pv.status).toBe(200);
    expect(pv.body.total).toBe(1);
    expect(pv.body.policy.on).toBe(false);
    expect((await call('GET', '/api/knowledge/quick/second')).status).toBe(200);
    for (const [p, b] of [['/api/knowledge/quick/accept-all', { items: [{ id: `F${a.id}`, stamp: pv.body.entries[0].stamp }] }], ['/api/knowledge/quick/undo', { batch: 'x' }], ['/api/knowledge/quick/policy', { on: true }], ['/api/knowledge/quick/second/check', {}], ['/api/knowledge/quick/second/act', { decision: 'x', action: 'keep' }], ['/api/knowledge/quick/second/recheck', { decision: 'x' }], ['/api/knowledge/quick/arbiter/ask', { decision: 'x' }], ['/api/knowledge/quick/arbiter/run', {}]] as const) {
      const r = await call('POST', p, b);
      expect(r.status, p).toBe(403);
    }
    expect(w.know.getFact(a.id)!.status).toBe('proposed');
    expect(w.auto.policy().on).toBe(false);
    expect((await call('GET', '/api/inbox')).body.knowledgeAuto).toBeNull();
    // the auto mode is a person's switch too: an API token never turns it on
    expect((await call('POST', '/api/knowledge/quick/policy', { recommended: true })).status).toBe(403);
    expect(w.auto.policy().recommended).toBe(false);
    const ib = (await call('GET', '/api/inbox')).body;
    expect(ib.knowledgeNeeds).toMatchObject({ total: 1, auto: { on: false } });
    expect(ib.needOrder.groups).toEqual(['approve', 'answer', 'other', 'knowledge']);
  });
});
