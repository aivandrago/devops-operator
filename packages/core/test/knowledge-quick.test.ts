/**
 * Quick answers (SPEC §5.6.8): review items, duplicates and conflicts as one plain question each with prepared answers;
 * grouping of sure learned facts; the model's wording (parsing, cache, budget); answers mapped to the existing actions;
 * only a person answers.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, KnowledgeView, Learner, Operator, QUICK_RUN_USD, QUICK_SYSTEM, QuickReview, Reviewer, ScriptedModel, SNOOZE_MS, groupQuestion, parseQuick, usageView, type QuickQuestion, type StructuredRequest } from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform }`,
].join('\n---\n');
const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';

type Script = (r: StructuredRequest) => unknown;
function world(o: { word?: Script; costUsd?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kquick-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  const clock = { t: Date.UTC(2026, 11, 19, 12) };
  const store = memState({ now: () => clock.t });
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({
    structured: { report: (r) => { requests.push(r); return r.system === QUICK_SYSTEM ? (o.word ?? (() => ({ questions: [] })))(r) : { verdict: 'edit', why: '', fields: [], groups: [] }; } },
    costUsd: o.costUsd ?? 0.002,
  });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model, now: () => clock.t });
  const task = { kind: 'task' as const, ref: 'acme/billing#25', title: 'Move CI to the new runner', at: clock.t - 3_600_000 };
  const learned = (text: string, confidence: number, origin = task) => know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: origin.ref, confidence, origin, learnedKind: 'howto' } as never });
  const fact = (text: string, node = 'service:billing', status: 'proposed' | 'confirmed' = 'proposed', kind: 'agent' | 'import' | 'person' = 'agent') =>
    know.addFact({ node, text, status, source: { kind, by: kind === 'person' ? 'anna' : 'core' } as never });
  return { cat, store, know, learner, reviewer, quick, requests, clock, learned, fact, task };
}
const audits = (w: { store: RecordStateStore }, kind: string) => w.store.auditRows(0, 10_000).filter((r) => r.kind === kind);
const q = (w: ReturnType<typeof world>, id: string): QuickQuestion => { const x = w.quick.view().questions.find((y) => y.id === id); if (!x) throw new Error(`no question ${id}`); return x; };

describe('quick answers: questions by code', () => {
  it('one plain question per item: recommended first with its why; skip and edit always last; a blank asks for a person', () => {
    const w = world();
    const a = w.fact('Certificates for shop.example.com are renewed on host web-1.');
    const s = w.fact('Incidents are announced in [to fill: the channel].', 'org:acme-co', 'proposed', 'import');
    const low = w.learned('billing sometimes uses redis', 0.3);
    const view = w.quick.view();
    const qa = view.questions.find((x) => x.id === `F${a.id}`)!;
    expect(qa.question).toBe('“Certificates for shop.example.com are renewed on host web-1” — is that right for service billing?');
    expect(qa.answers.map((x) => [x.id, x.action, !!x.recommended])).toEqual([['accept', 'accept', true], ['reject', 'reject', false], ['skip', 'snooze', false], ['edit', 'edit', false]]);
    expect(qa.answers.find((x) => x.id === 'skip')!.label).toBe('Not sure — skip');
    expect(qa.why).toMatch(/Proposed by core/);
    // a starter fact with a blank cannot be accepted: Fill it in… (the editor) is the pick
    const qs = view.questions.find((x) => x.id === `F${s.id}`)!;
    expect(qs.answers.map((x) => x.id)).toEqual(['fill', 'reject', 'skip']);
    expect(qs.answers[0]).toMatchObject({ action: 'edit', recommended: true });
    // unsure learned fact: dop recommends dropping it
    expect(view.questions.find((x) => x.id === `F${low.id}`)!.answers[0]).toMatchObject({ id: 'reject', recommended: true });
    expect(view.questions.every((x) => x.by === 'code')).toBe(true);
  });

  it('a duplicate asks to keep the merged version; a conflict asks which is current; their items are not asked again alone', () => {
    const w = world();
    const a = w.fact('Billing deploys run on Fridays.', 'service:billing', 'confirmed', 'person');
    const b = w.fact('Billing deploys happen on a Friday.');
    const x = w.fact('CI runs on runner ci-a.', 'service:billing', 'confirmed', 'person');
    const y = w.know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-b.', status: 'proposed', replaces: x.id, source: { kind: 'agent', by: 'core', confidence: 0.8 } } as never);
    w.know.setDraft(`G:F${a.id},F${b.id}`, { kind: 'duplicate', ids: [`F${a.id}`, `F${b.id}`], keep: `F${a.id}`, merged: 'Billing deploys run on Fridays only.', why: 'the same rule', confidence: 0.9, at: w.clock.t });
    const view = w.quick.view();
    expect(view.questions.map((z) => z.kind)).toEqual(['conflict', 'duplicate']);
    const c = view.questions[0]!;
    expect(c.question).toBe('Which is current: “CI runs on runner ci-a” or “CI runs on runner ci-b”?');
    expect(c.answers.map((z) => [z.id, z.action, z.keep ?? '', !!z.recommended])).toEqual([[`keep-F${y.id}`, 'keep', `F${y.id}`, true], [`keep-F${x.id}`, 'keep', `F${x.id}`, false], ['distinct', 'distinct', '', false], ['skip', 'snooze', '', false], ['edit', 'edit', '', false]]);
    const d = view.questions[1]!;
    expect(d.question).toBe('These two facts say the same thing. Keep the merged version?');
    expect(d.answers[0]).toMatchObject({ id: 'merge', action: 'merge', keep: `F${a.id}`, recommended: true });
    expect(d.answers.map((z) => z.id)).toContain('distinct');
    expect(view.questions.some((z) => z.id === `F${b.id}` || z.id === `F${y.id}`)).toBe(false);
  });

  it('learned facts from one task that dop is sure of are one question; One by one gives the single ones; unsure ones stay apart', () => {
    const w = world();
    const ids = ['CI runs on runner ci-b.', 'The CI cache lives in /var/cache/ci.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry.'].map((t) => w.learned(t, 0.9).id);
    const unsure = w.learned('CI may need docker', 0.6);
    const other = w.learned('Billing alerts go to the on-call channel.', 0.95, { kind: 'task', ref: 'acme/billing#26', title: 'other', at: w.clock.t } as never);
    const view = w.quick.view();
    const batch = view.questions.find((x) => x.kind === 'batch')!;
    expect(batch.id).toBe('B:task:acme/billing#25');
    expect(batch.question).toBe('Accept all 4 learned facts from task acme/billing#25?');
    expect(batch.refs.sort()).toEqual(ids.map((i) => `F${i}`).sort());
    expect(batch.answers.map((x) => x.id)).toEqual(['accept', 'split', 'reject', 'skip', 'edit']);
    expect(batch.parts!.map((p) => p.id).sort()).toEqual(ids.map((i) => `F${i}`).sort());
    expect(view.questions.filter((x) => x.kind === 'item').map((x) => x.id).sort()).toEqual([`F${unsure.id}`, `F${other.id}`].sort());
    // one answer accepts all four (bulk); the batch is gone
    const r = w.quick.answer('anna', { id: batch.id, answer: 'accept', stamp: batch.stamp });
    expect(r.result).toEqual({ done: expect.arrayContaining(ids.map((i) => `F${i}`)), failed: [] });
    for (const i of ids) expect(w.know.getFact(i)!.status).toBe('confirmed');
    expect(w.quick.view().questions.some((x) => x.kind === 'batch')).toBe(false);
  });
});

describe('quick answers: answers are the existing actions', () => {
  it('accept, reject, merge (with undo by the usual combine), keep one, keep both, snooze 7 days; edit and split write nothing', () => {
    const w = world();
    const a = w.fact('Billing runs three replicas.');
    const b = w.fact('Billing has a staging copy.');
    expect(w.quick.answer('anna', { id: `F${a.id}`, answer: 'accept' })).toMatchObject({ action: 'accept' });
    expect(w.know.getFact(a.id)!).toMatchObject({ status: 'confirmed', decidedBy: 'anna' });
    w.quick.answer('anna', { id: `F${b.id}`, answer: 'reject' });
    expect(w.know.getFact(b.id)!.status).toBe('retired');
    // merge
    const m1 = w.fact('Logs go to Loki.', 'service:billing', 'confirmed', 'person');
    const m2 = w.fact('logs go to loki');
    const g = q(w, `G:F${m1.id},F${m2.id}`);
    const merged = w.quick.answer('anna', { id: g.id, answer: 'merge', stamp: g.stamp }) as { result: { id: number } };
    expect(w.know.getFact(m2.id)!.status).toBe('retired');
    w.reviewer.undo('anna', merged.result.id);
    expect(w.know.getFact(m2.id)!.status).toBe('proposed');
    // keep both: never asked again together
    const g2 = q(w, `G:F${m1.id},F${m2.id}`);
    w.quick.answer('anna', { id: g2.id, answer: 'distinct' });
    expect(w.quick.view().questions.some((x) => x.id === g2.id)).toBe(false);
    // snooze: gone for 7 days, back after
    const c = w.fact('Billing owns the invoices table.');
    w.quick.answer('anna', { id: `F${c.id}`, answer: 'skip' });
    expect(w.know.getFact(c.id)!.status).toBe('proposed');
    expect(w.quick.view()).toMatchObject({ snoozed: 1 });
    expect(w.quick.view().questions.some((x) => x.id === `F${c.id}`)).toBe(false);
    w.clock.t += SNOOZE_MS + 1;
    expect(w.quick.view().questions.some((x) => x.id === `F${c.id}`)).toBe(true);
    // edit and split open on the page only
    expect(() => w.quick.answer('anna', { id: `F${c.id}`, answer: 'edit' })).toThrow(/changes nothing/);
    expect(() => w.quick.answer('anna', { id: `F${c.id}`, answer: 'nope' })).toThrow(/answer is one of accept, reject, skip, edit/);
    expect(() => w.quick.answer('anna', { id: 'F999', answer: 'accept' })).toThrow(/no question F999/);
    // the item changed since the person saw it: not taken
    const old = q(w, `F${c.id}`).stamp;
    w.know.updateFact(c.id, { text: 'Billing owns the invoices and refunds tables.' }, 'bob');
    expect(() => w.quick.answer('anna', { id: `F${c.id}`, answer: 'accept', stamp: old })).toThrow(/changed since you saw it/);
    expect(audits(w, 'knowledge.quick.answer').length).toBeGreaterThan(3);
  });

  it('a conflict: keep the newer one retires the older; the merged text of a group is what was offered', () => {
    const w = world();
    const x = w.fact('CI runs on runner ci-a.', 'service:billing', 'confirmed', 'person');
    const y = w.know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-b.', status: 'proposed', replaces: x.id, source: { kind: 'agent', by: 'core', confidence: 0.8 } } as never);
    const c = w.quick.view().questions[0]!;
    w.quick.answer('anna', { id: c.id, answer: `keep-F${y.id}` });
    expect(w.know.getFact(x.id)!.status).toBe('retired');
    expect(w.know.getFact(y.id)!.status).not.toBe('retired');
  });
});

describe('quick answers: the wording by the small model', () => {
  const redact = makeRedactor();
  const base: QuickQuestion = groupQuestion({ key: 'F1,F2', kind: 'conflict', how: 'replaces', why: 'F2 replaces F1', confidence: 0.8, keep: 'F2', safe: false,
    members: [{ ref: 'F1', kind: 'fact', text: 'CI runs on runner A.', where: 'Billing', status: 'confirmed', learned: false, person: true, confidence: 1, at: 1, origin: null },
      { ref: 'F2', kind: 'fact', text: 'CI runs on runner B.', where: 'Billing', status: 'proposed', learned: false, person: false, confidence: 0.8, at: 2, origin: null }] });

  it('parses: known questions and answer ids only, a recommended one of the offered, no secret, nothing too long', () => {
    const ok = parseQuick({ questions: [{ id: 'G:F1,F2', question: 'Which runner does CI use now: A or B?', recommended: 'keep-F1', why: 'A is the confirmed one.', answers: [{ id: 'keep-F1', label: 'Runner A' }, { id: 'keep-F2', label: 'Runner B' }, { id: 'nope', label: 'x' }, { id: 'skip', label: 'never' }] }] }, [base], redact);
    expect(ok.get('G:F1,F2')).toEqual({ stamp: base.stamp, question: 'Which runner does CI use now: A or B?', why: 'A is the confirmed one.', recommended: 'keep-F1', labels: { 'keep-F1': 'Runner A', 'keep-F2': 'Runner B' } });
    // an unknown pick falls back to the code's first; a secret or an empty question is not taken
    expect(parseQuick({ questions: [{ id: 'G:F1,F2', question: 'Which one?', recommended: 'skip', why: '', answers: [] }] }, [base], redact).get('G:F1,F2')).toMatchObject({ recommended: 'keep-F2', why: 'F2 replaces F1' });
    expect(parseQuick({ questions: [{ id: 'G:F1,F2', question: `Push with ${TOKEN}?`, recommended: 'keep-F1', why: '', answers: [] }] }, [base], redact).size).toBe(0);
    expect(parseQuick({ questions: [{ id: 'G:F9', question: 'Other?', recommended: 'x', why: '', answers: [] }] }, [base], redact).size).toBe(0);
    expect(parseQuick({ questions: [{ id: 'G:F1,F2', question: 'x'.repeat(300), recommended: 'keep-F1', why: '', answers: [] }] }, [base], redact).size).toBe(0);
  });

  it('words what has no wording, a few a call, cached by stamp, again when the item changes; inside the learn budget (Spend: learn)', async () => {
    const w = world({ word: (r) => ({ questions: [...r.prompt.matchAll(/QUESTION (\S+) \(/g)].map((m) => ({ id: m[1], question: `Plain: ${m[1]}?`, recommended: 'reject', why: 'dop thinks so', answers: [{ id: 'accept', label: 'Yes' }, { id: 'reject', label: 'No' }] })) }) });
    const facts = Array.from({ length: 8 }, (_, i) => w.fact(`Billing fact number ${i} is lasting.`));
    w.quick.prepare('anna');
    await w.quick.settle();
    expect(w.requests.filter((r) => r.system === QUICK_SYSTEM)).toHaveLength(2); // 6 + 2
    expect(w.requests[0]!.model).toBe('claude-opus-5-6');
    const v = w.quick.view();
    expect(v.unworded).toBe(0);
    const one = v.questions.find((x) => x.id === `F${facts[0]!.id}`)!;
    expect(one).toMatchObject({ by: 'dop', question: `Plain: F${facts[0]!.id}?`, why: 'dop thinks so' });
    expect(one.answers.map((x) => [x.id, x.label, !!x.recommended])).toEqual([['reject', 'No', true], ['accept', 'Yes', false], ['skip', 'Not sure — skip', false], ['edit', 'Edit…', false]]);
    expect(usageView(w.store, { days: 1 }).stages.find((x) => x.stage === 'learn')!.calls).toBe(2);
    // cached: no new call; a changed item is worded again
    w.quick.prepare('anna'); await w.quick.settle();
    expect(w.requests.filter((r) => r.system === QUICK_SYSTEM)).toHaveLength(2);
    w.know.updateFact(facts[1]!.id, { text: 'Billing fact number 1 changed.' }, 'bob');
    expect(w.quick.view().questions.find((x) => x.id === `F${facts[1]!.id}`)!.by).toBe('code');
    w.quick.prepare('anna'); await w.quick.settle();
    expect(w.requests.filter((r) => r.system === QUICK_SYSTEM)).toHaveLength(3);
    expect(audits(w, 'knowledge.quick.prepare').length).toBe(3);
  });

  it('a run stops at its cap; the learn budget and the kill switch stop it', async () => {
    const w = world({ costUsd: 0.08, word: () => ({ questions: [] }) });
    for (let i = 0; i < 30; i++) w.fact(`Billing fact ${i}.`);
    w.quick.prepare('anna'); await w.quick.settle();
    const calls = w.requests.filter((r) => r.system === QUICK_SYSTEM).length;
    expect(calls * 0.08).toBeLessThanOrEqual(QUICK_RUN_USD + 0.08);
    expect(calls).toBeLessThan(5);
    expect(audits(w, 'knowledge.quick.prepare').at(-1)!.data).toMatchObject({ stopped: expect.stringMatching(/budget/) });
    w.store.addDeny('workspace:acme', 'stop');
    expect(() => w.quick.prepare('anna')).toThrow(/kill switch/);
  });
});

describe('quick answers: the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('lists the questions; an API token never answers nor starts the wording (MCP seats have no such route); the Inbox has one line with the count', async () => {
    const w = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kquick-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: undefined as never, workspace: 'acme', owner: 't' });
    const view = new KnowledgeView({ store: w.store, know: w.know, catalogue: () => w.cat, workspace: 'acme', now: () => w.clock.t });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: view, learner: w.learner, reviewer: w.reviewer, quick: w.quick, now: () => w.clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const a = w.fact('Billing runs three replicas.');
    const list = await call('GET', '/api/knowledge/quick');
    expect(list.status).toBe(200);
    expect(list.body.questions.map((x: QuickQuestion) => x.id)).toEqual([`F${a.id}`]);
    expect(list.body.secondsEach).toBeGreaterThan(0);
    const no = await call('POST', '/api/knowledge/quick/answer', { id: `F${a.id}`, answer: 'accept' });
    expect(no.status).toBe(403);
    expect(no.body.error).toMatch(/not with an API token/);
    expect((await call('POST', '/api/knowledge/quick/prepare', {})).status).toBe(403);
    expect(w.know.getFact(a.id)!.status).toBe('proposed');
    expect((await call('GET', '/api/inbox')).body.knowledgeQuick).toBe(1);
  });
});
