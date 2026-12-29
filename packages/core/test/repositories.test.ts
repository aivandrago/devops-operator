import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, ConnectionStore, SqliteStateStore } from '@devops-operator/state';
import { ConnectionService, KnowledgeTree, Settings, repositoriesView } from '../src/index.js';

// SPEC §5.20: one gitea Intake per server lists its repositories; each runs as an intake of its own
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { title: Acme, keychainPrefix: devops-operator/acme/, model: m, policy: p, state: { dir: data/acme } }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { autonomy: dry-run, environments: {}, approvers: { W1: [lead], connections: [lead] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription, use: [plan] }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md, tools: [], credentials: [] }
---
${M} Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"], writeRepositories: [acme/handbook] }
---
${M} Credential
metadata: { name: gitea-sandbox, workspace: acme }
spec: { type: gitea-token, source: { store: gitea-sandbox }, repositories: [acme/sandbox] }
---
${M} Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea
  labels: [dop]
  coordinator: coordinator
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/sandbox, as: gitea-sandbox, credential: gitea-sandbox, labels: [devops] }
    - { repository: acme/handbook, roles: [knowledge, skills], owner: "org:platform" }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
${M} OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: acme-co, title: Platform }
---
${M} Service
metadata: { name: billing, workspace: acme }
spec: { team: platform, repos: [{ host: gitea, credential: gitea, repo: acme/billing }, { host: gitea, credential: gitea-sandbox, repo: acme/sandbox }] }
`;
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dop-repos-core-'));
  writeFileSync(join(d, 'all.yaml'), YAML);
  writeFileSync(join(d, 'c.md'), 'coordinate');
  return d;
}
function world() {
  const d = dir();
  const catalogue = loadCatalogue(d);
  expect(catalogue.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
  const key = randomBytes(32);
  const store = new SqliteStateStore(':memory:');
  const asked: string[] = [];
  const s = new ConnectionService({
    connections: new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key), store, workspace: 'acme', catalogue: () => catalogue,
    fetch: async (url) => {
      asked.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get('page'));
      return new Response(JSON.stringify(page === 1 ? [{ full_name: 'acme/ops', private: true }, { full_name: 'acme/new' }, { full_name: 'other/x' }, { full_name: '../bad' }] : []), { status: 200 });
    },
  });
  return { s, store, catalogue, asked, d };
}

describe('one gitea connection, many repositories', () => {
  it('a tracker per repository with the role tickets: its own source, the document\'s settings link', () => {
    const w = world();
    w.s.save({ name: 'gitea', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'a'.repeat(40) } }, 'anna', ['lead']);
    w.s.save({ name: 'gitea-sandbox', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'b'.repeat(40) } }, 'anna', ['lead']);
    const ts = w.s.trackers();
    expect(ts.map((t) => [t.source, t.repository, t.via, t.settings, t.labels])).toEqual([
      ['gitea:gitea-ops', 'acme/ops', 'gitea', '#config/Intake/gitea', ['dop']],
      ['gitea:gitea-sandbox', 'acme/sandbox', 'gitea', '#config/Intake/gitea', ['devops']],
    ]);
    expect(ts.every((t) => t.enabled!())).toBe(true);
    expect(w.s.intakes().map((i) => [i.name, i.note])).toEqual([['gitea-ops', 'connection gitea'], ['gitea-sandbox', 'connection gitea-sandbox']]);
    // the chat's issue form: each repository with its intake, then the credentials' lists
    expect(w.s.giteaRepos().slice(0, 2)).toEqual([{ repo: 'acme/ops', intake: 'gitea-ops', labels: ['dop'] }, { repo: 'acme/sandbox', intake: 'gitea-sandbox', labels: ['devops'] }]);
    expect(w.s.giteaIssues('acme/sandbox')!.repository).toBe('acme/sandbox');
    expect(w.s.list().find((c) => c.name === 'gitea')!.usedBy).toEqual(['Credential gitea', 'Intake gitea-ops']);
  });

  it('lists what the token sees, marked by the credential\'s list; names only', async () => {
    const w = world();
    w.s.save({ name: 'gitea', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'a'.repeat(40) } }, 'anna', ['lead']);
    expect(await w.s.giteaAvailable('gitea-sandbox').catch((e: Error) => e.message)).toMatch(/there is no connection gitea-sandbox yet/);
    const r = await w.s.giteaAvailable('gitea');
    expect(r).toEqual({ credential: 'gitea', more: false, repos: [{ repo: 'acme/new', private: false, allowed: true }, { repo: 'acme/ops', private: true, allowed: true }, { repo: 'other/x', private: false, allowed: false }] });
    expect(w.asked).toEqual(['https://git.example.com/api/v1/user/repos?limit=50&page=1']);
  });

  it('Settings → Repositories: roles, owner up the tree, access and the last read', () => {
    const w = world();
    const tree = new KnowledgeTree(w.catalogue, 'acme');
    const v = repositoriesView({
      catalogue: w.catalogue, workspace: 'acme', tree,
      docs: [{ service: 'billing', repo: 'gitea:acme/billing', at: 5, ok: true, commit: 'abcdef1234567890' }, { service: 'billing', repo: 'gitea:acme/sandbox', at: 9, ok: false, errors: ['HTTP 404'] }],
      polls: [{ id: 'intake:gitea:gitea-ops', last: { at: 7, ok: true, error: null } }, { id: 'intake:gitea:gitea-sandbox', last: { at: 8, ok: true, error: null } }],
    });
    expect(v.connections).toEqual([{ name: 'gitea', shared: false, credential: 'gitea', repos: 3, single: false }]);
    const row = (r: string) => v.repos.find((x) => x.repo === r)!;
    expect(v.repos.map((x) => [x.repo, x.roles.join('+'), x.owner.node ?? null, x.owner.how, x.access])).toEqual([
      ['acme/billing', 'knowledge', 'service:billing', 'service', 'read'],
      ['acme/handbook', 'knowledge+skills', 'org:platform', 'set', 'read/write'],
      ['acme/ops', 'tickets', 'org:acme-co', 'company', 'read/write'],
      ['acme/sandbox', 'tickets+knowledge', 'service:billing', 'service', 'read/write'],
    ]);
    expect(row('acme/ops').last).toEqual({ what: 'issues', at: 7, ok: true });
    expect(row('acme/sandbox').last).toEqual({ what: 'docs', at: 9, ok: false, error: 'HTTP 404' });   // the newer of the two
    expect(row('acme/billing').last).toMatchObject({ what: 'docs', commit: 'abcdef1234567890' });
    expect(row('acme/sandbox').intake).toMatchObject({ doc: 'gitea', as: 'gitea-sandbox', index: 1, labels: ['devops'] });
    expect(row('acme/handbook').accessWhy).toBe('Credential gitea lists it in writeRepositories');
    // the Credential that gives the access, for the row's link to its connection: the intake's, else the Service's
    expect(row('acme/ops').credential).toBe('gitea');
    expect(row('acme/billing').credential).toBe('gitea');
    expect(row('acme/ops').owner.label).toBe('company acme-co');
    // what a repository may be owned by, for the page's Owner list: org units top first, then services
    expect(v.owners.map((o) => o.node)[0]).toBe('org:acme-co');
    expect(v.owners.map((o) => o.node)).toContain('service:billing');
  });

  it('each role says where it comes from: its own entry, another Intake or a Service (Edit locks those)', () => {
    const d = dir();
    writeFileSync(join(d, 'more.yaml'), `${M} Intake\nmetadata: { name: ops, workspace: acme }\nspec: { type: gitea, credential: gitea, repository: acme/handbook, labels: [dop] }\n`);
    const catalogue = loadCatalogue(d);
    expect(catalogue.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
    const v = repositoriesView({ catalogue, workspace: 'acme', tree: new KnowledgeTree(catalogue, 'acme') });
    const row = (r: string) => v.repos.find((x) => x.repo === r)!;
    // the default role of an entry without roles, a Service's docs
    expect(row('acme/sandbox').from).toEqual({
      tickets: [{ kind: 'entry', name: 'gitea', text: 'Intake gitea reads its tickets (the default role)', href: '#config/Intake/gitea' }],
      knowledge: [{ kind: 'service', name: 'billing', text: 'its Service billing lists it', href: '#config/Service/billing' }],
    });
    // roles set on the entry; a second Intake that reads it too adds its tickets (it was dropped before)
    expect(row('acme/handbook').roles).toEqual(['tickets', 'knowledge', 'skills']);
    expect(row('acme/handbook').from).toEqual({
      knowledge: [{ kind: 'entry', name: 'gitea', text: 'set on its entry in Intake gitea', href: '#config/Intake/gitea' }],
      skills: [{ kind: 'entry', name: 'gitea', text: 'set on its entry in Intake gitea', href: '#config/Intake/gitea' }],
      tickets: [{ kind: 'intake', name: 'ops', text: 'from Intake ops', href: '#config/Intake/ops' }],
    });
    expect(row('acme/handbook').intake!.doc).toBe('gitea');
    // only a Service: nothing to edit, the role from there
    expect(row('acme/billing').from).toEqual({ knowledge: [{ kind: 'service', name: 'billing', text: 'its Service billing lists it', href: '#config/Service/billing' }] });
  });

  it('switching one repository off writes its entry in the one document', () => {
    const d = dir();
    const settings = new Settings({ config: new ConfigStore(':memory:'), store: new SqliteStateStore(':memory:'), workspace: 'acme', load: (overrides) => loadCatalogue(d, { overrides }) });
    expect(settings.list().filter((x) => x.kind === 'Intake').map((x) => [x.name, x.enabled])).toEqual([['gitea-ops', true], ['gitea-sandbox', true]]);
    expect(settings.set('Intake', 'gitea-sandbox', false, 'anna').status).toBe('running');
    const doc = settings.catalogue.entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!;
    expect((doc.resource!.spec as { repositories: { enabled?: boolean }[] }).repositories.map((r) => r.enabled ?? null)).toEqual([null, false, null]);
    expect(settings.catalogue.entries.filter((e) => e.kind === 'Intake').map((e) => e.name)).toEqual(['gitea']);   // no second document
    expect(settings.list().filter((x) => x.kind === 'Intake').map((x) => [x.name, x.enabled])).toEqual([['gitea-ops', true], ['gitea-sandbox', false]]);
    settings.set('Intake', 'gitea-sandbox', true, 'anna');
    expect(settings.list().filter((x) => x.kind === 'Intake').every((x) => x.enabled)).toBe(true);
  });
});
