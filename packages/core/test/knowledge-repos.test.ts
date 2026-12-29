import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  kbChunkRef, type KbChange,
  KbSync, KnowledgeTree, agentReadsInternal, assembleKnowledge, frontMatter, kbEvery, kbSources, knowledgeTools, linksOf, makeRedactor, pathGlob, pathIndex, personReadsInternal,
  placeKbFile, resolveLink, scopesOf, secretFindings, suggestNode, type DocsFile, type DocsHost,
} from '../src/index.js';

// docs/knowledge-repos.md: a repository with the role knowledge-base is the company's handbook in git
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec:
  environments: {}
  approvers: { W1: [lead] }
  knowledge: { repoEvery: 5m, internal: { agents: [sre-agent] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md }
---
${M} Credential
metadata: { name: gitea-ro, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
${M} OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: acme-co, title: Platform }
---
${M} OrgUnit
metadata: { name: payments, workspace: acme }
spec: { level: team, parent: acme-co, title: Payments }
---
${M} Service
metadata: { name: billing, workspace: acme }
spec: { team: payments, title: Billing }
---
${M} Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea-ro
  labels: [dop]
  repositories:
    - repository: acme/handbook
      as: handbook
      roles: [knowledge-base]
      knowledge:
        exclude: ["drafts/**"]
        folders: [{ path: teams/platform/, node: "org:platform" }, { path: runbooks/billing/, node: "service:billing" }]
        internal: ["internal/**"]
        maxFileKb: 4
`;
function world() {
  const d = mkdtempSync(join(tmpdir(), 'dop-kb-'));
  writeFileSync(join(d, 'all.yaml'), YAML);
  writeFileSync(join(d, 'c.md'), 'coordinate');
  const cat = loadCatalogue(d);
  expect(cat.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
  return { cat, tree: new KnowledgeTree(cat, 'acme') };
}
const shaOf = (t: string) => `b${Buffer.from(t).toString('hex').slice(0, 24)}${t.length}`;
function fakeHost(files: Record<string, string>, commit = { v: 'c1' }) {
  const reads: string[] = [];
  let heads = 0;
  const host: DocsHost = {
    async head() { heads++; return commit.v; },
    async list() { return Object.entries(files).map(([path, t]): DocsFile => ({ path, sha: shaOf(t), size: Buffer.byteLength(t) })); },
    async read(_r, _c, f) { reads.push(f.path); return Buffer.from(files[f.path]!); },
  };
  return { host, reads, commit, heads: () => heads };
}
const FAKE_KEY = ['AKIA', 'Q3EXAMPLE7KEY9ZZ'].join('');
const HANDBOOK: Record<string, string> = {
  'README.md': '# Acme handbook\n\nStart with [[Onboarding]] and the [deploy guide](runbooks/deploy.md).\n',
  'onboarding.md': '---\ntitle: Onboarding\ntags: [people]\n---\n# Onboarding\n\nNew engineers get access on day one. See [[Deploy guide|deploys]].\n',
  'runbooks/deploy.md': '---\nteam: platform\n---\n# Deploy guide\n\nDeploys roll out with `helm upgrade` on Tuesdays. Rollback: helm rollback.\n\n```\n[[not-a-link]]\n```\n',
  'runbooks/billing/restart.md': '# Restart billing\n\nScale the billing workers to zero, then to two. Links to [[deploy]] and [[Missing Page]].\n',
  'teams/platform/oncall.md': '# On call\n\nThe platform rota changes on Mondays. password: <your-password>\n',
  'misc/invoices.md': '# Invoice exports\n\nBilling invoice exports run nightly from the billing service; the payments team owns invoices. [[restart]]\n',
  'internal/vault.md': '# Vault\n\nThe vault unseal ceremony needs two officers of the platform team.\n',
  'drafts/wip.md': '# not read',
  '.obsidian/workspace.md': '# not read',
  'notes/aws.md': `# Old notes\n\nThe key was ${FAKE_KEY} on the build box.\n`,
  'big/huge.md': `# Huge\n\n${'x'.repeat(5000)}`,
  'image.png': 'binary',
};

describe('knowledge bases in git: parsing', () => {
  it('paths: ** any folders, * one folder', () => {
    expect(pathGlob('**/*.md').test('README.md')).toBe(true);
    expect(pathGlob('**/*.md').test('a/b/c.md')).toBe(true);
    expect(pathGlob('internal/**').test('internal/x/y.md')).toBe(true);
    expect(pathGlob('docs/*.md').test('docs/a/b.md')).toBe(false);
  });
  it('front matter: flat keys, lists both ways; the body after it', () => {
    const f = frontMatter('---\ntitle: "Deploy"\ntags: [a, b]\nowners:\n  - anna\n  - bo\nnested:\n  k: v\n---\n# Body\n');
    expect(f.data).toEqual({ title: 'Deploy', tags: ['a', 'b'], owners: ['anna', 'bo'], nested: [] });
    expect(f.body).toBe('# Body\n');
    expect(frontMatter('# no front matter').data).toEqual({});
  });
  it('links: wiki (alias, heading, embed) and relative Markdown; none inside code; resolved like Obsidian', () => {
    const l = linksOf('See [[Deploy guide|deploys]], [[a/b#x]], ![[pic]] and [c](../c.md#top), [web](https://x.example/a.md), [img](i.png), `[[code]]`\n```\n[[fenced]]\n```\n');
    expect(l).toEqual([{ target: 'Deploy guide', kind: 'wiki' }, { target: 'a/b', kind: 'wiki' }, { target: 'pic', kind: 'wiki' }, { target: '../c.md', kind: 'md' }]);
    const ix = pathIndex(['runbooks/deploy-guide.md', 'a/b.md', 'c.md', 'x/deploy-guide.md']);
    expect(resolveLink({ target: 'Deploy guide', kind: 'wiki' }, 'x/y.md', ix)).toBe('x/deploy-guide.md');
    expect(resolveLink({ target: 'Deploy guide', kind: 'wiki' }, 'top.md', ix)).toBe('runbooks/deploy-guide.md');
    expect(resolveLink({ target: 'a/b', kind: 'wiki' }, 'top.md', ix)).toBe('a/b.md');
    expect(resolveLink({ target: '../c.md', kind: 'md' }, 'a/d.md', ix)).toBe('c.md');
    expect(resolveLink({ target: '../../c.md', kind: 'md' }, 'a/d.md', ix)).toBe('');
    expect(resolveLink({ target: 'nope', kind: 'wiki' }, 'a/d.md', ix)).toBe('');
  });
  it('secrets: dop\'s patterns, the kind and line only; a placeholder in a runbook is not one', () => {
    expect(secretFindings(`a\nkey ${FAKE_KEY}\n`)).toEqual([{ kind: 'aws-access-key', line: 2 }]);
    expect(secretFindings('password: <your-password>\ntoken = ${GITEA_TOKEN}\napi_key: xxxxxxxx')).toEqual([]);
    expect(secretFindings('password: hunter2hunter')).toEqual([{ kind: 'assignment', line: 1 }]);
    // Markdown around a placeholder is not part of it; around a real value it still is one
    expect(secretFindings('use `password: <your-password>` in examples, or **token: ${API_TOKEN}**')).toEqual([]);
    expect(secretFindings('`password: hunter2hunter`')).toEqual([{ kind: 'assignment', line: 1 }]);
  });
  it('placement: front matter, then the longest folder rule, then a person\'s pick, then the default (and Needs a place)', () => {
    const w = world();
    const [s] = kbSources(w.cat, 'acme', w.tree);
    expect(s).toMatchObject({ name: 'handbook', key: '.kb:handbook', internalKey: '.kb:handbook!internal', repo: 'gitea:acme/handbook', owner: 'org:acme-co' });
    expect(s!.writable).toBeUndefined();
    expect(placeKbFile(w.tree, s!, 'teams/platform/x.md', { service: 'billing' })).toMatchObject({ node: 'service:billing', by: 'front matter' });
    expect(placeKbFile(w.tree, s!, 'teams/platform/x.md', {})).toMatchObject({ node: 'org:platform', by: 'folder' });
    expect(placeKbFile(w.tree, s!, 'misc/x.md', {}, 'org:payments')).toMatchObject({ node: 'org:payments', by: 'person' });
    expect(placeKbFile(w.tree, s!, 'misc/x.md', { team: 'nobody' })).toMatchObject({ node: 'org:acme-co', by: 'default', unknown: 'front matter team: nobody is not a node of the tree' });
    expect(suggestNode(w.tree, 'misc/invoices.md', {}, 'Billing invoice exports run nightly from the billing service; the payments team owns invoices.', [])).toMatchObject({ node: 'service:billing' });
    expect(kbEvery(w.cat, 'acme')).toBe(300_000);
  });
  it('who reads internal files: the Policy\'s readers (default the W1 approvers), its agents; never a seat', () => {
    const w = world();
    expect(personReadsInternal(w.cat, 'acme', { name: 'anna', roles: ['lead'] })).toBe(true);
    expect(personReadsInternal(w.cat, 'acme', { name: 'bo', roles: ['dev'] })).toBe(false);
    expect(personReadsInternal(w.cat, 'acme', { name: 'mcp:bot', roles: ['lead'] })).toBe(false);
    expect(agentReadsInternal(w.cat, 'acme', 'sre-agent')).toBe(true);
    expect(agentReadsInternal(w.cat, 'acme', 'coordinator')).toBe(false);
  });
});

describe('knowledge bases in git: the sync', () => {
  it('first read, then a rename, a delete and an edit: only changed files are read; secrets, internal files and limits hold', async () => {
    const w = world();
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    const files = { ...HANDBOOK };
    const f = fakeHost(files);
    let now = 1_000_000;
    const kb = new KbSync({ know: k, store, catalogue: () => w.cat, workspace: 'acme', hostFor: () => f.host, now: () => now });
    const heard: KbChange[] = [];
    kb.onChange((c) => heard.push(c));
    const [r1] = await kb.tick();
    expect(r1).toMatchObject({ ok: true, commit: 'c1', files: 7, read: 7 });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ source: 'handbook', repository: 'acme/handbook', before: '', commit: 'c1' });
    expect(heard[0]!.files.map((x) => [x.path, x.change, x.internal])).toEqual([['README.md', 'added', false], ['internal/vault.md', 'added', true], ['misc/invoices.md', 'added', false], ['onboarding.md', 'added', false], ['runbooks/billing/restart.md', 'added', false], ['runbooks/deploy.md', 'added', false], ['teams/platform/oncall.md', 'added', false]]);
    const deployRefs = heard[0]!.files.find((x) => x.path === 'runbooks/deploy.md')!.chunks;
    expect(deployRefs[0]!.ref).toBe(kbChunkRef('handbook', 'runbooks/deploy.md', deployRefs[0]!.hash));
    expect(kb.file('handbook', 'runbooks/deploy.md', { internal: false }).chunks.map((c) => c.ref)).toEqual(deployRefs.map((x) => x.ref));
    expect(f.reads.sort()).toEqual(['README.md', 'big/huge.md', 'internal/vault.md', 'misc/invoices.md', 'notes/aws.md', 'onboarding.md', 'runbooks/billing/restart.md', 'runbooks/deploy.md', 'teams/platform/oncall.md'].filter((p) => p !== 'big/huge.md'));
    // the secret: flagged by kind and line, nothing of the file stored, the value nowhere
    expect(r1!.flagged).toEqual([{ path: 'notes/aws.md', kinds: ['aws-access-key'], lines: [3] }]);
    expect(JSON.stringify(k.chunks({ limit: 500, internal: true }))).not.toContain(FAKE_KEY);
    expect(JSON.stringify(store.auditOf(['knowledge.kb.read', 'knowledge.kb.unplaced'], { sinceMs: 0 }))).not.toContain(FAKE_KEY);
    expect(r1!.skipped.map((x) => x.path).sort()).toEqual(['big/huge.md', 'notes/aws.md']);
    // where files went
    const nodeOf = (p: string) => k.chunks({ limit: 500, internal: true }).find((c) => c.path === p)?.node;
    expect(nodeOf('runbooks/deploy.md')).toBe('org:platform');                 // front matter
    expect(nodeOf('runbooks/billing/restart.md')).toBe('service:billing');     // folder rule
    expect(nodeOf('misc/invoices.md')).toBe('org:acme-co');                    // default: waits for a place
    expect(kb.queue({ internal: false }).map((u) => [u.path, u.suggest?.node])).toEqual([['misc/invoices.md', 'service:billing'], ['onboarding.md', undefined], ['README.md', 'org:platform']]);
    expect(kb.queue({ internal: false }).find((u) => u.path === 'README.md')!.suggest).toMatchObject({ label: 'team platform', why: 'a link to files there' });
    expect(kb.queue({ internal: true }).map((u) => u.path)).toContain('internal/vault.md');
    // links: resolved ones point at paths, the rest stay open
    const card = kb.cards({ internal: true })[0]!;
    expect(card).toMatchObject({ files: 7, internal: 1, flagged: [{ path: 'notes/aws.md' }], links: { resolved: 4, open: 2 } });
    expect(kb.cards({ internal: false })[0]).toMatchObject({ files: 6, internalHidden: true });
    expect(k.links({ service: '.kb:handbook', repo: 'gitea:acme/handbook', from: 'README.md' }).map((l) => l.to)).toEqual(['onboarding.md', 'runbooks/deploy.md']);
    // internal: not in a default search or a task's context, unless its agent is listed
    expect(k.search({ text: 'vault unseal ceremony', nodes: [...w.tree.nodes.keys()], limit: 5 })).toEqual([]);
    const scopes = scopesOf(w.tree, 'OPS-1', undefined);
    expect(assembleKnowledge({ tree: w.tree, know: k, scopes, query: 'vault unseal ceremony officers', budget: 4000, count: false }).items).toEqual([]);
    const seen = assembleKnowledge({ tree: w.tree, know: k, scopes: { ...scopes, internal: true }, query: 'vault unseal ceremony officers', budget: 4000, count: false });
    expect(seen.items.map((i) => i.label)).toEqual(['acme/handbook internal/vault.md › Vault']);
    expect(seen.items[0]!.asOf).toMatch(/^c1:[0-9a-f]{12}$/);
    const tools = knowledgeTools({ tree: w.tree, know: k, scopes, task: 'OPS-1', step: 's', agent: 'coordinator', redact: makeRedactor(), audit: () => undefined });
    const vault = k.chunks({ service: '.kb:handbook!internal', internal: true })[0]!;
    expect((await tools.find((t) => t.name === 'read_doc')!.run({ id: `D${vault.id}` }, new AbortController().signal)).isError).toBe(true);
    expect((await tools.find((t) => t.name === 'search_knowledge')!.run({ query: 'vault unseal ceremony', where: 'all' }, new AbortController().signal)).text).toMatch(/^nothing found/);

    // the same commit: one look at the head, nothing read
    f.reads.length = 0;
    now += 400_000;
    await kb.tick();
    expect(f.reads).toEqual([]);
    // not due yet (5 min): not even a look; a webhook nudge makes it look now
    const heads = f.heads();
    now += 1000;
    await kb.tick();
    expect(f.heads()).toBe(heads);
    expect(kb.nudge('handbook', { hook: true, commit: 'c1' })).toEqual({ queued: false, why: 'that commit is read already' });
    expect(kb.nudge('handbook', { hook: true, ref: 'refs/heads/main', commit: 'c2' })).toEqual({ queued: true });

    // a person places a file that waits: its chunks move now; a seat may not
    expect(() => kb.place('mcp:bot', { source: 'handbook', path: 'misc/invoices.md', node: 'service:billing' }, { internal: false })).toThrow(/may not place/);
    kb.place('anna', { source: 'handbook', path: 'misc/invoices.md', node: 'service:billing' }, { internal: false });
    expect(nodeOf('misc/invoices.md')).toBe('service:billing');
    expect(kb.queue({ internal: false }).map((u) => u.path)).not.toContain('misc/invoices.md');
    expect(() => kb.place('anna', { source: 'handbook', path: 'internal/vault.md', node: 'org:platform' }, { internal: false })).toThrow(/not a file/);

    // commit 2: invoices.md moved (same blob), onboarding.md deleted, deploy.md edited
    files['billing/invoices.md'] = files['misc/invoices.md']!;
    delete files['misc/invoices.md'];
    delete files['onboarding.md'];
    files['runbooks/deploy.md'] = files['runbooks/deploy.md']!.replace('Tuesdays', 'Wednesdays');
    f.commit.v = 'c2';
    f.reads.length = 0;
    const [r2] = await kb.tick();
    expect(r2).toMatchObject({ ok: true, commit: 'c2', renamed: [{ from: 'misc/invoices.md', to: 'billing/invoices.md' }], removed: 2 });
    // the event: a rename keeps its refs (same text), a delete names the chunks that went, an edit only the changed one
    const c2 = heard.at(-1)!;
    expect(c2).toMatchObject({ before: 'c1', commit: 'c2' });
    expect(c2.files.map((x) => [x.path, x.change, x.from ?? '', x.gone.length])).toEqual([['billing/invoices.md', 'renamed', 'misc/invoices.md', 1], ['onboarding.md', 'removed', '', 1], ['runbooks/deploy.md', 'changed', '', 1]]);
    expect(c2.files.find((x) => x.path === 'onboarding.md')!.chunks).toEqual([]);
    const dep = c2.files.find((x) => x.path === 'runbooks/deploy.md')!;
    expect(dep.gone.map((x) => x.ref)).toEqual([deployRefs.find((x) => !dep.chunks.some((y) => y.ref === x.ref))!.ref]);
    expect(f.reads.sort()).toEqual(['billing/invoices.md', 'notes/aws.md', 'runbooks/deploy.md']);
    expect(nodeOf('misc/invoices.md')).toBeUndefined();
    expect(nodeOf('billing/invoices.md')).toBe('service:billing');            // the person's pick followed the rename
    expect(nodeOf('onboarding.md')).toBeUndefined();
    expect(k.chunks({ limit: 500 }).find((c) => c.path === 'runbooks/deploy.md')!.text).toContain('Wednesdays');
    // the README's link to the deleted file is open now; restart.md's link to [[restart]] from invoices still resolves
    expect(k.links({ service: '.kb:handbook', repo: 'gitea:acme/handbook', from: 'README.md' }).map((l) => l.to)).toEqual(['', 'runbooks/deploy.md']);
    expect(k.links({ service: '.kb:handbook', repo: 'gitea:acme/handbook', to: 'runbooks/billing/restart.md' }).map((l) => l.from)).toEqual(['billing/invoices.md']);
    expect(kb.queue({ internal: false }).map((u) => u.path)).toEqual(['README.md']);

    // the repository leaves the Intake: everything of it is forgotten
    const gone = { ...w, cat: loadCatalogue(((d) => { writeFileSync(join(d, 'all.yaml'), YAML.replace('roles: [knowledge-base]', 'roles: [tickets]')); writeFileSync(join(d, 'c.md'), 'c'); return d; })(mkdtempSync(join(tmpdir(), 'dop-kb2-')))) };
    const kb2 = new KbSync({ know: k, store, catalogue: () => gone.cat, workspace: 'acme', hostFor: () => f.host, now: () => now });
    await kb2.tick();
    expect(k.chunks({ limit: 500, internal: true }).filter((c) => c.service.startsWith('.kb:'))).toEqual([]);
  });

  it('a failing host keeps what was read and says why', async () => {
    const w = world();
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    const kb = new KbSync({ know: k, store, catalogue: () => w.cat, workspace: 'acme', hostFor: () => ({ head: async () => { throw new Error('Gitea refused the token'); }, list: async () => [], read: async () => Buffer.alloc(0) }) });
    const [r] = await kb.tick();
    expect(r).toMatchObject({ ok: false, errors: ['Gitea refused the token'] });
    expect(kb.cards({ internal: false })[0]).toMatchObject({ ok: false, errors: ['Gitea refused the token'] });
  });
});
