/**
 * Knowledge export and import (docs/knowledge-export.md): JSON and Markdown round trips, a hand edit as changes,
 * duplicates, secrets masked, one branch, unknown nodes, keep-status only for one's own export, undo as one batch.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { KnowledgeView, ageDecrypt, alike, fromMarkdown, isAge, toMarkdown, unzip, zip, type KnowledgeBundle, type XFact } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform }`,
  `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  environments: [prod]`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
  `${H('OrgUnit', 'web')}spec: { level: team, title: Web, parent: platform }`,
  `${H('Service', 'shop')}spec: { title: Shop, team: web }`,
].join('\n---\n');
const GHP = `ghp_${'A1b2C3d4'.repeat(5)}`;

function world(o: { tree?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kx-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (o.tree !== false) writeFileSync(join(dir, 'knowledge.yaml'), TREE);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const clock = { t: Date.parse('2026-12-25T10:00:00Z') };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const know = store.knowledge('acme');
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme', now: () => clock.t });
  return { store, know, view, kt: view.transfer(), clock, tick: (ms = 60_000) => { clock.t += ms; } };
}

function seed(w: ReturnType<typeof world>) {
  const anna = { kind: 'person' as const, by: 'anna' };
  const f = {
    rule: w.know.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket.', status: 'confirmed', source: { ...anna, topic: 'rule' as const }, always: true }),
    argo: w.know.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD.', status: 'confirmed', source: anna }),
    prod: w.know.addFact({ node: 'service:billing/env:prod', text: 'Billing prod has three replicas.', status: 'confirmed', source: anna }),
    learned: w.know.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.7, evidence: ['PAY-1 log line'], origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: w.clock.t } } }),
    ledger: w.know.addFact({ node: 'service:ledger', text: 'Ledger is append-only.', status: 'proposed', source: { kind: 'agent', by: 'triage', task: 'PAY-2' } }),
    shop: w.know.addFact({ node: 'service:shop', text: 'Shop caches the catalogue for ten minutes.', status: 'confirmed', source: anna }),
  };
  w.know.decideFact(f.ledger.id, 'confirmed', 'boris');
  w.know.upsertLearned({ kind: 'node', type: 'host', name: 'edge-1', title: 'edge-1', node: 'host:edge-1', parent: 'org:payments', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: w.clock.t }, by: 'learn' });
  w.know.upsertLearned({ kind: 'edge', type: 'edge', name: 'runs-on', title: 'billing runs-on edge-1', node: 'service:billing', target: 'host:edge-1', rel: 'runs-on', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: w.clock.t }, by: 'learn' });
  w.tick();
  return f;
}

/** What must survive a round trip: the content and its people, not the ids or the times of the new store. */
const shape = (b: KnowledgeBundle) => ({
  facts: b.facts.map((f) => ({ node: f.node, text: f.text, status: f.status, always: !!f.always, author: f.author, authorKind: f.authorKind, confirmedBy: f.confirmedBy, confirmedAt: f.confirmedAt, created: f.created,
    topic: f.source.topic, confidence: f.confidence, evidence: f.source.evidence, origin: f.source.origin?.ref, task: f.source.task })).sort((a, b) => a.text.localeCompare(b.text)),
  learned: b.learned.map((l) => ({ kind: l.kind, node: l.node, target: l.target, rel: l.rel, title: l.title, status: l.status, type: l.type })).sort((a, b) => `${a.kind}${a.node}`.localeCompare(`${b.kind}${b.node}`)),
});

describe('knowledge export', () => {
  it('JSON: versioned, with a digest; facts with their people and stamps; learned nodes and links; no task scratchpads', () => {
    const w = world();
    seed(w);
    w.know.addFact({ node: 'task:PAY-9', text: 'Scratch note.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const b = w.kt.bundle({ by: 'anna' });
    expect(b.schema).toBe('dop.knowledge/v1');
    expect(b.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(b.facts.map((f) => f.text)).not.toContain('Scratch note.');
    const ledger = b.facts.find((f) => f.text.startsWith('Ledger'))!;
    expect(ledger).toMatchObject({ status: 'confirmed', author: 'triage', authorKind: 'agent', confirmedBy: 'boris' });
    expect(ledger.confirmedAt).toBeGreaterThan(0);
    const rule = b.facts.find((f) => f.text.startsWith('Every'))!;
    expect(rule).toMatchObject({ always: true, author: 'anna', confirmedBy: 'anna', source: { topic: 'rule' } });
    expect(b.facts.find((f) => f.text.startsWith('Billing migrations'))).toMatchObject({ status: 'proposed', confidence: 0.7, source: { evidence: ['PAY-1 log line'], origin: { ref: 'PAY-1' } } });
    expect(b.learned.map((l) => `${l.kind}:${l.node}`).sort()).toEqual(['edge:service:billing', 'node:host:edge-1']);
    expect(b.nodes.find((n) => n.id === 'service:billing/env:prod')?.path).toEqual(['acme-co', 'platform', 'payments', 'billing', 'env:prod']);
    expect(b.facts[0]!.history).toBeUndefined();
    const withHistory = w.kt.bundle({ by: 'anna', history: true });
    expect(withHistory.facts.find((f) => f.text.startsWith('Ledger'))!.history!.map((h) => h.action)).toEqual(['proposed', 'confirmed']);
  });

  it('one branch: the node and everything under it, with its path', () => {
    const w = world();
    seed(w);
    const b = w.kt.bundle({ by: 'anna', node: 'acme-co/platform/payments' });
    expect(b.scope).toEqual({ node: 'org:payments', path: ['acme-co', 'platform', 'payments'] });
    expect(b.facts.map((f) => f.node).sort()).toEqual(['service:billing', 'service:billing', 'service:billing/env:prod', 'service:ledger']);
    expect(b.learned.map((l) => l.node)).toContain('service:billing');
    expect(w.kt.bundle({ by: 'anna', node: 'billing' }).facts.every((f) => f.node.startsWith('service:billing'))).toBe(true);
    expect(() => w.kt.bundle({ by: 'anna', node: 'nowhere' })).toThrow('no node');
  });

  it('secrets: masked in the file and reported (which item, which kind), never the value', async () => {
    const w = world();
    const f = w.know.addFact({ node: 'service:billing', text: `Deploy with token: ${GHP} from the vault.`, status: 'confirmed', source: { kind: 'person', by: 'anna', note: `see ${GHP}` } });
    const r = await w.kt.exportFile({ by: 'anna' });
    const text = r.file.toString();
    expect(text).not.toContain(GHP);
    expect(text).toContain('[REDACTED');
    expect(r.masked).toEqual(expect.arrayContaining([{ ref: `F${f.id}`, field: 'text', kinds: expect.arrayContaining(['github-token']) }, expect.objectContaining({ ref: `F${f.id}`, field: 'source.note' })]));
    const md = await w.kt.exportFile({ by: 'anna', format: 'md' });
    expect(unzip(md.file).map((x) => x.text).join('\n')).not.toContain(GHP);
    expect(JSON.stringify(w.store.auditRows(1, 100))).not.toContain(GHP);
    expect(w.store.auditOf(['knowledge.exported']).map((a) => a.data.masked)).toEqual([2, 2]);
  });

  it('encrypted: an age file for a passphrase, which opens to the JSON', async () => {
    const w = world();
    seed(w);
    const r = await w.kt.exportFile({ by: 'anna', passphrase: 'correct horse battery staple', logN: 10 });
    expect(isAge(r.file)).toBe(true);
    expect(r.filename).toBe('acme.knowledge.json.age');
    expect(JSON.parse(ageDecrypt(r.file, { passphrase: 'correct horse battery staple' }).toString()).schema).toBe('dop.knowledge/v1');
    await expect(w.kt.exportFile({ by: 'anna', passphrase: 'short' })).rejects.toThrow('12 characters');
    const back = await w.kt.read({ file: r.file.toString('base64'), passphrase: 'correct horse battery staple' });
    expect(back).toMatchObject({ format: 'json', encrypted: true, digest: 'ok' });
    await expect(w.kt.read({ file: r.file.toString('base64') })).rejects.toThrow('encrypted');
  });
});

describe('knowledge import', () => {
  it('JSON round trip: into an empty profile, as their own export with statuses kept, it exports the same', async () => {
    const a = world();
    seed(a);
    const file = await a.kt.exportFile({ by: 'anna' });
    const b = world();
    const read = await b.kt.read({ file: file.file.toString('base64') });
    const plan = b.kt.plan(read, 'anna', { keepStatus: true });
    expect(plan.keepStatus).toEqual({ asked: true, allowed: true });
    expect(plan.counts).toMatchObject({ new: 6, same: 0, duplicate: 0, invalid: 0 });
    expect(plan.nodes.filter((n) => n.action === 'create').map((n) => n.id)).toEqual(['host:edge-1']);
    // nothing is stored by the plan
    expect(b.know.listFacts()).toEqual([]);
    const r = b.kt.apply(read, 'anna', { keepStatus: true });
    expect(r.failed).toEqual([]);
    expect(r.batch.counts).toMatchObject({ facts: 6, confirmed: 5, learned: 1, nodes: 1 });
    expect(shape(b.kt.bundle({ by: 'anna' }))).toEqual(shape(a.kt.bundle({ by: 'anna' })));
    // the store says the truth: the import added them; the file's people are kept with the fact
    const f = b.know.listFacts({ status: ['confirmed'] }).find((x) => x.text.startsWith('Ledger'))!;
    expect(f).toMatchObject({ by: 'anna', source: { kind: 'import', imported: { by: 'triage', confirmedBy: 'boris', from: 'acme' } } });
    expect(b.store.auditOf(['knowledge.import.applied'])[0]!.data).toMatchObject({ keepStatus: true, facts: 6, confirmed: 5 });
    // a second time: everything is the same
    const again = b.kt.plan(await b.kt.read({ file: file.file.toString('base64') }), 'anna', { keepStatus: true });
    expect(again.counts).toMatchObject({ new: 0, same: 6, learned: 0, create: 0 });
  });

  it('Markdown round trip: the zip of one file a node imports to the same', async () => {
    const a = world();
    seed(a);
    const file = await a.kt.exportFile({ by: 'anna', format: 'md' });
    const files = unzip(file.file);
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['README.md', 'acme-co.md', 'acme-co/platform/payments/billing.md', 'acme-co/platform/payments/billing/env-prod.md']));
    const billing = files.find((f) => f.path === 'acme-co/platform/payments/billing.md')!.text;
    expect(billing).toContain('node: "service:billing"');
    expect(billing).toMatch(/### F\d+ · confirmed · anna, confirmed by anna/);
    expect(billing).toContain('- L2 · runs-on → host:edge-1');
    const b = world();
    const read = await b.kt.read({ file: file.file.toString('base64') });
    expect(read).toMatchObject({ format: 'md', digest: 'ok' });
    b.kt.apply(read, 'anna', { keepStatus: true });
    expect(shape(b.kt.bundle({ by: 'anna' }))).toEqual(shape(a.kt.bundle({ by: 'anna' })));
  });

  it('Markdown edited by hand: an edited text is a change (replaces when confirmed), a new heading a new fact', async () => {
    const w = world();
    const f = seed(w);
    const files = unzip((await w.kt.exportFile({ by: 'anna', format: 'md' })).file);
    const i = files.findIndex((x) => x.path === 'acme-co/platform/payments/billing.md');
    files[i] = { ...files[i]!, text: files[i]!.text.replace('Billing deploys through Argo CD.', 'Billing deploys through Argo CD, never by hand.').replace('## Links', '### New\nBilling has a canary in staging.\n\n## Links') };
    w.tick();
    const read = await w.kt.read({ file: zip(files).toString('base64') });
    expect(read.digest).toBe('edited');
    const plan = w.kt.plan(read, 'boris');
    expect(plan.counts).toMatchObject({ changed: 1, new: 1, same: 5 });
    const changed = plan.facts.find((x) => x.plan === 'changed')!;
    expect(changed).toMatchObject({ ref: `F${f.argo.id}`, existing: { id: f.argo.id }, becomes: 'proposed' });
    expect(plan.facts.find((x) => x.plan === 'new')).toMatchObject({ ref: 'new-1', text: 'Billing has a canary in staging.', to: 'service:billing' });
    expect(plan.keepStatus).toMatchObject({ allowed: false });
    const r = w.kt.apply(read, 'boris');
    expect(r.batch.counts).toMatchObject({ facts: 2, confirmed: 0 });
    const nf = w.know.listFacts({ status: ['proposed'] }).find((x) => x.text.endsWith('never by hand.'))!;
    expect(nf.replaces).toBe(f.argo.id);
    w.know.decideFact(nf.id, 'confirmed', 'anna');
    expect(w.know.getFact(f.argo.id)!.status).toBe('retired');
    // undo: the import's facts retired, the one it replaced back
    w.kt.undo(r.batch.id, 'boris');
    expect(w.know.getFact(nf.id)!.status).toBe('retired');
    expect(w.know.getFact(f.argo.id)!.status).toBe('confirmed');
  });

  it('a conflict: the fact changed here too since the export; bringing it in anyway makes it a change', async () => {
    const w = world();
    const f = seed(w);
    const b = w.kt.bundle({ by: 'anna' });
    w.tick();
    w.know.updateFact(f.shop.id, { text: 'Shop caches the catalogue for five minutes.' }, 'anna');
    const edited = { ...b, facts: b.facts.map((x) => (x.id === f.shop.id ? { ...x, text: 'Shop caches the catalogue for an hour.' } : x)) };
    const read = await w.kt.read({ text: JSON.stringify(edited) });
    const p = w.kt.plan(read, 'anna');
    expect(p.facts.find((x) => x.ref === `F${f.shop.id}`)).toMatchObject({ plan: 'conflict', existing: { text: 'Shop caches the catalogue for five minutes.' } });
    expect(w.kt.plan(read, 'anna', { include: [`F${f.shop.id}`] }).facts.find((x) => x.ref === `F${f.shop.id}`)!.plan).toBe('changed');
  });

  it('duplicates: a text much like one on the same node, and twice in the file; included on request', async () => {
    const w = world();
    seed(w);
    const fact = (id: number, text: string, node = 'service:billing'): XFact => ({ id, node, text, status: 'confirmed', author: 'zoe', authorKind: 'person', created: 1, updated: 1, source: { kind: 'person', by: 'zoe' } });
    const file: KnowledgeBundle = { schema: 'dop.knowledge/v1', profile: 'globex', exportedAt: '2026-12-01T00:00:00Z', exportedBy: 'zoe', scope: null, history: false, nodes: [], learned: [], masked: [], digest: '',
      facts: [fact(1, 'Billing deploys only through Argo CD.'), fact(2, 'Billing deploys through Argo CD.'), fact(3, 'Billing logs go to Loki.'), fact(4, 'Billing logs go to Loki.'), fact(5, 'Shop caches the catalogue for ten minutes.', 'service:ledger')] };
    expect(alike('Billing deploys only through Argo CD.', 'Billing deploys through Argo CD.')).toBeGreaterThanOrEqual(0.6);
    const read = await w.kt.read({ text: JSON.stringify(file) });
    const p = w.kt.plan(read, 'anna');
    const by = Object.fromEntries(p.facts.map((x) => [x.ref, x]));
    expect(by.F1).toMatchObject({ plan: 'duplicate', existing: { text: 'Billing deploys through Argo CD.' } });
    expect(by.F1!.score).toBeGreaterThanOrEqual(0.6);
    expect(by.F2!.plan).toBe('same');
    expect(by.F3!.plan).toBe('new');
    expect(by.F4).toMatchObject({ plan: 'duplicate', why: 'the same text as F3 of this file' });
    expect(by.F5!.plan).toBe('new'); // the same words on another node are not a duplicate
    expect(p.keepStatus.allowed).toBe(false);
    expect(p.digest).toBe('edited');
    expect(w.kt.plan(read, 'anna', { include: ['F1'] }).facts.find((x) => x.ref === 'F1')!.plan).toBe('new');
    expect(() => w.kt.apply(read, 'anna', { keepStatus: true })).toThrow('not ' + 'acme');
  });

  it('secrets in a file are masked on the way in and reported', async () => {
    const w = world();
    const file = { schema: 'dop.knowledge/v1', profile: 'acme', exportedAt: '', exportedBy: 'anna', scope: null, history: false, nodes: [], learned: [], masked: [], digest: '',
      facts: [{ id: 1, node: 'service:billing', text: `The deploy token is ${GHP}.`, status: 'confirmed', author: 'anna', authorKind: 'person', created: 1, updated: 1, source: { kind: 'person', by: 'anna' } }] };
    const read = await w.kt.read({ text: JSON.stringify(file) });
    const p = w.kt.plan(read, 'anna');
    expect(p.facts[0]).toMatchObject({ plan: 'new', masked: ['github-token'] });
    expect(p.counts.masked).toBe(1);
    expect(JSON.stringify(p)).not.toContain(GHP);
    w.kt.apply(read, 'anna');
    expect(w.know.listFacts()[0]!.text).toBe('The deploy token is [REDACTED:github-token].');
  });

  it('unknown nodes: created as accepted learned nodes (under their mapped parent), or left out, or put on another node', async () => {
    const a = world();
    seed(a);
    const file = (await a.kt.exportFile({ by: 'anna', node: 'org:payments' })).file.toString('base64');
    const b = world({ tree: false });
    const read = await b.kt.read({ file });
    const p = b.kt.plan(read, 'anna');
    const act = Object.fromEntries(p.nodes.map((n) => [n.id, n.action]));
    expect(act).toMatchObject({ 'org:payments': 'create', 'service:billing': 'create', 'service:ledger': 'create', 'host:edge-1': 'create' });
    // an environment is part of its Service: its facts go on the service
    expect(p.nodes.find((n) => n.id === 'service:billing/env:prod')).toMatchObject({ action: 'use', to: 'service:billing' });
    const r = b.kt.apply(read, 'anna', { map: { 'service:ledger': 'skip' } });
    expect(r.batch.counts.nodes).toBe(3);
    const tree = b.view.tree();
    expect(tree.nodes.get('service:billing')).toMatchObject({ kind: 'service', parent: 'org:payments', title: 'Billing API' });
    expect(tree.has('service:ledger')).toBe(false);
    expect(b.know.listFacts().map((f) => f.node).sort()).toEqual(['service:billing', 'service:billing', 'service:billing']);
    expect(b.know.listFacts().every((f) => f.status === 'proposed')).toBe(true);
    // a branch into a chosen node of another tree
    const c = world();
    const pc = c.kt.plan(await c.kt.read({ file }), 'anna', { map: { 'org:payments': 'org:web' } });
    expect(pc.nodes.find((n) => n.id === 'org:payments')).toMatchObject({ status: 'mapped', to: 'org:web' });
    expect(() => c.kt.plan(read, 'anna', { map: { 'org:payments': 'org:nowhere' } })).toThrow('not a node');
  });

  it('undo: the whole batch in one go; a fact edited since is left; twice is refused', async () => {
    const a = world();
    seed(a);
    const file = (await a.kt.exportFile({ by: 'anna' })).file.toString('base64');
    const b = world();
    const r = b.kt.apply(await b.kt.read({ file }), 'anna', { keepStatus: true });
    const ids = r.batch.facts.map((f) => f.id);
    b.tick();
    b.know.updateFact(ids[0]!, { text: 'Every prod change needs a ticket and a reviewer.' }, 'anna');
    const u = b.kt.undo(r.batch.id, 'anna');
    expect(u.undone!.left).toEqual([`F${ids[0]}`]);
    expect(ids.slice(1).map((id) => b.know.getFact(id)!.status)).toEqual(ids.slice(1).map(() => 'retired'));
    expect(b.know.getFact(ids[0]!)!.status).toBe('confirmed');
    expect(b.know.listLearned({ status: ['accepted', 'review'] })).toEqual([]);
    expect(b.know.history(ids[1]!).at(-1)!.action).toBe(`import ${r.batch.id} undone`);
    expect(() => b.kt.undo(r.batch.id, 'anna')).toThrow('undone already');
    expect(() => b.kt.undo('I99', 'anna')).toThrow('no knowledge import');
    expect(b.kt.list().map((x) => [x.id, !!x.undone])).toEqual([[r.batch.id, true]]);
    // after the undo the same file is new again
    expect(b.kt.plan(await b.kt.read({ file }), 'anna').counts.new).toBe(5);
  });

  it('keep-status: only for the person\'s own export of this profile', async () => {
    const a = world();
    seed(a);
    const file = (await a.kt.exportFile({ by: 'anna' })).file.toString('base64');
    const b = world();
    const read = await b.kt.read({ file });
    expect(b.kt.plan(read, 'boris', { keepStatus: true }).keepStatus).toMatchObject({ allowed: false, why: expect.stringContaining('exported by anna') });
    expect(() => b.kt.apply(read, 'boris', { keepStatus: true })).toThrow('only your own export');
    expect(b.kt.apply(read, 'boris').batch.counts.confirmed).toBe(0);
  });

  it('refuses what is not a knowledge export, a damaged zip, and an empty import', async () => {
    const w = world();
    await expect(w.kt.read({ text: '{"kind":"ProfileExport"}' })).rejects.toThrow('not a knowledge export');
    await expect(w.kt.read({ text: 'hello' })).rejects.toThrow('not a knowledge export');
    const z = zip([{ path: 'README.md', text: 'x' }]);
    z[z.length - 30]! ^= 0xff;
    await expect(w.kt.read({ file: Buffer.concat([z.subarray(0, 40), Buffer.alloc(10)]).toString('base64') })).rejects.toThrow();
    const empty = await w.kt.read({ text: JSON.stringify({ schema: 'dop.knowledge/v1', profile: 'acme', exportedAt: '', exportedBy: '', scope: null, history: false, nodes: [], facts: [], learned: [], masked: [], digest: '' }) });
    expect(() => w.kt.apply(empty, 'anna')).toThrow('nothing to import');
  });
});

describe('zip and Markdown', () => {
  it('zip round trip of text files; fromMarkdown(toMarkdown(b)) keeps the facts and the links', () => {
    const files = [{ path: 'a.md', text: 'héllo\n' }, { path: 'x/y/b.md', text: 'b'.repeat(70_000) }];
    expect(unzip(zip(files))).toEqual(files);
    const w = world();
    seed(w);
    const b = w.kt.bundle({ by: 'anna' });
    const back = fromMarkdown(toMarkdown(b));
    expect(back.facts.map((f) => [f.id, f.node, f.text, f.status, f.author]).sort()).toEqual(b.facts.map((f) => [f.id, f.node, f.text, f.status, f.author]).sort());
    expect(back.learned.map((l) => l.id).sort()).toEqual(b.learned.map((l) => l.id).sort());
    expect(back.digest).toBe(b.digest);
  });
});
