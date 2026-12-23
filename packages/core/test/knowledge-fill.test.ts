/**
 * Easier facts: a starter fact's blanks filled in and confirmed in one action (edit + confirm by the same person, both
 * in the history and the audit), Fill all (filled ones saved, the rest skipped), Quick add (node, topic, confirmed at
 * once), and the suggestions for blanks from this profile's own resources.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, KnowledgeView, Operator, ScriptedModel, blanksOf } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod] }`,
].join('\n---\n');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kfill-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => cat, workspace: 'acme' });
  const draft = (node: string, text: string) => view.draft('anna', { node, text }, 'knowledge-small-company');
  return { cat, store, view, draft };
}

describe('filling in starter facts', () => {
  it('blanks are read in order with their hints', () => {
    expect(blanksOf('Deploys go through [to fill: the pipeline or tool every team uses]; ask at [to fill: its channel].')).toEqual(['the pipeline or tool every team uses', 'its channel']);
    expect(blanksOf('No blank here.')).toEqual([]);
  });

  it('Save and confirm: the answers replace the blanks, then the fact is confirmed; history and audit say edit + confirm by the same person', () => {
    const { view, store, draft } = world();
    const f = draft('org:acme-co', 'Production changes need approval from [to fill: who approves them] before they start, in [to fill: the channel].');
    // a blank left empty, the wrong number of answers, a secret: nothing is saved
    expect(() => view.fill('boris', f.id, { answers: ['the platform lead', ' '] })).toThrow(/fill in "the channel" first/);
    expect(() => view.fill('boris', f.id, { answers: ['the platform lead'] })).toThrow(/2 blanks/);
    expect(() => view.fill('boris', f.id, { answers: ['the platform lead', 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB'] })).toThrow(/secret/);
    expect(() => view.fill('boris', f.id, { text: 'Still [to fill: something].' })).toThrow(/to fill/);
    expect(store.knowledge('acme').getFact(f.id)!.status).toBe('proposed');
    expect(store.knowledge('acme').getFact(f.id)!.text).toMatch(/\[to fill/);

    const done = view.fill('boris', f.id, { answers: ['  the platform\nlead ', '#prod-changes'] });
    expect(done).toMatchObject({ status: 'confirmed', decidedBy: 'boris', text: 'Production changes need approval from the platform lead before they start, in #prod-changes.' });
    expect(view.history(f.id).map((x) => [x.action, x.by])).toEqual([['proposed', 'anna (template knowledge-small-company)'], ['edited', 'boris'], ['confirmed', 'boris']]);
    const audit = store.auditRows(0, 100).filter((r) => r.kind.startsWith('knowledge.') && (r.data as { id?: number }).id === f.id);
    expect(audit.map((r) => [r.kind, r.actor, (r.data as { filled?: boolean }).filled ?? null])).toEqual([['knowledge.drafted', 'anna', null], ['knowledge.edit', 'boris', true], ['knowledge.confirm', 'boris', true]]);
    // once confirmed it is not filled again; plain Confirm still refuses a fact with a blank
    expect(() => view.fill('boris', f.id, { answers: ['x', 'y'] })).toThrow(/confirmed/);
    const g = draft('org:acme-co', 'The on-call rotation lives in [to fill: the tool or page with the rotation].');
    expect(() => view.act('boris', g.id, { action: 'confirm' })).toThrow(/to fill/);
    // a whole new text is fine too
    expect(view.fill('anna', g.id, { text: 'The on-call rotation lives in the team calendar.' }).status).toBe('confirmed');
  });

  it('Fill all: the filled ones are saved and confirmed, the empty ones skipped, a refused one said with why', () => {
    const { view, draft } = world();
    const a = draft('org:acme-co', 'Incidents are reported in [to fill: the channel or tracker for incidents].');
    const b = draft('service:billing', 'Billing is deployed by [to fill: the pipeline or tool that deploys it].');
    const c = draft('service:billing', 'When Billing is down, page [to fill: who, or which rotation].');
    const d = draft('service:billing', 'Runbooks for Billing live in [to fill: a repository folder or a page].');
    const r = view.fillMany('anna', [
      { id: a.id, answers: ['#incidents'] }, { id: b.id, answers: ['Argo CD'] }, { id: c.id, answers: [''] }, { id: d.id, answers: ['x', 'y'] },
    ]);
    expect(r.confirmed).toEqual([a.id, b.id]);
    expect(r.skipped).toEqual([{ id: c.id, why: 'not filled in' }, { id: d.id, why: expect.stringMatching(/1 blank/) }]);
    expect(view.waiting()).toBe(2);
    expect(() => view.fillMany('anna', [])).toThrow(/items/);
    expect(() => view.fillMany('anna', [{ id: 'x' }])).toThrow(/id/);
  });
});

describe('quick add', () => {
  it('on the node given, else the company; a topic is kept; confirmed at once (a person wrote it); no blank, no secret, no unknown topic', () => {
    const { view, store } = world();
    const f = view.add('anna', { node: 'service:billing/env:prod', text: 'Billing prod has three replicas.', topic: 'where' });
    expect(f).toMatchObject({ node: 'service:billing/env:prod', status: 'confirmed', decidedBy: 'anna', source: { kind: 'person', by: 'anna', topic: 'where' } });
    const g = view.add('anna', { text: 'Every prod change needs a ticket.' });
    expect(g.node).toBe('org:acme-co');
    expect(g.source.topic).toBeUndefined();
    expect(() => view.add('anna', { text: 'x', topic: 'gossip' })).toThrow(/topic is one of rule, where, contact, howto/);
    expect(() => view.add('anna', { text: 'Deploys go through [to fill: the pipeline].' })).toThrow(/to fill/);
    expect(() => view.add('anna', { node: 'service:nowhere', text: 'x' })).toThrow(/not a node/);
    expect(store.auditRows(0, 100).find((r) => r.kind === 'knowledge.added' && (r.data as { id: number }).id === f.id)!.data).toMatchObject({ topic: 'where' });
    // the topic stays with the fact as the page reads it
    expect(view.service('billing').facts.find((x) => x.id === f.id)!.source.topic).toBe('where');
  });
});

describe('suggestions for blanks', () => {
  it('only what this profile has: the Policy approvers, its Slack intake channels and groups, its trackers, its tool servers', () => {
    const { view, cat } = world();
    const s = view.suggestions();
    expect(s.approvers).toEqual(['platform-lead']);
    expect(s.channels).toEqual(['#devops-help', '@devops', '@sre', '@devopsteam']);
    expect(s.trackers).toEqual(['Jira PLAT']);
    expect(s.tools.length).toBeGreaterThan(0);
    for (const t of s.tools) expect(cat.find('ToolServer', t, 'acme')).toBeTruthy();
    // another profile: its own Policy and tracker, never acme's
    const store = new SqliteStateStore(':memory:');
    const g = new KnowledgeView({ store, know: store.knowledge('globex'), catalogue: () => cat, workspace: 'globex' }).suggestions();
    expect(g.approvers).toEqual(['platform-lead', 'globex-oncall']);
    expect(g.trackers).toEqual(['Jira OPS']);
    expect(g.channels).toEqual([]);
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('fill (one fact), facts/fill (many), facts with a topic, suggestions', async () => {
    const { store, cat, view, draft } = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kfill-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const a = draft('org:acme-co', 'Incidents are reported in [to fill: the channel or tracker for incidents].');
    const b = draft('service:billing', 'Billing is deployed by [to fill: the pipeline or tool that deploys it].');
    const c = draft('service:billing', 'When Billing is down, page [to fill: who, or which rotation].');
    expect((await call('POST', `/api/knowledge/facts/${a.id}`, { action: 'fill', answers: [''] })).status).toBe(400);
    const one = await call('POST', `/api/knowledge/facts/${a.id}`, { action: 'fill', answers: ['#incidents'] });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ status: 'confirmed', decidedBy: 'anna', text: 'Incidents are reported in #incidents.' });
    const many = await call('POST', '/api/knowledge/facts/fill', { items: [{ id: b.id, answers: ['Argo CD'] }, { id: c.id, answers: [''] }] });
    expect(many.body).toEqual({ confirmed: [b.id], skipped: [{ id: c.id, why: 'not filled in' }] });
    const added = await call('POST', '/api/knowledge/facts', { node: 'service:billing', text: 'Billing owners are reached at #billing.', topic: 'contact' });
    expect(added.body).toMatchObject({ status: 'confirmed', source: { topic: 'contact' } });
    expect((await call('POST', '/api/knowledge/facts', { text: 'x', topic: 'nope' })).status).toBe(400);
    const sg = await call('GET', '/api/knowledge/suggestions');
    expect(sg.body.approvers).toEqual(['platform-lead']);
  });
});
