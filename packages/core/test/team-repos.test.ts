import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { addLearned, assembleKnowledge, assembleSkills, DocsSync, MemoryProposer, memoryTarget, type VcsWriter, KnowledgeTree, memoryChunks, parseSkill, scopesOf, skillBudget, teamRepos, type DocsFile, type DocsHost } from '../src/index.js';

// SPEC §5.20.4: a team's memory and skills live in its repository, .dop/memory/ and .dop/skills/
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { environments: {}, context: { skillTokens: 400 } }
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
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"], writeRepositories: [acme/platform] }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company }
---
${M} OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: acme-co }
---
${M} Service
metadata: { name: billing, workspace: acme }
spec: { team: platform }
---
${M} Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea
  labels: [dop]
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/platform, roles: [tickets, knowledge, skills], owner: "org:platform" }
    - { repository: acme/handbook, roles: [knowledge] }
`;
function world() {
  const d = mkdtempSync(join(tmpdir(), 'dop-team-'));
  writeFileSync(join(d, 'all.yaml'), YAML);
  writeFileSync(join(d, 'c.md'), 'coordinate');
  const cat = loadCatalogue(d);
  expect(cat.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
  return { cat, tree: new KnowledgeTree(cat, 'acme') };
}
function fakeHost(byRepo: Record<string, Record<string, string>>, commit = { v: 'c1' }) {
  const reads: string[] = [];
  const host: DocsHost = {
    async head() { return commit.v; },
    async list(repo) { return Object.entries(byRepo[repo] ?? {}).map(([path, t]): DocsFile => ({ path, sha: `s-${Buffer.from(t).toString('base64').slice(0, 30)}-${t.length}`, size: t.length })); },
    async read(repo, _c, f) { reads.push(`${repo} ${f.path}`); return Buffer.from(byRepo[repo]![f.path]!); },
  };
  return { host, reads, commit };
}

describe('team memory and skills in the team repository', () => {
  it('memory: one fact per top-level item, headings put them on a node, unknown nodes on the owner', () => {
    const md = '# Billing notes\n\n- Restarts go through the runbook.\n  It takes 5 minutes.\n- Never scale below 2.\n\nprose is not a fact\n\n## service:billing\n\n- The queue is SQS.\n\n## org:nope\n\n- Lost owner.\n\n```\n- not an item\n```\n';
    const m = memoryChunks(md, 'org:platform', (n) => n === 'service:billing' || n === 'org:platform');
    expect(m.chunks.map((c) => [c.node, c.text])).toEqual([
      ['org:platform', 'Restarts go through the runbook.\nIt takes 5 minutes.'], ['org:platform', 'Never scale below 2.'], ['service:billing', 'The queue is SQS.'], ['org:platform', 'Lost owner.'],
    ]);
    expect(m.unknown).toEqual(['org:nope']);
  });

  it('a skill: front matter title and when, or the first heading', () => {
    expect(parseSkill('---\ntitle: Rotate certificates\nwhen: [cert, tls]\n---\n\nRun the playbook rotate-cert.\n', '.dop/skills/cert.md')).toEqual({ title: 'Rotate certificates', when: ['cert', 'tls'], body: 'Run the playbook rotate-cert.' });
    expect(parseSkill('# Disk full\n\nClean /var/log first.', '.dop/skills/disk.md')).toMatchObject({ title: 'Disk full', when: [] });
  });

  it('the docs import reads .dop/memory and .dop/skills by role; dropped items go; a task gets its team\'s memory and skills', async () => {
    const w = world();
    expect(teamRepos(w.cat, 'acme', w.tree, { maxFiles: 10, maxFileKb: 64 }).map((t) => [t.spec.repo, t.key, t.roles.join('+')])).toEqual([
      ['acme/platform', '.dop:org:platform', 'tickets+knowledge+skills'], ['acme/handbook', '.dop:org:acme-co', 'knowledge'],
    ]);
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    const files: Record<string, Record<string, string>> = {
      'acme/platform': {
        '.dop/memory/billing.md': '- Billing restarts take 5 minutes.\n\n## service:billing\n\n- The billing queue is SQS.\n',
        '.dop/skills/cert.md': '---\ntitle: Rotate certificates\nwhen: cert, tls\n---\nRun rotate-cert, then check the expiry.\n',
        '.dop/skills/always.md': '# Platform habits\n\nPost in the team channel before a restart.\n',
        'docs/readme.md': '# not read here',
      },
      'acme/handbook': { '.dop/memory/company.md': '- Change freeze on Fridays.\n', '.dop/skills/ignored.md': '# not a skills repository' },
    };
    const f = fakeHost(files);
    let now = 10_000_000;
    const sync = new DocsSync({ know: k, catalogue: () => w.cat, workspace: 'acme', hostFor: () => f.host, now: () => now });
    const r = await sync.tick();
    expect(r.errors).toEqual([]);
    expect(f.reads.sort()).toEqual(['acme/handbook .dop/memory/company.md', 'acme/platform .dop/memory/billing.md', 'acme/platform .dop/skills/always.md', 'acme/platform .dop/skills/cert.md']);
    const chunks = k.chunks({ limit: 50 });
    expect(chunks.map((c) => [c.node, c.path, c.heading]).sort()).toEqual([
      ['org:acme-co', '.dop/memory/company.md', 'memory'], ['org:platform', '.dop/memory/billing.md', 'memory'], ['org:platform', '.dop/skills/always.md', 'skill: Platform habits'],
      ['org:platform', '.dop/skills/cert.md', 'skill: Rotate certificates'], ['service:billing', '.dop/memory/billing.md', 'memory'],
    ]);
    expect(k.counts()['org:platform']!.chunks).toBe(3);

    // a task of billing: the memory of its team and the company by search, the skills under their own budget
    const scopes = scopesOf(w.tree, 'PAY-1', 'billing');
    const a = assembleKnowledge({ tree: w.tree, know: k, scopes, query: 'billing restarts queue friday freeze', budget: 2000, count: false });
    expect(a.items.map((i) => i.label).join('\n')).toContain('acme/platform .dop/memory/billing.md › memory');
    expect(a.items.some((i) => i.label.includes('.dop/skills/'))).toBe(false);
    expect(skillBudget(w.cat, 'acme')).toBe(400);
    const s = assembleSkills({ know: k, nodes: [...scopes.own, ...scopes.ancestors], query: 'TLS cert expires on billing', budget: 400 });
    expect(s.items.map((i) => i.title)).toEqual(['Rotate certificates', 'Platform habits']);
    expect(s.text).toMatch(/^Skills of the team/);
    expect(s.text).toContain('Run rotate-cert, then check the expiry.');
    expect(assembleSkills({ know: k, nodes: [...scopes.own, ...scopes.ancestors], query: 'disk full', budget: 400 }).items.map((i) => i.title)).toEqual(['Platform habits']);
    // another team's task does not get platform's skills: only the company's nodes
    expect(assembleSkills({ know: k, nodes: ['org:acme-co'], query: 'cert', budget: 400 }).items).toEqual([]);

    // the repository is the source of truth: an item dropped there is gone at the next read
    files['acme/platform']!['.dop/memory/billing.md'] = '- Billing restarts take 5 minutes.\n';
    f.commit.v = 'c2';
    now += 4_000_000;
    await sync.tick();
    expect(k.chunks({ limit: 50 }).filter((c) => c.path === '.dop/memory/billing.md').map((c) => c.text)).toEqual(['Billing restarts take 5 minutes.']);
  });

  it('learned facts: a pull request to the nearest owner\'s writable knowledge repository, one per day; others stay in dop', async () => {
    const w = world();
    const store = new SqliteStateStore(':memory:');
    const k = store.knowledge('acme');
    expect(memoryTarget(w.cat, 'acme', w.tree, 'service:billing')).toEqual({ repo: 'acme/platform', credential: 'gitea', owner: 'org:platform' });
    expect(memoryTarget(w.cat, 'acme', w.tree, 'org:acme-co')).toBeUndefined();   // the handbook is not in writeRepositories
    const a = k.addFact({ node: 'service:billing', text: 'Billing restarts take 5 minutes.', status: 'proposed', source: { kind: 'learned', by: 'learn', task: 'PAY-1' } });
    const b = k.addFact({ node: 'org:platform', text: 'The platform team deploys on Tuesdays.', status: 'proposed', source: { kind: 'agent', by: 'agent', task: 'PAY-2' } });
    k.addFact({ node: 'service:billing', text: 'A person wrote this.', status: 'proposed', source: { kind: 'person', by: 'anna' } });
    k.addFact({ node: 'org:acme-co', text: 'Company-wide learned fact.', status: 'proposed', source: { kind: 'learned', by: 'learn' } });
    const files = new Map<string, string>([['main .dop/memory/learned.md', '# Learned by dop\n\n## org:platform\n\n- Old fact.\n']]);
    const prs: { branch: string; files: { path: string; content: string }[]; title: string }[] = [];
    const writer: VcsWriter & { defaultBranch(repo: string): Promise<string> } = {
      host: 'gitea',
      async defaultBranch() { return 'main'; },
      async readFile(_r, ref, path) { return files.get(`${ref} ${path}`); },
      async openPullRequest(d) { prs.push(d); for (const f of d.files) files.set(`${d.branch} ${f.path}`, f.content); return { url: 'https://git.example.com/acme/platform/pulls/12', number: 12, branchCreated: prs.length === 1 }; },
      async createRepository() { throw new Error('no'); }, async protectBranch() { throw new Error('no'); },
    } as unknown as VcsWriter & { defaultBranch(repo: string): Promise<string> };
    let writes = false;
    const p = new MemoryProposer({ store, know: k, catalogue: () => w.cat, workspace: 'acme', writer: () => writer, writes: () => writes, now: () => Date.UTC(2026, 11, 27, 12) });
    expect(p.plan().map((g) => [g.target.repo, g.facts.map((f) => f.id)])).toEqual([['acme/platform', [a.id, b.id]]]);
    expect((await p.tick()).opened).toEqual([]);   // dry-run: nothing written
    writes = true;
    expect((await p.tick()).opened).toEqual([{ repo: 'acme/platform', number: 12, facts: 2 }]);
    expect(prs[0]).toMatchObject({ branch: 'dop/memory/2026-12-27', title: 'dop: learned facts 2026-12-27' });
    expect(prs[0]!.files[0]!.content).toBe('# Learned by dop\n\n## org:platform\n\n- Old fact.\n- The platform team deploys on Tuesdays.\n\n## service:billing\n- Billing restarts take 5 minutes.\n');
    expect(p.plan()).toEqual([]);                    // sent once
    expect((await p.tick()).opened).toEqual([]);
    // a later fact the same day goes onto the same branch, after what is there
    k.addFact({ node: 'service:billing', text: 'The queue is SQS.', status: 'proposed', source: { kind: 'learned', by: 'learn' } });
    await p.tick();
    expect(prs[1]!.files[0]!.content).toContain('- Billing restarts take 5 minutes.\n- The queue is SQS.\n');
    expect(store.auditOf(['knowledge.memory-pr']).map((r) => (r.data as { facts: number[] }).facts.length)).toEqual([2, 1]);
    expect(addLearned(undefined, [{ node: 'org:x', text: 'one' }, { node: 'org:x', text: 'one' }])).toMatch(/## org:x\n- one\n$/);
  });
});
