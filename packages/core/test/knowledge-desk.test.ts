/**
 * Knowledge → To review as one list (knowledge-desk.ts, owner 2026-12-29): the number is the list, every item once (a
 * batch by its parts), grouped by task first; dop's preselected answer or "you decide"; Accept N recommended of a
 * group; an answer anywhere takes it out everywhere (the list, the task, the Inbox); what dop accepted by itself, with
 * Undo; the week (dop, people, waiting) and the estimate per threshold.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { AutoApply, DESK_THRESHOLDS, Learner, QUICK_SYSTEM, QuickReview, ReviewDesk, Reviewer, ScriptedModel, deskHold, deskPick, type RecEntry } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform }`,
].join('\n---\n');
const HOUR = 3_600_000;
const DAY = 86_400_000;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kdesk-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  const clock = { t: Date.UTC(2026, 11, 29, 12) };
  const store = memState({ now: () => clock.t });
  const know = store.knowledge('acme');
  const model = new ScriptedModel({ structured: { report: (r) => (r.system === QUICK_SYSTEM ? { questions: [] } : { verdict: 'edit', why: '', fields: [], groups: [] }) }, costUsd: 0.001 });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model, now: () => clock.t });
  const auto = new AutoApply({ store, know, workspace: 'acme', quick, reviewer, now: () => clock.t });
  const desk = new ReviewDesk({ store, know, workspace: 'acme', quick, auto, learner, now: () => clock.t });
  store.upsertTask({ key: 'acme/billing#25', workspace: 'acme', title: 'Move CI to the new runner', state: 'Done' });
  const task = { kind: 'task' as const, ref: 'acme/billing#25', title: 'Move CI to the new runner', at: clock.t - HOUR };
  const learned = (text: string, confidence: number, status: 'proposed' | 'confirmed' = 'proposed') => know.addFact({ node: 'service:billing', text, status, source: { kind: 'learned', by: 'learn', task: task.ref, step: 'move', confidence, origin: task, learnedKind: 'howto' } as never });
  const fact = (text: string, status: 'proposed' | 'confirmed' = 'proposed', kind: 'agent' | 'person' = 'agent', extra: Record<string, unknown> = {}) =>
    know.addFact({ node: 'service:billing', text, status, source: { kind, by: kind === 'person' ? 'anna' : 'core', ...extra } as never });
  return { store, know, learner, reviewer, quick, auto, desk, clock, learned, fact, task };
}

/** A conflict, a duplicate, three sure learned facts of one task, an unsure and a middle one, an agent's proposal of the task, one with no task. */
function sample(w: ReturnType<typeof world>) {
  const ciA = w.fact('CI runs on runner ci-a.', 'confirmed', 'person');
  const ciB = w.know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-b.', status: 'proposed', replaces: ciA.id, source: { kind: 'agent', by: 'core', confidence: 0.9 } } as never);
  const d1 = w.fact('Logs go to Loki.', 'confirmed', 'person');
  const d2 = w.fact('logs go to loki');
  const sure = ['The CI cache lives in /var/cache/ci.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry.'].map((t) => w.learned(t, 0.92));
  const unsure = w.learned('billing may use redis for sessions', 0.3);
  const middle = w.learned('The runner has 8 cores.', 0.5);
  const agent = w.fact('Deploys of billing go through Argo CD.', 'proposed', 'agent', { task: 'acme/billing#25', step: 'deploy' });
  const loose = w.fact('Incidents are announced in #ops.', 'proposed', 'agent');
  return { ciA, ciB, d1, d2, sure, unsure, middle, agent, loose };
}

describe('the review list', () => {
  it('lists every waiting item once (a batch by its parts) and its number is the list', () => {
    const w = world();
    const s = sample(w);
    const v = w.desk.view();
    expect(v.total).toBe(v.items.length);
    // quick answers ask the three sure ones as one batch; the list has each of them once
    expect(w.quick.questions().questions.some((q) => q.kind === 'batch')).toBe(true);
    const refs = v.items.flatMap((x) => x.refs);
    expect(new Set(refs).size).toBe(refs.length);
    for (const f of s.sure) expect(v.items.filter((x) => x.refs.includes(`F${f.id}`))).toHaveLength(1);
    // duplicates and conflicts: one item each (a pair), the members not again on their own
    expect(v.items.find((x) => x.kind === 'conflict')!.refs.sort()).toEqual([`F${s.ciA.id}`, `F${s.ciB.id}`].sort());
    expect(v.items.some((x) => x.id === `F${s.ciB.id}`)).toBe(false);
    // the same items in the Inbox's view: tasks plus the rest add up to the number
    const ib = w.desk.inbox();
    expect(ib.total).toBe(v.total);
    expect(ib.tasks.reduce((n, t) => n + t.n, 0) + ib.other.n).toBe(v.total);
  });

  it('groups by where it came from: the task first (learned and an agent\'s proposal of it), then the clean-up and the rest', () => {
    const w = world();
    const s = sample(w);
    const v = w.desk.view();
    expect(v.groups.map((g) => g.kind)).toEqual(['task', 'proposed', 'cleanup']);
    const t = v.groups[0]!;
    expect(t).toMatchObject({ key: 'task:acme/billing#25', ref: 'acme/billing#25', title: 'Move CI to the new runner', state: 'Done' });
    const inTask = v.items.filter((x) => x.group === t.key).map((x) => x.id).sort();
    expect(inTask).toEqual([...s.sure, s.unsure, s.middle, s.agent].map((f) => `F${f.id}`).sort());
    expect(t.n).toBe(inTask.length);
    expect(v.items.find((x) => x.id === `F${s.agent.id}`)).toMatchObject({ step: 'deploy', origin: { kind: 'task', ref: 'acme/billing#25' } });
    expect(v.items.find((x) => x.id === `F${s.loose.id}`)!.group).toBe('proposed');
    // the list's order is the groups' order
    const order = v.groups.map((g) => g.key);
    const seen = v.items.map((x) => order.indexOf(x.group));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('preselects dop\'s answer when it has something to go on; the unsure middle and an unscored proposal are "you decide"', () => {
    const w = world();
    const s = sample(w);
    const v = w.desk.view();
    const rec = (f: { id: number }) => v.items.find((x) => x.id === `F${f.id}`)!.rec;
    expect(rec(s.sure[0]!)).toMatchObject({ action: 'accept' });
    expect(rec(s.unsure)).toMatchObject({ action: 'reject' });
    expect(rec(s.middle)).toBeNull();
    expect(rec(s.agent)).toBeNull();
    expect(v.items.find((x) => x.kind === 'duplicate')!.rec).toMatchObject({ action: 'merge' });
    expect(v.recommended).toBe(v.items.filter((x) => x.rec).length);
    expect(v.groups[0]!.rec).toBe(4);
    // the rule alone
    const e = (o: Partial<RecEntry>): RecEntry => ({ id: 'F1', stamp: 's', scope: 'facts', group: 'accept', question: 'q', answer: 'accept', label: 'Yes', action: 'accept', refs: ['F1'], confidence: 0.5, why: '', person: false, alternatives: [], ...o });
    expect(deskPick(undefined, e({}))).toBeNull();
    expect(deskPick(undefined, e({ check: 'accept' }))).toMatchObject({ id: 'accept' });
    expect(deskPick(undefined, e({ confidence: 0.6 }))).toMatchObject({ id: 'accept' });
    expect(deskPick(undefined, e({ scope: 'archive', group: 'archive', confidence: null, answer: 'archive' }))).toMatchObject({ id: 'archive' });
    expect(deskPick(undefined, undefined)).toBeNull();
  });

  it('Accept N recommended of one task takes those in; an answer anywhere is gone from the list, the task and the Inbox', () => {
    const w = world();
    const s = sample(w);
    const ib = w.desk.inbox();
    const t = ib.tasks[0]!;
    expect(t.recItems).toHaveLength(4);
    const b = w.auto.acceptAll('anna', { items: t.recItems });
    expect(b.decisions).toHaveLength(4);
    w.desk.drop();
    const v = w.desk.view();
    for (const f of [...s.sure, s.unsure]) expect(v.items.some((x) => x.refs.includes(`F${f.id}`))).toBe(false);
    expect(w.know.getFact(s.sure[0]!.id)!.status).toBe('confirmed');
    expect(w.know.getFact(s.unsure.id)!.status).toBe('retired');
    // the two "you decide" ones still wait with the task
    expect(w.desk.forTask('acme/billing#25').items.map((x) => x.id).sort()).toEqual([`F${s.middle.id}`, `F${s.agent.id}`].sort());
    // one answer (the quick answer's API): gone from the task, the list and the Inbox
    const it = v.items.find((x) => x.id === `F${s.agent.id}`)!;
    w.auto.answer('anna', { id: it.id, answer: 'accept', stamp: it.stamp });
    w.desk.drop();
    expect(w.desk.forTask('acme/billing#25').items.map((x) => x.id)).toEqual([`F${s.middle.id}`]);
    expect(w.desk.view().items.some((x) => x.id === it.id)).toBe(false);
    expect(w.desk.inbox().tasks[0]!.n).toBe(1);
  });

  it('Accept all from this task: the person\'s own answer for each item (also against dop\'s), one batch, one Undo; a stale or unknown answer is skipped', () => {
    const w = world();
    const s = sample(w);
    const items = w.desk.forTask('acme/billing#25').items;
    const yes = items.map((x) => ({ id: x.id, stamp: x.stamp, answer: x.answers.find((a) => a.action === 'accept')!.id }));
    const unsure = items.find((x) => x.id === `F${s.unsure.id}`)!;
    // dop recommends dropping the unsure one; the person says Yes to all
    expect(unsure.rec!.action).toBe('reject');
    const stale = { id: `F${s.loose.id}`, stamp: 'old', answer: 'accept' };
    const none = { id: `F${s.middle.id}`, stamp: items.find((x) => x.id === `F${s.middle.id}`)!.stamp, answer: 'no-such' };
    const b = w.auto.acceptAll('anna', { items: [...yes.filter((x) => x.id !== none.id), stale, none] });
    expect(b.decisions).toHaveLength(items.length - 1);
    expect(b.skipped.map((x) => x.id).sort()).toEqual([stale.id, none.id].sort());
    expect(b.skipped.find((x) => x.id === none.id)!.why).toMatch(/no answer no-such/);
    for (const f of [...s.sure, s.unsure, s.agent]) expect(w.know.getFact(f.id)!.status).toBe('confirmed');
    // recorded as the person's pick where it differs from dop's, as dop's where it is the same
    expect(b.decisions.find((d) => d.id === unsure.id)!.recommended).toBe(false);
    expect(b.decisions.find((d) => d.id === `F${s.sure[0]!.id}`)!.recommended).toBe(true);
    w.desk.drop();
    expect(w.desk.forTask('acme/billing#25').items.map((x) => x.id)).toEqual([`F${s.middle.id}`]);
    w.auto.undo('anna', { batch: b.id });
    for (const f of [...s.sure, s.unsure, s.agent]) expect(w.know.getFact(f.id)!.status).toBe('proposed');
  });

  it('lists what dop took in by itself this week, per task too, and Undo takes it back', () => {
    const w = world();
    const a = w.learned('The CI cache is pruned nightly.', 0.9, 'confirmed');
    const old = w.learned('An old one.', 0.9, 'confirmed');
    w.know.decideFact(w.learned('A person confirmed this one.', 0.7).id, 'confirmed', 'anna');
    // a week ago and more: not this week
    w.clock.t += 8 * DAY;
    const b = w.learned('Releases are tagged after the deploy.', 0.85, 'confirmed');
    const acc = w.desk.accepted(7);
    expect(acc.map((x) => x.ref)).toEqual([`F${b.id}`]);
    expect(acc[0]).toMatchObject({ by: 'learn', origin: { kind: 'task', ref: 'acme/billing#25' }, undo: { ref: `F${b.id}` } });
    // the task's tab looks back 30 days (newest first), never what a person decided
    expect(w.desk.forTask('acme/billing#25').accepted.map((x) => x.ref)).toEqual([`F${b.id}`, `F${old.id}`, `F${a.id}`]);
    w.desk.undoAccepted('anna', { ref: `F${b.id}` });
    expect(w.know.getFact(b.id)!.status).toBe('retired');
    expect(w.desk.accepted(7)).toEqual([]);
    expect(() => w.desk.undoAccepted('anna', { ref: `F${b.id}` })).toThrow(/not a fact dop took in/);
  });
});

describe('the week', () => {
  it('counts per day what dop decided, what people decided and what waits; the estimate follows the threshold', () => {
    const w = world();
    const now = w.clock.t;
    // two days ago: the learn step took in 3 (0.9) and sent 2 to review (0.7, 0.5)
    w.clock.t = now - 2 * DAY;
    const took = [0.9, 0.92, 0.95].map((c, i) => w.learned(`taken ${i}`, c, 'confirmed'));
    const sent = [0.7, 0.5].map((c, i) => w.learned(`sent ${i}`, c));
    w.store.audit({ actor: 'core', kind: 'knowledge.learn', data: { workspace: 'acme', nodes: { accepted: 0, review: 0 }, edges: { accepted: 0, review: 0 }, facts: { accepted: 3, review: 2 }, items: [...took, ...sent].map((f) => `F${f.id}`) } });
    // yesterday: a person dropped one of them
    w.clock.t = now - DAY;
    const q = w.desk.view().items.find((x) => x.id === `F${sent[1]!.id}`)!;
    w.auto.answer('anna', { id: q.id, answer: 'reject', stamp: q.stamp });
    w.desk.drop();
    // today: an agent proposed one; the auto mode took one in
    w.clock.t = now;
    w.fact('Deploys go through Argo CD.');
    const autoOne = w.learned('Auto mode accepts this one.', 0.95);
    w.auto.setPolicy('anna', { recommended: true });
    expect(w.know.getFact(autoOne.id)!.status).toBe('confirmed');
    w.desk.drop();
    const st = w.desk.stats({ days: 7 });
    expect(st.days).toHaveLength(7);
    expect(st.days[6]!.day).toBe('2026-12-29');
    const d = (i: number) => st.days[i]!;
    expect(d(4)).toMatchObject({ auto: 3, person: 0 });
    expect(d(5)).toMatchObject({ auto: 0, person: 1 });
    // the auto mode's accept is dop's, not the person's who switched it on
    expect(d(6)).toMatchObject({ auto: 1, person: 0 });
    // waiting: the 0.7 one (two days ago) and the agent's (today)
    expect(d(4).waiting + d(6).waiting).toBe(2);
    expect(st.total).toBe(2);
    expect(st.totals).toMatchObject({ auto: 4, person: 1, waiting: 2 });
    // at 0.8 (now): 1 person decision + 2 waiting; the learn step's 0.7 and 0.5 are below it
    expect(st.estimate.min).toBe(0.8);
    expect(st.estimate.perWeek).toBe(3);
    const at = (t: number) => st.estimate.options.find((o) => o.min === t)!.perWeek;
    expect(st.estimate.options.map((o) => o.min)).toEqual(DESK_THRESHOLDS);
    expect(at(0.6)).toBe(2); // the 0.7 one would have gone in at once
    expect(at(0.95)).toBe(5); // the 0.9 and 0.92 ones would come to a person too
    expect(at(0.6)).toBeLessThanOrEqual(at(0.8));
  });

  it('days follow the browser\'s time zone', () => {
    const w = world();
    // 23:30 UTC on 28 Dec is 00:30 on 29 Dec in UTC+1 (getTimezoneOffset -60)
    w.clock.t = Date.UTC(2026, 11, 28, 23, 30);
    w.fact('A late one.');
    w.clock.t = Date.UTC(2026, 11, 29, 12);
    expect(w.desk.stats({ days: 2, tzOffset: -60 }).days.map((x) => [x.day, x.waiting])).toEqual([['2026-12-28', 0], ['2026-12-29', 1]]);
    expect(w.desk.stats({ days: 2, tzOffset: 0 }).days.map((x) => [x.day, x.waiting])).toEqual([['2026-12-28', 1], ['2026-12-29', 0]]);
  });
});

describe('confirm all from an import (owner 2026-12-31)', () => {
  const imported = (w: ReturnType<typeof world>, batch: string, text: string, extra: Record<string, unknown> = {}) => w.know.addFact({ node: 'service:billing', text, status: 'proposed', ...extra,
    source: { kind: 'import', by: 'anna', note: `knowledge import ${batch} from file kb.zip`, origin: { kind: 'import', ref: batch, title: 'knowledge import of kb.zip', at: w.clock.t }, imported: { batch, from: 'file kb.zip', ref: 'D1', kind: 'import', by: 'anna', status: 'proposed' } } } as never);
  const batchDraft = (w: ReturnType<typeof world>, batch: string, facts: number) => w.know.setDraft(`I:${batch}`, { id: batch, at: w.clock.t - HOUR, by: 'anna', from: 'file kb.zip', counts: { facts } });

  it('groups an import with its file, date and count; holds the secret-like and conflicting; confirms the rest in one call; Undo restores them', () => {
    const w = world();
    const ok = ['Billing deploys go through Argo CD.', 'Deploy windows are Tuesdays and Thursdays.', 'The billing database is Postgres 16.'].map((t) => imported(w, 'I1', t));
    const secret = imported(w, 'I1', 'The old bastion token was [REDACTED:github-token]; it is revoked.');
    const old = imported(w, 'I1', 'Billing runs 3 replicas.');
    // another proposal says it replaces one of the import's facts: a conflict, in Clean-up
    w.know.addFact({ node: 'service:billing', text: 'Billing runs 5 replicas.', status: 'proposed', replaces: old.id, source: { kind: 'agent', by: 'core' } } as never);
    w.fact('Incidents are announced in #ops.');
    batchDraft(w, 'I1', 5);
    const v = w.desk.view();
    const g = v.groups.find((x) => x.key === 'import:I1')!;
    expect(g.kind).toBe('import');
    expect(g.import).toMatchObject({ batch: 'I1', file: 'kb.zip', by: 'anna', at: w.clock.t - HOUR, held: 1, cleanup: 1 });
    const items = v.items.filter((x) => x.group === 'import:I1');
    expect(items.map((x) => x.id).sort()).toEqual([...ok, secret].map((f) => `F${f.id}`).sort());
    expect(items.find((x) => x.id === `F${secret.id}`)!.hold!.kind).toBe('secret');
    expect(v.items.find((x) => x.text === 'Incidents are announced in #ops.')!.group).toBe('proposed');
    expect(w.desk.inbox().other.parts).toMatchObject({ import: 4 });
    // a stale stamp is skipped, not confirmed; the secret-like one is held and stays listed
    const sent = items.map((x) => ({ id: x.id, stamp: x.id === `F${ok[2]!.id}` ? 'old' : x.stamp }));
    const r = w.desk.confirmAll('anna', { items: sent, import: 'I1' });
    expect(r.confirmed).toBe(2);
    expect(r.held).toEqual([expect.objectContaining({ id: `F${secret.id}`, kind: 'secret' })]);
    expect(r.skipped).toEqual([expect.objectContaining({ id: `F${ok[2]!.id}` })]);
    expect(r.batches).toHaveLength(1);
    expect(w.know.getFact(ok[0]!.id)!.status).toBe('confirmed');
    expect(w.know.getFact(secret.id)!.status).toBe('proposed');
    expect(w.know.getFact(old.id)!.status).toBe('proposed');
    expect(w.desk.view().items.some((x) => x.id === `F${secret.id}`)).toBe(true);
    expect(w.store.auditOf(['knowledge.review.confirm_all']).at(-1)!.data).toMatchObject({ import: 'I1', confirmed: 2, held: 1, skipped: 1 });
    // the existing batch Undo takes them back
    const u = w.auto.undo('anna', { batches: r.batches });
    expect(u.done).toHaveLength(2);
    w.desk.drop();
    expect(w.know.getFact(ok[0]!.id)!.status).toBe('proposed');
    expect(w.desk.view().groups.find((x) => x.key === 'import:I1')!.n).toBe(4);
    // nothing of another import, and nothing sent: refused or skipped
    expect(() => w.desk.confirmAll('anna', { items: [] })).toThrow(/items/);
    expect(w.desk.confirmAll('anna', { items: [{ id: `F${ok[0]!.id}`, stamp: items[0]!.stamp }], import: 'I9' }).confirmed).toBe(0);
  });

  it('counts a right or a rule as risky (still confirmed), a node\'s reach alone not; a contradiction is held', () => {
    const w = world();
    const grant = imported(w, 'I3', 'The agent may restart billing without asking.');
    const plain = imported(w, 'I3', 'Billing logs go to Loki.');
    batchDraft(w, 'I3', 2);
    const v = w.desk.view();
    expect(v.items.find((x) => x.id === `F${grant.id}`)!.risky).toMatch(/^a person decides: R4/);
    expect(v.items.find((x) => x.id === `F${plain.id}`)!.risky).toBeNull();
    expect(v.groups.find((x) => x.key === 'import:I3')!.import).toMatchObject({ risky: 1, held: 0 });
    expect(deskHold('Billing runs 3 replicas.', { grounds: [{ kind: 'contradicted', ok: false, label: 'contradicts F2: 5 replicas' }] })).toEqual({ kind: 'conflict', why: 'contradicts F2: 5 replicas: decide it by hand' });
    expect(deskHold('Billing runs 3 replicas.', { grounds: [{ kind: 'corroborated', ok: true, label: 'x' }] })).toBeNull();
    expect(deskHold(`The token is ghp_${'A1b2C3d4'.repeat(5)}.`, null)!.kind).toBe('secret');
    const r = w.desk.confirmAll('anna', { items: v.items.filter((x) => x.group === 'import:I3').map((x) => ({ id: x.id, stamp: x.stamp })), import: 'I3' });
    expect(r.confirmed).toBe(2);
  });

  it('hundreds in one call: the batches of 500, one Undo for all', () => {
    const w = world();
    const n = 620;
    for (let i = 0; i < n; i++) imported(w, 'I2', `Service number ${i} listens on port ${10_000 + i}.`);
    batchDraft(w, 'I2', n);
    const v = w.desk.view();
    const items = v.items.filter((x) => x.group === 'import:I2');
    expect(items).toHaveLength(n);
    const r = w.desk.confirmAll('anna', { items: items.map((x) => ({ id: x.id, stamp: x.stamp })), import: 'I2' });
    expect(r.confirmed).toBe(n);
    expect(r.batches).toHaveLength(2);
    expect(w.desk.view().items.filter((x) => x.group === 'import:I2')).toHaveLength(0);
    expect(w.auto.undo('anna', { batches: r.batches }).done).toHaveLength(n);
    w.desk.drop();
    expect(w.desk.view().items.filter((x) => x.group === 'import:I2')).toHaveLength(n);
  });
});
