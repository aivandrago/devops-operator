import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentGitSignIn, agentGitSignIns, gitScopeRefused, loadCatalogue, type Agent, type Credential, type ToolServer } from '../src/index.js';

// SPEC §8.1: a checkout or a pull-request output without a credential signs in with the agent's own connection
const head = (kind: string, name: string, ws: string | null = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''} }\n`;
const BASE = [
  `${head('Workspace', 'acme', null)}spec: { model: sonnet, policy: default }`,
  `${head('Policy', 'default', null)}spec: { environments: { sandbox: { W0: auto, W1: approve } } }`,
  `${head('ModelConfig', 'sonnet', null)}`,
  `${head('Agent', 'coordinator', null)}spec: { role: coordinator, instructions: p.md }`,
  `${head('Credential', 'gitea')}spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"], writeRepositories: ["acme/ops"] }`,
  `${head('Credential', 'gitea-ro')}spec: { type: gitea-token, source: { store: gitea-ro }, repositories: ["acme/ops"] }`,
  `${head('Credential', 'gh-app')}spec: { type: github-app, appId: 1, source: { store: gh }, repositories: [infra] }`,
  `${head('ToolServer', 'gitea')}spec: { type: gitea, credential: gitea, tools: [{ name: pulls, tier: R }, { name: comment, tier: W0 }] }`,
  `${head('ToolServer', 'gitea-ro')}spec: { type: gitea, credential: gitea-ro, tools: [{ name: pulls, tier: R }] }`,
].join('\n---\n');
function load(...more: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-signin-'));
  writeFileSync(join(dir, 'a.yaml'), [BASE, ...more].join('\n---\n'));
  writeFileSync(join(dir, 'p.md'), 'do it');
  return loadCatalogue(dir);
}
const agent = (name: string, tools: string) => `${head('Agent', name)}spec: { role: task, model: sonnet, instructions: p.md, ${tools} }`;
const playbook = (ag: string, step: string) => `${head('Playbook', 'fix')}spec:\n  title: Fix\n  agent: ${ag}\n  steps:\n    - ${step}`;
const errs = (cat: ReturnType<typeof load>, kind: string, name: string) => { const e = cat.entries.find((x) => x.kind === kind && x.name === name)!; return { errors: e.errors, warnings: e.warnings }; };

describe('steps inherit the sign-in from their agent', () => {
  it('a checkout and a PR output without a credential load when the agent holds one Gitea connection', () => {
    const cat = load(agent('dev', 'tools: [{ server: gitea, allow: [pulls, comment] }]'),
      `${head('Playbook', 'fix')}spec:\n  title: Fix\n  agent: dev\n  steps:\n    - { id: co, do: read, tier: R, checkout: { host: gitea, repo: "{{repo}}" } }\n    - { id: pr, do: pr, tier: W0, output: { kind: pull-request, host: gitea, repo: acme/ops } }`);
    expect(errs(cat, 'Playbook', 'fix')).toEqual({ errors: [], warnings: [] });
  });

  it('no connection of the host, or two of them: an error naming the agent; a named credential needs neither', () => {
    const none = load(agent('dev', 'credentials: [gh-app]'), playbook('dev', '{ id: co, do: read, tier: R, checkout: { host: gitea, repo: acme/ops } }'));
    expect(errs(none, 'Playbook', 'fix').errors).toEqual(['spec.steps[0].checkout: agent dev has no Gitea connection to sign in with: give it one (Agent dev → Connections), or name the step\'s credential']);
    const two = load(agent('dev', 'tools: [{ server: gitea, allow: [pulls] }, { server: gitea-ro, allow: [pulls] }]'), playbook('dev', '{ id: co, do: read, tier: R, checkout: { host: gitea, repo: acme/ops } }'));
    expect(errs(two, 'Playbook', 'fix').errors).toEqual(['spec.steps[0].checkout: agent dev holds 2 Gitea sign-ins (gitea, gitea-ro): keep one Gitea connection for the agent, or name the step\'s credential']);
    const named = load(agent('dev', 'tools: [{ server: gitea, allow: [pulls] }, { server: gitea-ro, allow: [pulls] }]'), playbook('dev', '{ id: co, do: read, tier: R, checkout: { host: gitea, credential: gitea-ro, repo: acme/ops } }'));
    expect(errs(named, 'Playbook', 'fix').errors).toEqual([]);
  });

  it('a fixed repository outside the scope is a warning: reads by repositories, writes by writeRepositories', () => {
    const cat = load(agent('dev', 'tools: [{ server: gitea, allow: [pulls] }]'), playbook('dev', '{ id: pr, do: pr, tier: W0, output: { kind: pull-request, host: gitea, repo: acme/web } }'));
    expect(errs(cat, 'Playbook', 'fix')).toEqual({ errors: [], warnings: ['spec.steps[0].output: acme/web is not in the repositories agent dev may write in through gitea (acme/ops): add it in Agent dev → Connections → gitea (write)'] });
  });

  it('GitHub: only a credential the agent holds itself (the broker mints for those); the grant narrows the scope', () => {
    const look = (cat: ReturnType<typeof load>) => ({ server: (n: string) => (cat.find('ToolServer', n, 'acme')?.resource as ToolServer | undefined)?.spec, credential: (n: string) => (cat.find('Credential', n, 'acme')?.resource as Credential | undefined)?.spec });
    const cat = load(`${head('ToolServer', 'gh')}spec: { type: mcp-http, url: "https://api.githubcopilot.com/mcp/", credential: gh-app, tools: [{ name: get_pull_request, tier: R }] }`);
    const a: Agent['spec'] = { role: 'task', model: 'sonnet', instructions: 'p.md', tools: [{ server: 'gh', allow: ['get_pull_request'] }] };
    expect(agentGitSignIns(a, 'github', look(cat))).toEqual([]);
    const held = agentGitSignIn('dev', { ...a, credentials: ['gh-app'] }, 'github', look(cat));
    expect(held).toEqual({ signIn: { host: 'github', credential: 'gh-app', server: 'gh', read: ['infra'], write: ['infra'] } });
    const g: Agent['spec'] = { role: 'task', model: 'sonnet', instructions: 'p.md', tools: [{ server: 'gitea', allow: ['pulls'], repositories: ['acme/web'] }] };
    const s = agentGitSignIn('dev', g, 'gitea', look(cat));
    expect(s).toEqual({ signIn: { host: 'gitea', credential: 'gitea', server: 'gitea', read: ['acme/web'], write: [] } });
    if ('signIn' in s) {
      expect(gitScopeRefused('dev', s.signIn, 'acme/web', false)).toBeUndefined();
      expect(gitScopeRefused('dev', s.signIn, 'acme/ops', false)).toContain('acme/ops is not in the repositories agent dev may read through gitea (acme/web)');
      expect(gitScopeRefused('dev', s.signIn, 'acme/web', true)).toBe('acme/web is not in the repositories agent dev may write in through gitea: add it in Agent dev → Connections → gitea (write)');
    }
  });
});
