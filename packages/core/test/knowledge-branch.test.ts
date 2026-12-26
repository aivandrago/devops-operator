/**
 * Confirm a branch (SPEC §5.6.16): "Confirm all on <node>" (with what is below it, ticked) confirms the proposed facts
 * the preview showed, as the person, in one audited batch; a starter fact with a blank is left out; a fact changed since
 * the preview is skipped; a correction of a person's fact is marked; Undo puts every fact back, the replaced one too.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { BranchConfirm } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-branch-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod] }`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const learned = (node: string, text: string, confidence = 0.7) => know.addFact({ node, text, status: 'proposed', source: { kind: 'learned', by: 'learn', confidence, origin: { kind: 'task', ref: 'PAY-1', title: 't', at: 1 } } });
  const anna = know.addFact({ node: 'service:billing', text: 'Billing runs two replicas.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const f = {
    a: learned('service:billing', 'Billing migrations take four minutes.'),
    b: learned('service:billing/env:prod', 'Billing prod is behind the gateway.'),
    c: know.addFact({ node: 'service:billing', text: 'Billing runs three replicas.', status: 'proposed', replaces: anna.id, source: { kind: 'agent', by: 'task-agent', task: 'PAY-2' } }),
    blank: know.addFact({ node: 'service:billing', text: 'Billing is owned by [to fill: the team].', status: 'proposed', source: { kind: 'import', by: 'lee (template)' } }),
    other: learned('service:ledger', 'Ledger is append-only.'),
  };
  return { store, know, f, anna, b: new BranchConfirm({ store, know, catalogue: () => cat, workspace: 'acme' }) };
}

describe('confirm a branch', () => {
  it('the preview: the node only, or with what is below; blanks left out; a correction of a person\'s fact marked', () => {
    const w = world();
    const own = w.b.preview('service:billing', false);
    expect(own.items.map((i) => i.id)).toEqual([w.f.a.id, w.f.c.id]);
    expect(own.items[1]).toMatchObject({ person: true, replaces: { id: w.anna.id, text: 'Billing runs two replicas.' }, source: 'proposed by an agent in PAY-2' });
    expect(own.items[0]).toMatchObject({ where: 'Billing API', confidence: 0.7, source: 'learned from task PAY-1', person: false });
    expect(own.skipped.map((x) => x.id)).toEqual([w.f.blank.id]);
    expect(w.b.preview('service:billing', true).items.map((i) => i.id)).toEqual([w.f.a.id, w.f.b.id, w.f.c.id]);
    expect(w.b.preview('org:payments', true).items.map((i) => i.id).sort()).toEqual([w.f.a.id, w.f.b.id, w.f.c.id, w.f.other.id].sort());
    expect(() => w.b.preview('service:nowhere', false)).toThrow(/not a node/);
  });

  it('one confirm as the person; a changed fact or one outside the branch is skipped; Undo puts all back', () => {
    const w = world();
    const p = w.b.preview('service:billing', true);
    // a fact changes after the preview: skipped and said
    w.know.updateFact(w.f.b.id, { text: 'Billing prod sits behind the API gateway.' }, 'ben');
    const r = w.b.confirm('dana', { node: 'service:billing', below: true, items: [...p.items.map((i) => ({ id: i.id, stamp: i.stamp })), { id: w.f.other.id, stamp: 'x' }, { id: w.f.blank.id, stamp: 'x' }] });
    expect(r.confirmed).toEqual([w.f.a.id, w.f.c.id]);
    expect(r.skipped).toEqual([{ id: w.f.b.id, why: 'changed since the preview' }, { id: w.f.other.id, why: 'not in this branch, or a starter fact with a blank' }, { id: w.f.blank.id, why: 'not in this branch, or a starter fact with a blank' }]);
    expect(w.know.getFact(w.f.a.id)).toMatchObject({ status: 'confirmed', decidedBy: 'dana' });
    expect(w.know.getFact(w.anna.id)!.status).toBe('retired');
    expect(w.store.auditOf(['knowledge.branch.item']).length).toBe(2);
    expect(w.store.auditOf(['knowledge.branch.batch']).at(-1)).toMatchObject({ actor: 'dana', data: { node: 'service:billing', below: true, confirmed: [w.f.a.id, w.f.c.id] } });
    expect(() => w.b.confirm('mcp:bot', { node: 'service:billing', items: [{ id: 1, stamp: 'x' }] })).toThrow(/may not confirm/);
    expect(() => w.b.confirm('dana', { node: 'service:billing', items: [] })).toThrow(/items/);
    const u = w.b.undo('dana', r.id);
    expect(u.undone).toMatchObject({ by: 'dana', facts: [w.f.a.id, w.f.c.id], left: [] });
    expect(w.know.getFact(w.f.a.id)!.status).toBe('proposed');
    expect(w.know.getFact(w.f.c.id)!.status).toBe('proposed');
    expect(w.know.getFact(w.anna.id)!.status).toBe('confirmed');
    expect(() => w.b.undo('dana', r.id)).toThrow(/undone already/);
    expect(w.b.batches()[0]!.id).toBe(r.id);
  });

  it('Undo leaves a fact that was changed after the confirm, and says so', () => {
    const w = world();
    const p = w.b.preview('service:billing', false);
    const r = w.b.confirm('dana', { node: 'service:billing', items: p.items.map((i) => ({ id: i.id, stamp: i.stamp })) });
    w.know.updateFact(w.f.a.id, { text: 'Billing migrations take five minutes.' }, 'ben');
    const u = w.b.undo('dana', r.id);
    expect(u.undone!.facts).toEqual([w.f.c.id]);
    expect(u.undone!.left[0]).toMatchObject({ id: w.f.a.id });
    expect(w.know.getFact(w.f.a.id)!.status).toBe('confirmed');
  });
});
