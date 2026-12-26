/**
 * Knowledge from answers (SPEC §5.6.15): a person's answer to dop's questions is split into facts by one small call;
 * durable ones are saved CONFIRMED on the task's service as the person's, "from your answer on <task>"; one-offs stay
 * on the task; code drops what no answer shows, secrets and logs; one Undo archives what the answer saved.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { AnswerKnowledge, LEARN_DEFAULTS, ScriptedModel, addAsk, answerAsk, makeRedactor } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

function world(facts: unknown[], o: { blocked?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-afacts-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, match: { projects: [PAY] } }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  store.upsertTask({ key: 'PAY-12', workspace: 'acme', title: 'Roll the invoice worker to 2.4', state: 'Clarifying' });
  store.audit({ task: 'PAY-12', actor: 'core', kind: 'task.service', data: { service: 'billing', why: 'project PAY' } });
  const model = new ScriptedModel({ structured: { report: () => ({ facts }) }, costUsd: 0.0021 });
  const k = new AnswerKnowledge({ store, know, catalogue: () => cat, workspace: 'acme', model, learner: { blocked: () => o.blocked, settings: () => LEARN_DEFAULTS } });
  return { store, know, k, model };
}

const ANSWER = 'Deploys of billing go through Argo CD, only on weekdays before 16:00; dana approves them. This time use branch hotfix-2.4, and yes, go ahead.';

describe('knowledge from answers', () => {
  it('durable facts are saved confirmed on the service as the person\'s; one-offs stay on the task; code drops the rest', async () => {
    const w = world([
      { text: 'Billing is deployed through Argo CD.', durable: true, evidence: ['A1'] },
      { text: 'Billing deploys go out only on weekdays before 16:00; dana approves them.', durable: true, about: 'service', evidence: ['A1'] },
      { text: 'The Payments team reviews every billing deploy.', durable: true, about: 'team', evidence: ['A1'] },
      { text: 'Use branch hotfix-2.4 for this change.', durable: false, evidence: ['A1'] },
      { text: 'Billing runs on Kubernetes 1.31.', durable: true, evidence: [] },
      { text: 'The ledger is written in Rust.', durable: true, evidence: ['A1'] },
      { text: 'The deploy key is ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB', durable: true, evidence: ['A1'] },
      { text: 'Billing is deployed through Argo CD.', durable: true, evidence: ['A9'] },
    ]);
    const r = (await w.k.read('anna', { task: 'PAY-12', kind: 'clarify', ref: 'dash-1', questions: ['How is billing deployed?', 'Which branch?'], answers: [ANSWER] }))!;
    expect(r).toMatchObject({ status: 'done', task: 'PAY-12', kind: 'clarify', by: 'anna', costUsd: 0.0021 });
    expect(r.facts.map((f) => [f.text, f.node, f.where])).toEqual([
      ['Billing is deployed through Argo CD.', 'service:billing', 'Billing API'],
      ['Billing deploys go out only on weekdays before 16:00; dana approves them.', 'service:billing', 'Billing API'],
      ['The Payments team reviews every billing deploy.', 'org:payments', 'Payments'],
    ]);
    expect(r.oneOffs).toEqual(['Use branch hotfix-2.4 for this change.']);
    expect(r.dropped).toEqual([
      'Billing runs on Kubernetes 1.31.: no answer behind it',
      'The ledger is written in Rust.: not what the answer says',
      'a fact that looked like a secret',
      'Billing is deployed through Argo CD.: no answer behind it',
    ]);
    const f = w.know.getFact(r.facts[0]!.id)!;
    expect(f).toMatchObject({ status: 'confirmed', by: 'anna', decidedBy: 'anna', source: { kind: 'person', task: 'PAY-12', note: 'answer:PAY-12', why: 'from your answer on PAY-12' } });
    expect(w.store.auditOf(['model.usage']).at(-1)!.data).toMatchObject({ what: 'learn' });
    // listed with the task; a second answer with a known fact says so and saves nothing twice
    expect(w.k.list({ task: 'PAY-12' }).map((x) => x.id)).toEqual([r.id]);
    const again = (await w.k.read('anna', { task: 'PAY-12', kind: 'clarify', ref: 'dash-2', questions: [], answers: [ANSWER] }))!;
    expect(again.facts[0]).toMatchObject({ id: r.facts[0]!.id, known: true });
    // Undo: the answer's own facts are archived, a fact known before is left alone; only the person who answered
    expect(() => w.k.undo('ben', r.id)).toThrow(/only anna/);
    const u = w.k.undo('anna', r.id);
    expect(u.undone?.by).toBe('anna');
    expect(u.facts.map((x) => x.status)).toEqual(['retired', 'retired', 'retired']);
    expect(() => w.k.undo('anna', r.id)).toThrow(/undone already/);
    expect(w.k.undo('anna', again.id).facts[0]!.status).toBe('retired'); // known: left as it was (retired by the first undo)
    expect(w.store.auditOf(['knowledge.from-answer.undo']).length).toBe(2);
  });

  it('skipped without a model or budget, never for a seat; failure is said', async () => {
    const w = world([], { blocked: 'the learning budget of today is spent' });
    const r = (await w.k.read('anna', { task: 'PAY-12', kind: 'clarify', ref: 'x', questions: ['q'], answers: ['Billing deploys through Argo CD'] }))!;
    expect(r).toMatchObject({ status: 'skipped', why: 'the learning budget of today is spent', facts: [] });
    expect(w.model.log).toEqual([]);
    expect(await w.k.read('mcp:bot', { task: 'PAY-12', kind: 'clarify', ref: 'y', questions: [], answers: ['x y z'] })).toBeUndefined();
    expect(await w.k.read('anna', { task: 'PAY-12', kind: 'clarify', ref: 'z', questions: [], answers: ['  '] })).toBeUndefined();
  });

  it('an agent\'s question: the answer is kept on the task (scratch), dop lifts the durable part to the service', async () => {
    const w = world([{ text: 'Billing rollbacks are done with argo rollback.', durable: true, evidence: ['A1'] }]);
    const a = addAsk(w.store, { task: 'PAY-12', kind: 'step', step: 'plan', by: 'task-agent', questions: [{ id: 'q1', text: 'How is a bad billing release rolled back?', node: 'service:billing' }] }, makeRedactor());
    const done = answerAsk({ store: w.store, know: w.know, redact: makeRedactor() }, a.id, 'anna', { answers: { q1: 'with argo rollback, then tell #payments' }, scratch: true });
    expect(w.know.getFact(done.answers![0]!.fact!)!.node).toBe('task:PAY-12');
    const r = (await w.k.read('anna', { task: 'PAY-12', kind: 'ask', ref: String(a.id), questions: [a.questions[0]!.text], answers: ['with argo rollback, then tell #payments'] }))!;
    expect(r.facts.map((f) => [f.node, f.text])).toEqual([['service:billing', 'Billing rollbacks are done with argo rollback.']]);
  });
});
