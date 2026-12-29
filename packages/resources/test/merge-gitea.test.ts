import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentGitSignIn, loadCatalogue, toYaml, type Agent, type Credential, type ToolServer } from '../src/index.js';

// one Gitea connection with levels (owner 2026-12-29): the read-only twin is merged on load, nobody gets more
const head = (kind: string, name: string, ws: string | null = 'hs', extra = '') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''}${extra} }\n`;
const READS = '[repos, pulls, pull, issue, ci, ci_log, file, commits]';
const PAIR = (o: { optOut?: boolean; giteaUser?: string } = {}) => [
  `${head('Workspace', 'hs', null)}spec: { model: sonnet, policy: default }`,
  `${head('Policy', 'default', null)}spec: { environments: { sandbox: { W0: auto, W1: approve } } }`,
  `${head('ModelConfig', 'sonnet', null)}`,
  `${head('Agent', 'coordinator', null)}spec: { role: coordinator, instructions: p.md }`,
  `${head('Credential', 'gitea')}spec: { type: gitea-token, source: { store: gitea }, repositories: [o/dop, o/ops, o/sandbox], writeRepositories: [o/sandbox] }`,
  `${head('Credential', 'gitea-dop')}spec: { type: gitea-token, source: { store: gitea-dop }, repositories: [o/dop, o/hands, o/subnet, o/ops] }`,
  `${head('ToolServer', 'gitea')}spec: { type: gitea, credential: gitea, tools: [{ name: repos, tier: R }, { name: pulls, tier: R }, { name: pull, tier: R }, { name: issues, tier: R }, { name: issue, tier: R }, { name: ci, tier: R }, { name: ci_log, tier: R }, { name: file, tier: R }, { name: commits, tier: R }, { name: comment, tier: W0 }, { name: labels, tier: W0 }, { name: issue_state, tier: W1 }] }`,
  `${head('ToolServer', 'gitea-dop', 'hs', o.optOut ? ', annotations: { dop.hypersurgery.dev/merge: "no" }' : '')}spec: { type: gitea, credential: gitea-dop, tools: [${READS.slice(1, -1).split(', ').map((n) => `{ name: ${n}, tier: R }`).join(', ')}] }`,
  `${head('Agent', 'developer')}spec: { role: task, model: sonnet, instructions: p.md, tools: [{ server: gitea-dop, allow: ${READS} }] }`,
  `${head('Agent', 'ops-admin')}spec: { role: task, model: sonnet, instructions: p.md, tools: [{ server: gitea, allow: [repos, pulls, pull, issues, issue, ci, ci_log, file, commits, comment, labels, issue_state] }] }`,
  `${head('Playbook', 'code-change')}spec:\n  title: Code change\n  agent: developer\n  steps:\n    - { id: read, do: read, tier: R, checkout: { host: gitea, credential: gitea-dop, repo: "{{repo}}" } }\n    - { id: pr, do: pr, tier: W0, output: { kind: pull-request, host: gitea, credential: gitea-dop, repo: "{{repo}}" } }`,
  `${head('Intake', 'dop-hands')}spec: { type: gitea, credential: gitea-dop, repository: o/hands, labels: [dop] }`,
  ...(o.giteaUser ? [o.giteaUser] : []),
];
function load(docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-merge-'));
  writeFileSync(join(dir, 'a.yaml'), docs.join('\n---\n'));
  writeFileSync(join(dir, 'p.md'), 'do it');
  return loadCatalogue(dir);
}
const look = (cat: ReturnType<typeof load>) => ({
  server: (n: string) => (cat.find('ToolServer', n, 'hs')?.resource as ToolServer | undefined)?.spec,
  credential: (n: string) => (cat.find('Credential', n, 'hs')?.resource as Credential | undefined)?.spec,
});
const agent = (cat: ReturnType<typeof load>, n: string) => (cat.find('Agent', n, 'hs')!.resource as Agent).spec;

describe('merge the read-only gitea server into the one with write tools, on load', () => {
  it('one gitea server; allow lists as they were; each agent reads what it read; writes stay the writing credential\'s', () => {
    const before = load(PAIR({ optOut: true }));
    const cat = load(PAIR());
    expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
    expect(cat.ofKind('ToolServer').map((e) => e.name)).toEqual(['gitea']);
    expect(cat.migrations.merged).toEqual([{
      workspace: 'hs', from: 'gitea-dop', into: 'gitea', credentials: { from: 'gitea-dop', into: 'gitea' }, added: ['o/hands', 'o/subnet'],
      agents: [
        { name: 'ops-admin', was: 'gitea', allow: ['repos', 'pulls', 'pull', 'issues', 'issue', 'ci', 'ci_log', 'file', 'commits', 'comment', 'labels', 'issue_state'], repositories: ['o/dop', 'o/ops', 'o/sandbox'] },
        { name: 'developer', was: 'gitea-dop', allow: ['repos', 'pulls', 'pull', 'issue', 'ci', 'ci_log', 'file', 'commits'], repositories: ['o/dop', 'o/hands', 'o/subnet', 'o/ops'] },
      ],
      notes: [
        'developer now reads with the token of gitea (was gitea-dop): it must see o/dop, o/hands, o/subnet, o/ops on the same Gitea server',
        'Credential gitea-dop stays: Playbook code-change (step read), Playbook code-change (step pr), Intake dop-hands still sign in with it, as before',
      ],
    }]);
    // never weaker: the same tools, and the same reads and writes through the agent's own sign-in
    for (const n of ['developer', 'ops-admin']) {
      expect(agent(cat, n).tools!.map((t) => t.allow)).toEqual(agent(before, n).tools!.map((t) => t.allow));
      const was = agentGitSignIn(n, agent(before, n), 'gitea', look(before));
      const now = agentGitSignIn(n, agent(cat, n), 'gitea', look(cat));
      if (!('signIn' in was) || !('signIn' in now)) throw new Error('no sign-in');
      expect([[...now.signIn.read!].sort(), now.signIn.write]).toEqual([[...was.signIn.read!].sort(), was.signIn.write]);
    }
    // explicit credentials still read as written
    expect(cat.find('Credential', 'gitea-dop', 'hs')!.status).toBe('Ready');
    expect(cat.find('Playbook', 'code-change', 'hs')!.status).toBe('Ready');
  });

  it('idempotent: the merged form loads to itself; the old YAML keeps loading the same way', () => {
    const cat = load(PAIR());
    const docs = cat.entries.filter((e) => e.resource).map((e) => toYaml(e.resource as unknown as Record<string, unknown>));
    const again = load(docs);
    expect(again.invalid).toEqual([]);
    expect(again.migrations).toEqual({ merged: [], skipped: [] });
    expect(again.ofKind('Agent').map((e) => [e.name, (e.resource as Agent).spec.tools])).toEqual(cat.ofKind('Agent').map((e) => [e.name, (e.resource as Agent).spec.tools]));
  });

  it('a merged credential saved before its agents: the grant of an agent of the writing server is still narrowed', () => {
    const docs = PAIR().map((d) => (d.includes('name: gitea, workspace: hs') && d.includes('kind: Credential')
      ? `${head('Credential', 'gitea', 'hs', ', annotations: { dop.hypersurgery.dev/merge-reads: "o/dop,o/ops,o/sandbox" }')}spec: { type: gitea-token, source: { store: gitea }, repositories: [o/dop, o/ops, o/sandbox, o/hands, o/subnet], writeRepositories: [o/sandbox] }`
      : d));
    const cat = load(docs);
    expect(cat.invalid).toEqual([]);
    expect(cat.migrations.merged[0]!.added).toEqual([]);
    expect(agent(cat, 'ops-admin').tools![0]!.repositories).toEqual(['o/dop', 'o/ops', 'o/sandbox']);
    expect(agent(cat, 'developer').tools![0]).toMatchObject({ server: 'gitea', repositories: ['o/dop', 'o/hands', 'o/subnet', 'o/ops'] });
  });

  it('left as it is: the opt-out, and a writing credential something else signs in with (the wider list would widen it)', () => {
    const out = load(PAIR({ optOut: true }));
    expect(out.ofKind('ToolServer').map((e) => e.name).sort()).toEqual(['gitea', 'gitea-dop']);
    expect(out.migrations.skipped).toEqual([{ workspace: 'hs', from: 'gitea-dop', why: 'dop.hypersurgery.dev/merge: "no" on gitea-dop' }]);
    const user = `${head('Playbook', 'triage-fix')}spec:\n  title: Fix\n  agent: ops-admin\n  steps:\n    - { id: read, do: read, tier: R, checkout: { host: gitea, credential: gitea, repo: "{{repo}}" } }`;
    const wide = load(PAIR({ giteaUser: user }));
    expect(wide.ofKind('ToolServer').map((e) => e.name).sort()).toEqual(['gitea', 'gitea-dop']);
    // a sandbox: a token of its own that reads only what the writing credential lists already stays apart
    const sandbox = load([...PAIR({ optOut: true }),
      `${head('Credential', 'gitea-sandbox')}spec: { type: gitea-token, source: { store: gitea-sandbox }, repositories: [o/sandbox] }`,
      `${head('ToolServer', 'gitea-sandbox')}spec: { type: gitea, credential: gitea-sandbox, tools: [{ name: file, tier: R }] }`,
      `${head('Agent', 'fixer')}spec: { role: task, model: sonnet, instructions: p.md, tools: [{ server: gitea-sandbox, allow: [file] }] }`]);
    expect(sandbox.migrations.skipped).toContainEqual({ workspace: 'hs', from: 'gitea-sandbox', into: 'gitea', why: 'gitea-sandbox is a sign-in of its own that only reads what gitea lists too: a narrower token, kept' });
    expect(agent(sandbox, 'fixer').tools).toEqual([{ server: 'gitea-sandbox', allow: ['file'] }]);
    expect(wide.migrations.skipped).toEqual([{ workspace: 'hs', from: 'gitea-dop', into: 'gitea', why: 'gitea would list o/hands, o/subnet more, and Playbook triage-fix (step read) signs in with it' }]);
  });
});
