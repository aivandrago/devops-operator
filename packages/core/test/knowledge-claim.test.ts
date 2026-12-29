/**
 * Claims (SPEC §5.6.22): who said it, what it rests on, when it was true. The same answers from SQLite and from the
 * embedded store; quotes checked by code; doubt when the words go, and its end when they are back; the past by the day.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore, claimOf, dayOf, isDay, settle, type Fact, type KnowledgeStore } from '@devops-operator/state';
import { Claims, KnowledgeTree, KnowledgeView, answerClaim, assembleKnowledge, knowledgeTools, scopesOf } from '../src/index.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1, 12);
const DOC = { service: 'billing', repo: 'gitea:acme/billing', path: 'docs/deploy.md' };
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-claim-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), [`${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`, `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co }`].join('\n---\n'));
  const cat = loadCatalogue(dir);
  const clock = { t: T0 };
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme') as KnowledgeStore;
  (know as unknown as { now: () => number }).now = () => clock.t;
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme', now: () => clock.t });
  const claims = new Claims({ know, store, workspace: 'acme', now: () => clock.t });
  let n = 0;
  const put = (text: string, d: Partial<typeof DOC> = {}, sha = `sha${++n}`) => know.putFile({ ...DOC, ...d, sha, commit: `c0ffee${n}`, bytes: text.length, chunks: text.split('\n\n').map((t) => ({ heading: 'Deploys', text: t, node: 'service:billing' })) });
  const doc = () => `D${know.chunks({ ...DOC })[0]!.id}`;
  return { cat, clock, store, know, view, claims, put, doc };
}
type W = ReturnType<typeof world>;
const QUOTE = 'Deploys go out on Tuesdays only.';
const quoted = (w: W, text = 'Billing is deployed on Tuesdays only.', o = {}): Fact => w.view.add('dana', { node: 'service:billing', text, said: 'Anna', from: '2026-10-05', basis: [{ doc: w.doc(), quote: QUOTE }], ...o });

describe('claims', () => {
  it('any fact written before claims reads as one, and nothing is rewritten', () => {
    const { know } = world();
    const f = know.addFact({ node: 'service:billing', text: 'Old fact', status: 'confirmed', source: { kind: 'person', by: 'dana', evidence: ['task KD-5 step 2'] }, expires: Date.UTC(2027, 0, 1) });
    const learned = know.addFact({ node: 'service:billing', text: 'Learned fact', status: 'confirmed', source: { kind: 'learned', by: 'learn', evidence: ['task KD-6'] } });
    const src = know.addFact({ node: 'service:billing', text: 'From a page', status: 'confirmed', source: { kind: 'import', by: 'dana', note: 'src:Sx1', evidence: ['https://docs.example.org', 'the words'] } });
    expect(claimOf(f)).toEqual({ said: 'dana', basis: [{ kind: 'text', text: 'task KD-5 step 2' }], to: '2027-01-01' });
    expect(claimOf(learned).said).toBeUndefined();
    expect(claimOf(src)).toMatchObject({ basis: [{ kind: 'source', source: 'Sx1', quote: 'the words', ok: true }] });
    expect(claimOf(src).said).toBeUndefined();
    expect(f.source.claim).toBeUndefined();
  });

  it('a quote has to be in the document word for word; internal documents, made-up facts and odd days are refused', () => {
    const w = world();
    w.put(`${QUOTE}\n\nRollback with **argocd**.`);
    const f = quoted(w);
    expect(f.source).toMatchObject({ by: 'dana', claim: { said: 'Anna', from: '2026-10-05', basis: [{ kind: 'doc', path: 'docs/deploy.md', commit: 'c0ffee1', sha: 'sha1', quote: QUOTE, ok: true }] } });
    const add = (o: object) => () => w.view.add('dana', { node: 'service:billing', text: `x ${JSON.stringify(o)}`.slice(0, 200), ...o });
    expect(add({ basis: [{ doc: w.doc(), quote: 'Deploys go out on Fridays.' }] })).toThrow(/word for word/);
    expect(add({ basis: [{ doc: w.doc(), quote: 'only' }] })).toThrow(/a few words/);
    expect(add({ basis: [{ fact: 'F999' }] })).toThrow(/not a confirmed fact/);
    expect(add({ basis: [{ link: 'https://u:p@example.org' }] })).toThrow(/plain http/);
    expect(add({ from: '2026-02-30' })).toThrow(/not a day/);
    expect(add({ to: '2026-10-01' })).toThrow(/over already/);
    expect(isDay('2026-13-01')).toBe(false);
    w.put('Only the board knows this sentence.', { service: 'billing!internal', path: 'secret.md' });
    const internal = w.know.chunks({ path: 'secret.md', internal: true })[0]!;
    expect(add({ basis: [{ doc: `D${internal.id}`, quote: 'Only the board knows this sentence.' }] })).toThrow(/internal/);
  });

  it('the words go: in doubt, still found and marked; they are back: the doubt goes; a move keeps it', () => {
    const w = world();
    w.put(`${QUOTE}\n\nMore.`);
    const f = quoted(w);
    const untouched = f.updated;
    expect(w.claims.check()).toEqual({ looked: 1, doubted: [], cleared: [] });
    w.clock.t += DAY;
    w.put('Deploys go out every day.');
    expect(w.claims.check().doubted).toEqual([f.id]);
    expect(w.claims.check().doubted).toEqual([]);
    const now = w.know.getFact(f.id)!;
    expect(now).toMatchObject({ status: 'confirmed', updated: untouched, source: { claim: { doubt: { why: 'docs/deploy.md does not say it any more' } } } });
    expect(w.claims.doubts().map((x) => x.id)).toEqual([f.id]);
    // no search result is lost, and a step is told
    expect(w.know.search({ text: 'Tuesdays', nodes: ['service:billing'], kinds: ['fact'], limit: 5 }).map((h) => h.id)).toEqual([f.id]);
    const tree = new KnowledgeTree(w.cat, 'acme', w.know);
    expect(assembleKnowledge({ tree, know: w.know, scopes: scopesOf(tree, 'KD-1', 'billing'), query: 'Tuesdays deploy', budget: 2000 }).text).toContain('{IN DOUBT: docs/deploy.md does not say it any more}');
    expect(w.view.search('Tuesdays', 5)[0]!.claim).toContain('said by Anna');
    // back, under another name, with other emphasis
    w.know.removeFile(DOC.service, DOC.repo, DOC.path);
    w.put(`Deploys go out on *Tuesdays* only.`);
    expect(w.claims.check().cleared).toEqual([f.id]);
    const sha = w.know.files(DOC.service, DOC.repo).get(DOC.path)!.sha;
    w.know.removeFile(DOC.service, DOC.repo, DOC.path);
    w.put(`Deploys go out on *Tuesdays* only.`, { path: 'docs/new.md' }, sha);
    expect(w.claims.check()).toMatchObject({ doubted: [], cleared: [] });
    expect(w.know.getFact(f.id)!.source.claim!.basis![0]).toMatchObject({ path: 'docs/new.md', ok: true });
    expect(w.know.history(f.id).map((x) => x.action)).toEqual(['added', 'in doubt: docs/deploy.md does not say it any more', 'no longer in doubt']);
    // labelled internal since: the words are not kept with the fact
    w.know.removeFile(DOC.service, DOC.repo, 'docs/new.md');
    w.put(QUOTE, { service: 'billing!internal', path: 'docs/new.md' });
    w.claims.check();
    const g = w.know.getFact(f.id)!.source.claim!;
    expect(g.doubt!.why).toMatch(/internal now/);
    expect(JSON.stringify(g)).not.toContain('Tuesdays');
  });

  it('a fact rests on another; one ground that holds is enough', () => {
    const w = world();
    w.put(QUOTE);
    const a = quoted(w);
    const b = w.view.add('dana', { node: 'service:billing', text: 'Release notes are due on Mondays.', basis: [{ fact: `F${a.id}` }] });
    const both = w.view.add('dana', { node: 'service:billing', text: 'Mondays are for testing.', basis: [{ fact: `F${a.id}` }, { doc: w.doc(), quote: QUOTE }] });
    w.view.act('dana', a.id, { action: 'retire' });
    expect(w.claims.check().doubted).toEqual([b.id]);
    expect(w.know.getFact(b.id)!.source.claim!.doubt!.why).toBe(`F${a.id} is retired`);
    expect(w.know.getFact(both.id)!.source.claim!.doubt).toBeUndefined();
    // on a person's word it holds, and is not doubted again
    w.view.act('erin', b.id, { action: 'still' });
    expect(w.claims.check()).toMatchObject({ doubted: [] });
    expect(w.know.getFact(b.id)!.source.claim).toEqual({ basis: [], sure: { at: w.clock.t, by: 'erin' } });
  });

  it('the past by the day: replaced, ended, never true, turned down', () => {
    const w = world();
    const on = (day: string) => w.view.asOf(day, 'billing region').facts.map((f) => f.id).sort();
    const old = w.view.add('dana', { node: 'service:billing', text: 'The billing region is eu-1.', from: '2026-01-10' });
    const no = w.know.addFact({ node: 'service:billing', text: 'The billing region is moon-1.', status: 'proposed', source: { kind: 'agent', by: 'a' } });
    w.know.decideFact(no.id, 'retired', 'dana');
    w.clock.t += 5 * DAY;
    const next = w.know.addFact({ node: 'service:billing', text: 'The billing region is eu-2.', status: 'proposed', replaces: old.id, source: { kind: 'person', by: 'dana', claim: { from: '2026-10-20' } } });
    const before = w.know.snapshots([`F${old.id}`, `F${next.id}`]);
    w.know.decideFact(next.id, 'confirmed', 'dana');
    expect([on('2026-01-09'), on('2026-01-10'), on('2026-10-19'), on('2026-10-20'), on(dayOf(w.clock.t))]).toEqual([[], [old.id], [old.id], [next.id], [next.id]]);
    // the undo of the correction brings the old one back whole
    w.know.restore(before, w.know.snapshots([`F${old.id}`, `F${next.id}`]), 'dana', 'undo');
    expect(w.know.getFact(old.id)).toMatchObject({ status: 'confirmed', source: { claim: { from: '2026-01-10' } } });
    expect(w.know.getFact(old.id)!.source.claim!.to).toBeUndefined();
    w.know.decideFact(next.id, 'confirmed', 'dana');
    expect(() => answerClaim(w.know, 'dana', next.id, 'ended', '2030-01-01', w.clock.t)).toThrow(/today or earlier/);
    answerClaim(w.know, 'dana', next.id, 'ended', '2026-11-02', w.clock.t);
    expect([on('2026-11-01'), on('2026-11-02')]).toEqual([[next.id], []]);
    const wrong = w.view.add('dana', { node: 'service:billing', text: 'The billing region is mars-1.', from: '2026-01-01' });
    expect(on('2026-01-10')).toEqual([old.id, wrong.id].sort());
    w.view.act('dana', wrong.id, { action: 'never' });
    expect(on('2026-01-10')).toEqual([old.id]);
    expect(() => w.view.asOf('yesterday', 'billing')).toThrow(/day/);
  });

  it('an agent proposes with a quote it read; a made-up one is refused', async () => {
    const w = world();
    w.put(QUOTE);
    const tree = new KnowledgeTree(w.cat, 'acme', w.know);
    const tool = knowledgeTools({ tree, know: w.know, scopes: scopesOf(tree, 'KD-1', 'billing'), task: 'KD-1', step: 's1', agent: 'fixer', redact: (s) => s, audit: () => undefined }).find((t) => t.name === 'propose_fact')!;
    const run = (i: Record<string, string>) => tool.run(i, new AbortController().signal);
    expect(await run({ text: 'Billing deploys on Tuesdays.', doc: w.doc(), quote: 'Deploys never go out.' })).toMatchObject({ isError: true, text: expect.stringMatching(/word for word/) });
    expect(await run({ text: 'Billing deploys on Tuesdays.', quote: QUOTE })).toMatchObject({ isError: true });
    await run({ text: 'Billing deploys on Tuesdays.', doc: w.doc(), quote: QUOTE, said: 'Anna' });
    const f = w.know.listFacts({ status: ['proposed'] })[0]!;
    expect(f.source).toMatchObject({ kind: 'agent', by: 'fixer', claim: { said: 'Anna', basis: [{ kind: 'doc', ok: true }] } });
    await run({ text: 'A plain proposal.' });
    expect(w.know.listFacts({ status: ['proposed'] })[0]!.source.claim).toBeUndefined();
  });

  it('the page: the filter In doubt and the grounds in words', () => {
    const w = world();
    w.put(QUOTE);
    const f = quoted(w);
    w.view.add('dana', { node: 'service:billing', text: 'Another fact.' });
    w.know.removeFile(DOC.service, DOC.repo, DOC.path);
    w.claims.check();
    const v = w.view.node('service', 'billing', { filter: 'doubt' });
    expect(v.facts.items.map((x) => x.id)).toEqual([f.id]);
    expect(v.facts.items[0]!.claim).toMatchObject({ said: 'Anna', doubt: { why: 'docs/deploy.md is not there any more' }, basis: [{ kind: 'doc', ok: false }] });
  });

  it('settle leaves a claim alone when code can check nothing in it', () => {
    const c = { basis: [{ kind: 'text' as const, text: 'a step' }] };
    expect(settle(c, 1)).toBe(c);
  });
});
