/**
 * A person's own documents into the knowledge (knowledge-doc-import.ts): a plain Markdown file or a zip of them is no
 * dop export, so it plans as documents (folders as nodes, or one node), says what reading it costs, reads it only when
 * asked (inside the cap), masks secrets, finds duplicates, and imports as one batch that Undo takes back; without a
 * model it is stored as documents only; garbage and empty uploads say why.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ClaudeNotConnectedError, DOCS_SERVICE, DOC_CALLS_MAX, KnowledgeView, LEARN_DEFAULTS, PARTS_LIST_CHARS, PARTS_LIST_MAX, ScriptedModel, decodeText, docFiles, matchPart, partKey, partsList, zip, type DocsPlan } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments }`,
].join('\n---\n');
const GHP = `ghp\x5f${'A1b2C3d4'.repeat(5)}`;
const KB = `---\ntitle: DevOps KB & handoff\ntags: [ops]\n---\n# DevOps KB & handoff\n\nIntro line.\n\n## Deploys\n\nBilling deploys go through Argo CD from the main branch.\n\n## Access\n\nThe bastion token is ${GHP} for now.\n`;

type Said = { text: string; quote: string; about?: { kind: string; name: string; in?: string } };
function world(o: { model?: boolean; blocked?: string; usdPerItem?: number; tree?: string; facts?: (prompt: string, req: { system?: string; schema?: unknown }) => Said[]; claude?: () => { state: string; why?: string; link: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kd-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), o.tree ?? TREE);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  const facts = o.facts ?? ((p: string) => [
    ...(p.includes('Argo CD') ? [{ text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.' }] : []),
    ...(p.includes('bastion') ? [{ text: 'The bastion token is kept in the access section.', quote: 'The bastion token is' }] : []),
    { text: 'Made up: this is nowhere in the text.', quote: 'nowhere at all' },
  ]);
  const model = new ScriptedModel({ structured: { report: (r) => ({ facts: facts(r.prompt, r as never) }) }, costUsd: 0.003 });
  const settings = { ...LEARN_DEFAULTS, ...(o.usdPerItem ? { usdPerItem: o.usdPerItem } : {}) };
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme', ...(o.model === false ? {} : { model }),
    learn: () => ({ blocked: () => o.blocked, settings: () => settings, spentToday: () => 0 }), ...(o.claude ? { claude: o.claude } : {}) });
  return { store, know, kt: view.transfer(), view, model };
}
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

describe('documents: what an upload is', () => {
  it('a hand-written Markdown with front-matter is no dop export: the plan says so, with its file, sections and cost', async () => {
    const w = world();
    const r = await w.kt.readAny({ file: b64(KB), name: 'DevOps KB & handoff.md' });
    expect(r.kind).toBe('documents');
    // the old read refuses it with a clear message instead of an empty plan
    await expect(w.kt.read({ file: b64(KB), name: 'DevOps KB & handoff.md' })).rejects.toThrow('your own Markdown');
    const p = await w.kt.planDocs(r as never);
    expect(p).toMatchObject({ kind: 'documents', name: 'acme', file: 'DevOps KB & handoff.md', format: 'md', root: 'org:acme-co', layout: 'folders', facts: [] });
    expect(p.files).toEqual([expect.objectContaining({ path: 'DevOps KB & handoff.md', title: 'DevOps KB & handoff', node: 'org:acme-co', action: 'use', encoding: 'utf-8' })]);
    expect(p.files[0]!.sections).toBeGreaterThanOrEqual(1);
    expect(p.ai).toMatchObject({ on: true, parts: 1, calls: 1, usdPerCall: LEARN_DEFAULTS.usdPerItem, estimateUsd: LEARN_DEFAULTS.usdPerItem, extracted: false });
    expect(w.model.log).toHaveLength(0); // no call without asking
    expect(p.empty).toBeUndefined();
  });

  it('a dop export still reads as one; a zip of plain files reads as documents', async () => {
    const w = world();
    w.know.addFact({ node: 'service:billing', text: 'Billing is on call in PagerDuty.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const ex = await w.kt.exportFile({ by: 'anna', format: 'md' });
    expect((await w.kt.readAny({ file: ex.file.toString('base64'), name: ex.filename })).kind).toBe('export');
    const z = zip([{ path: 'notes/a.md', text: '# A\n\nalpha' }]);
    expect((await w.kt.readAny({ file: z.toString('base64'), name: 'notes.zip' })).kind).toBe('documents');
  });

  it('empty, binary and garbage uploads say why', async () => {
    const w = world();
    await expect(w.kt.readAny({ file: '', name: 'x.md' })).rejects.toThrow();
    await expect(w.kt.readAny({ file: b64('   \n'), name: 'empty.md' })).rejects.toThrow('nothing to import in empty.md: empty.md (empty)');
    await expect(w.kt.readAny({ file: b64(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1])), name: 'pic.png' })).rejects.toThrow('not a text file');
    await expect(w.kt.readAny({ file: zip([{ path: 'a.pdf', text: '%PDF' }]).toString('base64'), name: 'x.zip' })).rejects.toThrow('no Markdown or text file');
    await expect(w.kt.readAny({ text: 'hello' })).rejects.toThrow('not a knowledge export');
    await expect(w.kt.readAny({ text: '{"kind":"ProfileExport"}' })).rejects.toThrow('not a knowledge export');
  });

  it('decodes UTF-8 with a mark, UTF-16, Windows-1251 and CRLF', () => {
    expect(decodeText(Buffer.from('\uFEFF# T\r\nline\r\n'))).toEqual({ text: '# T\nline\n', encoding: 'utf-8' });
    const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# Заметки\r\n', 'utf16le')]);
    expect(decodeText(u16)).toEqual({ text: '# Заметки\n', encoding: 'utf-16le' });
    // "Привет" in Windows-1251
    expect(decodeText(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0d, 0x0a]))).toEqual({ text: 'Привет\n', encoding: 'windows-1251' });
    expect(decodeText(Buffer.from([0x89, 0x50, 0, 0]))).toBeUndefined();
  });

  it('a zip: one top folder left out, system files and other kinds skipped, sizes capped', () => {
    const d = docFiles([
      { path: 'kb/README.md', data: Buffer.from('# Read me') }, { path: 'kb/ops/deploy.markdown', data: Buffer.from('# Deploy\n\nx') }, { path: 'kb/ops/notes.txt', data: Buffer.from('plain') },
      { path: '__MACOSX/kb/._README.md', data: Buffer.from([0, 5, 22]) }, { path: 'kb/.DS_Store', data: Buffer.from([0]) }, { path: 'kb/logo.png', data: Buffer.from([0x89]) },
      { path: 'kb/big.md', data: Buffer.alloc(3 * 1024 * 1024, 'a') },
    ]);
    expect(d.files.map((f) => f.path)).toEqual(['README.md', 'ops/deploy.markdown', 'ops/notes.txt']);
    expect(d.skipped).toEqual([{ path: 'logo.png', why: expect.stringContaining('not a Markdown') }, { path: 'big.md', why: 'larger than 2 MB' }]);
  });
});

describe('documents: the plan and the import', () => {
  const ZIP = () => zip([
    { path: 'Ops KB/Payments/billing.md', text: '# Billing\n\n## Deploys\n\nBilling deploys go through Argo CD from the main branch.\n' },
    { path: 'Ops KB/Payments/Runbooks/restart.md', text: '# Restart\n\nRestart the pods one at a time.\n' },
    { path: 'Ops KB/Guides/onboarding.md', text: '# Onboarding\n\nNew people get access through the access request form.\n' },
    { path: 'Ops KB/top.txt', text: 'A plain text note on the top.\r\nSecond line.\r\n' },
  ]);

  it('folders become nodes: an existing one by its name, else a new one under the root; or all on one node', async () => {
    const w = world();
    const r = await w.kt.readAny({ file: ZIP().toString('base64'), name: 'kb.zip' });
    const p = await w.kt.planDocs(r as never);
    const by = Object.fromEntries(p.nodes.map((n) => [n.folder, n]));
    expect(by.Payments).toMatchObject({ action: 'use', to: 'org:payments', status: 'known' });
    expect(by['Payments/Runbooks']).toMatchObject({ action: 'create', to: 'org:runbooks', parent: 'org:payments' });
    expect(by.Guides).toMatchObject({ action: 'create', to: 'org:guides', parent: 'org:acme-co' });
    expect(Object.fromEntries(p.files.map((f) => [f.path, f.node]))).toEqual({ 'Payments/billing.md': 'org:payments', 'Payments/Runbooks/restart.md': 'org:runbooks', 'Guides/onboarding.md': 'org:guides', 'top.txt': 'org:acme-co' });
    expect(p.counts).toMatchObject({ files: 4, create: 2 });
    const one = await w.kt.planDocs(r as never, { layout: 'one', root: 'service:billing' });
    expect(new Set(one.files.map((f) => f.node))).toEqual(new Set(['service:billing']));
    expect(one.nodes).toEqual([]);
    const mapped = await w.kt.planDocs(r as never, { map: { Guides: 'skip', 'Payments/Runbooks': 'service:billing' } });
    expect(mapped.files.find((f) => f.path === 'Guides/onboarding.md')).toMatchObject({ action: 'skip', why: 'left out' });
    expect(mapped.files.find((f) => f.path === 'Payments/Runbooks/restart.md')!.node).toBe('service:billing');
    await expect(w.kt.planDocs(r as never, { root: 'org:nope' })).rejects.toThrow('not a node');
  });

  it('extracts on asking: checked facts with file#heading, secrets masked, duplicates found; one batch; Undo takes it all back', async () => {
    const w = world();
    const had = w.know.addFact({ node: 'org:acme-co', text: 'Billing deploys go through Argo CD from the main branch.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const r = await w.kt.readAny({ file: b64(KB), name: 'DevOps KB & handoff.md' });
    const p: DocsPlan = await w.kt.planDocs(r as never, { extract: true });
    expect(w.model.log).toHaveLength(1);
    expect(w.model.log[0]!.prompt).not.toContain(GHP); // the model never sees the secret
    expect(p.ai).toMatchObject({ extracted: true, costUsd: 0.003 });
    expect(p.ai.dropped).toEqual([expect.stringContaining('the quote is not in')]);
    const dep = p.facts.find((f) => f.text.startsWith('Billing deploys'))!;
    expect(dep).toMatchObject({ plan: 'same', existing: { id: had.id }, file: 'DevOps KB & handoff.md', heading: expect.stringContaining('Deploys') });
    const tok = p.facts.find((f) => f.text.startsWith('The bastion'))!;
    expect(tok).toMatchObject({ plan: 'new', node: 'org:acme-co', heading: expect.stringContaining('Access') });
    // shown again: no second call
    await w.kt.planDocs(r as never, { extract: true });
    expect(w.model.log).toHaveLength(1);
    const a = await w.kt.applyDocs(r as never, 'anna', { extract: true, mode: 'facts' });
    expect(w.model.log).toHaveLength(1);
    expect(a.batch).toMatchObject({ format: 'docs', from: 'file DevOps KB & handoff.md', counts: { facts: 1, docs: 1, nodes: 0 } });
    const f = w.know.getFact(a.batch.facts[0]!.id)!;
    expect(f).toMatchObject({ status: 'proposed', source: { kind: 'import', evidence: [expect.stringMatching(/^DevOps KB & handoff\.md#.*Access/), 'The bastion token is'], imported: { batch: a.batch.id } } });
    // the original file is a document on its node, the secret masked, searchable
    const chunks = w.know.chunks({ service: DOCS_SERVICE });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.node === 'org:acme-co' && c.repo === `import:${a.batch.id}` && c.path === 'DevOps KB & handoff.md')).toBe(true);
    expect(chunks.map((c) => c.text).join('\n')).not.toContain(GHP);
    expect(w.know.search({ text: 'Argo CD main branch', nodes: ['org:acme-co'], kinds: ['chunk'], limit: 5 }).length).toBeGreaterThan(0);
    // it is listed with the node's docs
    const n = w.view.node('company', 'org:acme-co', {}) as { docs: { service: string; path: string }[] };
    expect(n.docs).toEqual(expect.arrayContaining([expect.objectContaining({ service: DOCS_SERVICE, path: 'DevOps KB & handoff.md' })]));
    // a duplicate the person brings in anyway
    const again = await w.kt.planDocs(r as never, { extract: true });
    expect(again.facts.find((x) => x.text.startsWith('The bastion'))!.plan).toBe('same');
    // undo: facts retired, documents gone
    w.kt.undo(a.batch.id, 'anna');
    expect(w.know.getFact(f.id)!.status).toBe('retired');
    expect(w.know.chunks({ service: DOCS_SERVICE })).toEqual([]);
    expect(w.store.auditOf(['knowledge.import.undone'], { sinceMs: 0 }).at(-1)!.data).toMatchObject({ docs: 1 });
  });

  it('folders: new nodes made as accepted learned nodes, files on them; Undo rejects the nodes too', async () => {
    const w = world({ facts: () => [] });
    const r = await w.kt.readAny({ file: ZIP().toString('base64'), name: 'kb.zip' });
    const a = await w.kt.applyDocs(r as never, 'anna', {});
    expect(a.batch.counts).toMatchObject({ docs: 4, nodes: 2, facts: 0 });
    expect(w.model.log).toHaveLength(0); // documents only: no call
    const tree = w.view.tree();
    expect(tree.nodes.get('org:runbooks')).toMatchObject({ parent: 'org:payments', title: 'Runbooks' });
    expect(w.know.chunks({ service: DOCS_SERVICE }).find((c) => c.path === 'top.txt')!.text).toBe('A plain text note on the top.\nSecond line.');
    w.kt.undo(a.batch.id, 'anna');
    expect(w.view.tree().has('org:runbooks')).toBe(false);
    expect(w.know.chunks({ service: DOCS_SERVICE })).toEqual([]);
  });

  it('without a model, or with the budget spent, it offers documents only; extraction is refused, the store still works', async () => {
    for (const w of [world({ model: false }), world({ blocked: 'the learning budget of today is spent ($0.5 of $0.5)' })]) {
      const r = await w.kt.readAny({ file: b64(KB), name: 'kb.md' });
      const p = await w.kt.planDocs(r as never);
      expect(p.ai).toMatchObject({ on: false, calls: 0, estimateUsd: 0, unread: 1, why: expect.any(String) });
      await expect(w.kt.planDocs(r as never, { extract: true })).rejects.toThrow(p.ai.why!);
      await expect(w.kt.applyDocs(r as never, 'anna', { mode: 'facts' })).rejects.toThrow(p.ai.why!);
      const a = await w.kt.applyDocs(r as never, 'anna', { mode: 'documents' });
      expect(a.batch.counts).toMatchObject({ docs: 1, facts: 0 });
    }
  });

  it('the cap of one import: at most DOC_CALLS_MAX parts and $0.50; the rest stays documents only', async () => {
    const w = world({ usdPerItem: 0.1, facts: () => [] });
    const files = Array.from({ length: 30 }, (_, i) => ({ path: `n${i}.md`, text: `# Note ${i}\n\nbody ${i}` }));
    const r = await w.kt.readAny({ file: zip(files).toString('base64'), name: 'many.zip' });
    const p = await w.kt.planDocs(r as never);
    expect(p.ai).toMatchObject({ parts: 30, calls: 5, estimateUsd: 0.5, capUsd: 0.5, unread: 25 });
    const x = await w.kt.planDocs(r as never, { extract: true });
    expect(w.model.log).toHaveLength(5);
    expect(x.ai).toMatchObject({ extracted: true, unread: 25 });
    const cheap = world({ usdPerItem: 0.001, facts: () => [] });
    const r2 = await cheap.kt.readAny({ file: zip(files).toString('base64'), name: 'many.zip' });
    expect((await cheap.kt.planDocs(r2 as never)).ai).toMatchObject({ calls: DOC_CALLS_MAX, unread: 30 - DOC_CALLS_MAX });
  });
});

describe('documents: the services and teams the text names', () => {
  // billing is a service here; payments (a service) and SRE (a team) are not
  const TREE2 = [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'engineering')}spec: { level: department, title: Engineering, parent: acme-co }`,
    `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: engineering }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: platform, aliases: [invoicing] }`,
  ].join('\n---\n');
  const DOC = [
    '# Ops handoff', '', 'Notes from the last on-call week.', '',
    '## Billing', '', 'Billing deploys go through Argo CD from the main branch.', 'Billing has a release freeze on Fridays after 15:00.', '',
    '## Payments', '', 'The payments service is owned by the SRE team.', 'Payments retries card charges three times before it gives up.', '',
    '## SRE', '', 'The SRE team is on call in PagerDuty around the clock.', 'SRE reviews every production change before it ships.', '',
    '## General', '', 'Every change needs a ticket in the tracker.', '',
  ].join('\n');
  const SAID: Said[] = [
    { text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.', about: { kind: 'service', name: 'billing' } },
    { text: 'Billing has a release freeze on Fridays after 15:00.', quote: 'Billing has a release freeze on Fridays after 15:00.', about: { kind: 'service', name: 'Billing API' } },
    { text: 'The payments service is owned by the SRE team.', quote: 'The payments service is owned by the SRE team.', about: { kind: 'service', name: 'Payments', in: 'SRE' } },
    { text: 'Payments retries card charges three times before it gives up.', quote: 'Payments retries card charges three times before it gives up.', about: { kind: 'service', name: 'payments' } },
    { text: 'The SRE team is on call in PagerDuty around the clock.', quote: 'The SRE team is on call in PagerDuty around the clock.', about: { kind: 'team', name: 'SRE', in: 'Engineering' } },
    { text: 'SRE reviews every production change before it ships.', quote: 'SRE reviews every production change before it ships.', about: { kind: 'team', name: 'sre' } },
    { text: 'Every change needs a ticket in the tracker.', quote: 'Every change needs a ticket in the tracker.' },
  ];
  const w2 = (said: Said[] = SAID, o: { usdPerItem?: number } = {}) => world({ tree: TREE2, facts: () => said, ...o });
  const read = (w: ReturnType<typeof world>, text = DOC, name = 'ops.md') => w.kt.readAny({ file: b64(text), name });

  it('the plan: payments and SRE are new parts, billing gets its facts, the rest stays on the file\'s node', async () => {
    const w = w2();
    const r = await read(w);
    const p = await w.kt.planDocs(r as never, { extract: true });
    // the model was shown the tree (names, kinds, aliases) and asked what each fact is about
    expect(w.model.log[0]!.prompt).toMatch(/KNOWN PARTS[^\n]*\n- service billing: Billing API \(also: invoicing\)/);
    expect(p.find).toBe(true);
    expect(p.parts.map((x) => [x.key, x.action, x.node, x.parent, x.facts])).toEqual([
      ['service:payments', 'create', 'service:payments', 'org:sre', 2],
      ['team:sre', 'create', 'org:sre', 'org:engineering', 2],
    ]);
    expect(p.parts[0]!.sample).toEqual(['The payments service is owned by the SRE team.', 'Payments retries card charges three times before it gives up.']);
    expect(p.parts[0]!.evidence).toEqual(['ops.md#Ops handoff > Payments']);
    expect(p.onNodes).toEqual([{ node: 'service:billing', title: 'Billing API', facts: 2 }, { node: 'org:acme-co', title: 'Acme', facts: 1 }]);
    expect(p.counts).toMatchObject({ new: 7, parts: 2 });
    const on = Object.fromEntries(p.facts.map((f) => [f.text.slice(0, 12), f.node]));
    expect(on).toMatchObject({ 'Billing depl': 'service:billing', 'Billing has ': 'service:billing', 'The payments': 'service:payments', 'The SRE team': 'org:sre', 'Every change': 'org:acme-co' });
  });

  it('confirming creates the parts as learned nodes to review with their facts proposed; Undo takes them back', async () => {
    const w = w2();
    const r = await read(w);
    const a = await w.kt.applyDocs(r as never, 'anna', { extract: true, mode: 'facts' });
    expect(a.batch.counts).toMatchObject({ facts: 7, nodes: 2, found: 2 });
    const review = w.know.listLearned({ kind: 'node', status: ['review'] });
    expect(review.map((l) => [l.node, l.type, l.title, l.parent, l.status])).toEqual(expect.arrayContaining([
      ['service:payments', 'service', 'Payments', 'org:sre', 'review'], ['org:sre', 'team', 'SRE', 'org:engineering', 'review'],
    ]));
    expect(review.find((l) => l.node === 'service:payments')!.evidence).toEqual(['ops.md#Ops handoff > Payments']);
    // nodes in review are not on the tree yet; their facts wait as proposed
    expect(w.view.tree().has('service:payments')).toBe(false);
    const on = (node: string) => w.know.listFacts({ nodes: [node], status: ['proposed', 'confirmed'] });
    expect(on('service:payments').map((f) => f.status)).toEqual(['proposed', 'proposed']);
    expect(on('org:sre')).toHaveLength(2);
    expect(on('service:billing')).toHaveLength(2);
    expect(on('org:acme-co')).toHaveLength(1);
    // a second import that names payments reuses the node in review
    const p2 = await w.kt.planDocs((await read(w, '# More\n\nPayments retries card charges three times before it gives up.\n', 'more.md')) as never, { extract: true });
    expect(p2.parts.filter((x) => x.key === 'service:payments')).toEqual([]);
    expect(p2.facts.find((f) => f.text.startsWith('Payments'))!.node).toBe('service:payments');
    // undo: the facts retired and the new parts rejected
    w.kt.undo(a.batch.id, 'anna');
    expect(on('service:payments')).toEqual([]);
    expect(w.know.listLearned({ kind: 'node', status: ['review'] })).toEqual([]);
  });

  it('Undo keeps a part that has facts of its own since', async () => {
    const w = w2();
    const a = await w.kt.applyDocs((await read(w)) as never, 'anna', { extract: true, mode: 'facts' });
    w.know.addFact({ node: 'org:sre', text: 'SRE meets on Mondays.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const u = w.kt.undo(a.batch.id, 'anna');
    const sre = w.know.learnedByKey('node:org:sre')!;
    expect(u.undone!.left).toContain(`L${sre.id}`);
    expect(sre.status).toBe('review');
    expect(w.know.learnedByKey('node:service:payments')!.status).toBe('rejected');
  });

  it('the person renames, merges, moves and leaves out parts before confirming', async () => {
    const w = w2();
    const r = await read(w);
    await w.kt.planDocs(r as never, { extract: true });
    const p = await w.kt.planDocs(r as never, { extract: true, parts: { 'service:payments': { title: 'Payments Gateway', parent: 'org:platform' }, 'team:sre': { to: 'org:platform' } } });
    expect(w.model.log).toHaveLength(1); // the edits do not read again
    expect(p.parts.map((x) => [x.key, x.action, x.node, x.parent])).toEqual([['service:payments', 'create', 'service:payments-gateway', 'org:platform'], ['team:sre', 'merge', 'org:platform', undefined]]);
    expect(p.facts.find((f) => f.text.startsWith('The SRE team'))!.node).toBe('org:platform');
    const a = await w.kt.applyDocs(r as never, 'anna', { extract: true, mode: 'facts', parts: { 'service:payments': { skip: true }, 'team:sre': { kind: 'department', title: 'Site Reliability' } } });
    expect(a.batch.counts.found).toBe(1);
    expect(w.know.learnedByKey('node:org:site-reliability')).toMatchObject({ type: 'department', status: 'review', title: 'Site Reliability' });
    // left out: its facts on their file's node, as before
    expect(w.know.listFacts({ nodes: ['org:acme-co'], status: ['proposed'] }).map((f) => f.text)).toEqual(expect.arrayContaining(['The payments service is owned by the SRE team.']));
    await expect(w.kt.planDocs(r as never, { extract: true, parts: { 'team:sre': { to: 'org:nope' } } })).rejects.toThrow('not a node');
  });

  it('a part merged in Review learned knowledge takes its proposed facts with it; undo of the merge brings them back', async () => {
    const w = w2();
    await w.kt.applyDocs((await read(w)) as never, 'anna', { extract: true, mode: 'facts' });
    const pay = w.know.learnedByKey('node:service:payments')!;
    const c = w.know.combine({ action: 'merge', keep: 'service:billing', items: [`L${pay.id}`], by: 'anna' });
    expect(w.know.listFacts({ nodes: ['service:payments'], status: ['proposed', 'confirmed'] })).toEqual([]);
    const bill = w.know.listFacts({ nodes: ['service:billing'], status: ['proposed', 'confirmed'] });
    expect(bill.filter((f) => f.status === 'proposed').map((f) => f.text)).toEqual(expect.arrayContaining(['The payments service is owned by the SRE team.']));
    w.know.undoCombine(c.id, 'anna');
    expect(w.know.listFacts({ nodes: ['service:payments'], status: ['proposed'] })).toHaveLength(2);
    // a rename keeps the node and its facts
    w.know.decideLearned(pay.id, 'anna', { title: 'Payments Gateway' });
    expect(w.know.listFacts({ nodes: ['service:payments'], status: ['proposed'] })).toHaveLength(2);
  });

  it('with the switch off the import is as before: every fact on its file\'s node, no parts, no parts list in the prompt', async () => {
    const w = w2();
    const r = await read(w);
    const p = await w.kt.planDocs(r as never, { extract: true, find: false });
    expect(w.model.log[0]!.prompt).not.toContain('KNOWN PARTS');
    expect(p).toMatchObject({ find: false, parts: [], onNodes: [{ node: 'org:acme-co', facts: 7 }] });
    expect(new Set(p.facts.map((f) => f.node))).toEqual(new Set(['org:acme-co']));
    const a = await w.kt.applyDocs(r as never, 'anna', { extract: true, mode: 'facts', find: false });
    expect(a.batch.counts).toMatchObject({ facts: 7, nodes: 0 });
    expect(a.batch.counts.found).toBeUndefined();
    expect(w.know.listLearned({ kind: 'node' })).toEqual([]);
    // a read with the switch on serves the switch off too: no second call
    const w3 = w2();
    const r3 = await read(w3);
    await w3.kt.planDocs(r3 as never, { extract: true });
    const off = await w3.kt.planDocs(r3 as never, { extract: true, find: false });
    expect(w3.model.log).toHaveLength(1);
    expect(off.parts).toEqual([]);
    expect(new Set(off.facts.map((f) => f.node))).toEqual(new Set(['org:acme-co']));
  });

  it('names: case, spaces, punctuation and accents aside; aliases; a team and a department are one kind, a service is not', () => {
    const known = [
      { id: 'service:billing', kind: 'service' as const, name: 'billing', title: 'Billing API', aliases: ['invoicing'] },
      { id: 'org:platform', kind: 'team' as const, name: 'platform', title: 'Platform Team', aliases: [] },
      { id: 'org:payments', kind: 'team' as const, name: 'payments', title: 'Payments', aliases: [] },
    ];
    for (const n of ['billing', 'BILLING', 'Billing API', 'billing-api', 'billing_api', 'Invoicing']) expect(matchPart(known, 'service', n)?.id).toBe('service:billing');
    expect(matchPart(known, 'department', 'platform team')?.id).toBe('org:platform');
    expect(matchPart(known, 'service', 'payments')).toBeUndefined();
    expect(matchPart(known, 'team', 'payments')?.id).toBe('org:payments');
    expect(matchPart(known, 'service', 'bill')).toBeUndefined();
    expect(partKey('Café Ops')).toBe(partKey('cafe-ops'));
  });

  it('a name that looks like a secret is never a node', async () => {
    const said: Said[] = [{ text: 'The bastion token is in the vault.', quote: 'The bastion token is in the vault.', about: { kind: 'service', name: GHP } }];
    const w = w2(said);
    const p = await w.kt.planDocs((await read(w, '# Access\n\nThe bastion token is in the vault.\n')) as never, { extract: true });
    expect(p.parts).toEqual([]);
    expect(p.facts[0]!.node).toBe('org:acme-co');
  });

  it('cost: the same calls and estimate with the switch on or off; the parts list is capped', async () => {
    const files = Array.from({ length: 8 }, (_, i) => ({ path: `n${i}.md`, text: `# Note ${i}\n\n${'body text '.repeat(200)}` }));
    const on = w2([], { usdPerItem: 0.01 }), off = w2([], { usdPerItem: 0.01 });
    const r1 = await on.kt.readAny({ file: zip(files).toString('base64'), name: 'n.zip' });
    const r2 = await off.kt.readAny({ file: zip(files).toString('base64'), name: 'n.zip' });
    const a = await on.kt.planDocs(r1 as never, { extract: true });
    const b = await off.kt.planDocs(r2 as never, { extract: true, find: false });
    expect(a.ai).toMatchObject({ calls: b.ai.calls, estimateUsd: b.ai.estimateUsd, costUsd: b.ai.costUsd });
    expect(on.model.log).toHaveLength(off.model.log.length);
    const grew = on.model.log.map((x, i) => x.prompt.length - off.model.log[i]!.prompt.length);
    expect(Math.max(...grew)).toBeLessThanOrEqual(PARTS_LIST_CHARS + 40);
    // a big tree: at most PARTS_LIST_MAX lines and PARTS_LIST_CHARS characters, the ones the text names first
    const big = Array.from({ length: 500 }, (_, i) => ({ id: `service:s${i}`, kind: 'service' as const, name: `s${i}`, title: `Service number ${i} with a long title`, aliases: [] }));
    const list = partsList(big, 'We moved s417 to the new cluster.');
    expect(list.length).toBeLessThanOrEqual(PARTS_LIST_CHARS);
    expect(list.split('\n').length).toBeLessThanOrEqual(PARTS_LIST_MAX);
    expect(list.split('\n')[0]).toContain('service s417:');
  });
});

describe('documents: a profile without its own Claude (owner 2026-12-31)', () => {
  it('the plan says Claude is not connected here, with the link; Extract facts is refused as that, documents only still works', async () => {
    let state = 'none';
    const w = world({ claude: () => ({ state, link: '#connections/add/other/claude' }) });
    const r = await w.kt.readAny({ file: b64(KB), name: 'DevOps KB & handoff.md' });
    const p = await w.kt.planDocs(r as never);
    expect(p.ai).toMatchObject({ on: false, why: 'Claude is not connected in this profile', connect: '#connections/add/other/claude', calls: 0 });
    await expect(w.kt.planDocs(r as never, { extract: true })).rejects.toBeInstanceOf(ClaudeNotConnectedError);
    expect(w.model.log).toHaveLength(0); // nothing was asked of the model
    const a = await w.kt.applyDocs(r as never, 'anna', { mode: 'documents' });
    expect(a.batch.counts.docs).toBe(1);
    // once connected, the same plan offers to read
    state = 'connected';
    expect((await w.kt.planDocs(r as never)).ai).toMatchObject({ on: true, calls: 1 });
    expect((await w.kt.planDocs(r as never)).ai.connect).toBeUndefined();
  });
});
