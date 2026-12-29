/**
 * An agent's tools as switches (agent-tools.ts): the presets from the tiers, the rows with their sign-in and scope,
 * the Agent change of a switch, the chat's words, and the repositories a grant narrows to (gitea login, GitHub App
 * token). Its own resources only: nothing here depends on the examples.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Agent, type Credential, type ToolServer } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { agentToolRows, allowOf, builtinSpec, levelOf, presetOf, toolsAsk, withLevel, grantRepositories, narrowRepositories } from '../src/agent-tools.js';
import { narrowLogin } from '../src/read-tools.js';
import { Broker, makeRedactor, type Minter } from '../src/index.js';

const GH: ToolServer['spec'] = {
  type: 'cli', image: 'dop-toolbox', credential: 'gh-app', egress: ['github.com'],
  tools: [
    { name: 'read', match: 'gh pr view * | gh run view *', tier: 'R' },
    { name: 'inspect', match: 'git status *', tier: 'R' },
    { name: 'push', match: 'git push origin *', tier: 'W0' },
    { name: 'merge', match: 'gh pr merge *', tier: 'W1' },
    { name: 'nuke', match: 'gh repo delete *', tier: 'X' },
  ],
};
const MCP: ToolServer['spec'] = { type: 'mcp-http', url: 'https://api.githubcopilot.com/mcp/', tools: [{ name: 'get_*', tier: 'R' }, { name: 'list_*', tier: 'R' }, { name: 'create_pull_request', tier: 'W1' }] };
const KUBE: ToolServer['spec'] = { type: 'kubernetes', tools: [{ name: 'list', tier: 'R' }, { name: 'logs', tier: 'R' }] };
const APP: Credential['spec'] = { type: 'github-app', appId: 1, source: { keychain: 'k' }, repositories: ['acme/api', 'acme/web', 'tools-*'] };
const agent = (tools?: Agent['spec']['tools'], credentials?: string[]): Agent['spec'] => ({ role: 'task', model: 'm', instructions: 'x', ...(tools ? { tools } : {}), ...(credentials ? { credentials } : {}) });

describe('agent tools as switches', () => {
  it('derives Read and Read + write from the tiers, never X, and names an allow list', () => {
    expect(presetOf(GH)).toEqual({ read: ['read', 'inspect'], write: [{ name: 'push', tier: 'W0' }, { name: 'merge', tier: 'W1' }] });
    expect(allowOf('read', GH)).toEqual(['read', 'inspect']);
    expect(allowOf('write', GH)).toEqual(['read', 'inspect', 'push', 'merge']);
    expect(allowOf('off', GH)).toBeNull();
    expect(levelOf(undefined, GH)).toBe('off');
    expect(levelOf(['inspect', 'read'], GH)).toBe('read');
    expect(levelOf(['read', 'inspect', 'push', 'merge'], GH)).toBe('write');
    expect(levelOf(['read'], GH)).toBe('custom');
    // MCP globs: the allow list names the server's own globs
    expect(levelOf(['get_*', 'list_*'], MCP)).toBe('read');
    expect(levelOf(['get_pull_request', 'list_*'], MCP)).toBe('custom');
  });

  it('rows: every server with its line, its sign-in and scope, granted first, then the built-in ones it lacks', () => {
    const servers = new Map([['github-mcp', MCP], ['github-cli', GH], ['cluster', KUBE]]);
    const creds = new Map([['gh-app', APP]]);
    const rows = agentToolRows({ agent: agent([{ server: 'github-cli', allow: ['read', 'inspect'] }]), servers, creds, credState: () => ({ state: 'ok' }), repos: [{ repo: 'tools-ci', host: 'github' }, { repo: 'acme/other', host: 'github' }, { repo: 'tools-cd', host: 'gitea' }] });
    expect(rows.map((r) => [r.server, r.level])).toEqual([['github-cli', 'read'], ['github-mcp', 'off'], ['cluster', 'off']]);
    const gh = rows[0]!;
    expect(gh.line).toBe('GitHub CLI: read pull requests, issues, CI runs and logs');
    expect(gh.signIn).toMatchObject({ kind: 'github', state: 'ok', cli: 'gh', credential: 'gh-app' });
    expect(gh.scope).toEqual({ credential: 'gh-app', allows: ['acme/api', 'acme/web', 'tools-*'], only: null, choices: ['acme/api', 'acme/web', 'tools-ci'] });
    // the MCP server has no credential: it needs a GitHub sign-in; the cluster needs none
    expect(rows[1]!.signIn).toMatchObject({ kind: 'github', state: 'missing', connect: '#connect/github' });
    expect(rows[2]!.signIn).toBeUndefined();
    // a profile without a GitHub CLI and without the own cluster gets dop's built-in rows for them
    const bare = agentToolRows({ agent: agent(), servers: new Map(), creds: new Map(), credState: () => undefined });
    expect(bare.map((r) => [r.server, r.builtin, r.signIn?.state ?? null])).toEqual([['github-cli', true, 'missing'], ['cluster', true, null]]);
    // with one GitHub sign-in in the profile, the built-in GitHub CLI uses it
    expect(agentToolRows({ agent: agent(), servers: new Map(), creds, credState: () => ({ state: 'ok' }) })[0]!.signIn).toMatchObject({ state: 'ok', credential: 'gh-app' });
    expect(builtinSpec('github-cli', { creds, credState: () => ({ state: 'ok' }) })!.credential).toBe('gh-app');
    // a missing secret, a proposal that waits
    const r2 = agentToolRows({ agent: agent(), servers: new Map([['github-cli', GH]]), creds, credState: () => ({ state: 'unset', reason: 'no connection stored' }), pending: { id: 7, tools: [{ server: 'github-cli', allow: ['read', 'inspect'] }] } });
    expect(r2.find((r) => r.server === 'github-cli')).toMatchObject({ signIn: { state: 'missing', reason: 'no connection stored' }, pending: { id: 7, level: 'read', allow: ['read', 'inspect'] } });
  });

  it('a switch changes the Agent only: the allow list, its scope, and the worker credential it needs', () => {
    const servers = new Map([['github-cli', GH], ['cluster', KUBE]]);
    const creds = new Map([['gh-app', APP]]);
    const doc = { spec: agent([{ server: 'cluster', allow: ['list'] }]) };
    withLevel(doc, 'github-cli', 'read', GH, creds, servers);
    expect(doc.spec.tools).toEqual([{ server: 'cluster', allow: ['list'] }, { server: 'github-cli', allow: ['read', 'inspect'] }]);
    expect(doc.spec.credentials).toEqual(['gh-app']);
    withLevel(doc, 'github-cli', 'write', GH, creds, servers, ['acme/api']);
    expect(doc.spec.tools![1]).toEqual({ server: 'github-cli', allow: ['read', 'inspect', 'push', 'merge'], repositories: ['acme/api'] });
    // the scope stays when only the level changes, and goes with null
    withLevel(doc, 'github-cli', 'read', GH, creds, servers);
    expect(doc.spec.tools![1]!.repositories).toEqual(['acme/api']);
    withLevel(doc, 'github-cli', 'read', GH, creds, servers, null);
    expect(doc.spec.tools![1]!.repositories).toBeUndefined();
    // kubernetes runs in core: no credential joins; off takes the grant and the credential no other grant uses
    withLevel(doc, 'cluster', 'off', KUBE, creds, servers);
    withLevel(doc, 'github-cli', 'off', GH, creds, servers);
    expect(doc.spec).not.toHaveProperty('tools');
    expect(doc.spec).not.toHaveProperty('credentials');
    expect(() => withLevel({ spec: agent() }, 'github-cli', 'read', { ...GH, tools: [{ name: 'push', tier: 'W0' }] }, creds, servers)).toThrow(/no read-only tools/);
  });

  it('the chat: "give <agent> GitHub access" names the agent and the row, read unless write is asked', () => {
    const servers = new Map([['github-cli', GH], ['cluster', KUBE]]);
    const rows = (a: string) => agentToolRows({ agent: agent(), servers, creds: new Map([['gh-app', APP]]), credState: () => ({ state: 'ok' }) }).map((r) => ({ ...r, agentName: a }));
    const agents = [{ name: 'ci-fixer', title: 'CI Fixer' }, { name: 'reader', title: 'Reader' }];
    expect(toolsAsk('give ci-fixer GitHub access', agents, rows)).toMatchObject({ agent: 'ci-fixer', row: { server: 'github-cli' }, level: 'read' });
    expect(toolsAsk('дай агенту ci-fixer доступ к github на запись', agents, rows)).toMatchObject({ agent: 'ci-fixer', level: 'write' });
    expect(toolsAsk('Give CI Fixer kubectl access', agents, rows)).toMatchObject({ row: { server: 'cluster' }, level: 'read' });
    expect(toolsAsk('give reader access to github-cli', agents, rows)).toMatchObject({ agent: 'reader', row: { server: 'github-cli' } });
    expect(toolsAsk('why does ci-fixer fail on github?', agents, rows)).toBeUndefined();
    expect(toolsAsk('give dop access to github.com/acme/api', agents, rows)).toBeUndefined();
  });

  it('narrows: the repositories of a grant inside the credential, the gitea login, the GitHub App token', async () => {
    expect(narrowRepositories(['acme/*', 'ops/x'], ['acme/api', 'ops/x', 'other/y'])).toEqual(['acme/api', 'ops/x']);
    expect(narrowRepositories(['acme/*'], undefined)).toEqual(['acme/*']);
    expect(narrowLogin({ url: 'u', token: 't', repositories: ['acme/*'], writeRepositories: ['acme/api', 'acme/web'] }, ['acme/web'])).toEqual({ url: 'u', token: 't', repositories: ['acme/web'], writeRepositories: ['acme/web'] });
    // only when every grant that uses the credential narrows it
    const servers = { a: { ...GH }, b: { ...MCP, credential: 'gh-app' } };
    expect(grantRepositories(agent([{ server: 'a', allow: ['read'], repositories: ['acme/api'] }]), servers, 'gh-app')).toEqual(['acme/api']);
    expect(grantRepositories(agent([{ server: 'a', allow: ['read'], repositories: ['acme/api'] }, { server: 'b', allow: ['get_*'] }]), servers, 'gh-app')).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), 'dop-agent-tools-'));
    writeFileSync(join(dir, 'all.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { policy: default }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec: { environments: { dev: { W0: auto, W1: approve } } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gh-app, workspace: acme }
spec: { type: github-app, appId: 1, source: { keychain: gh-app-key }, repositories: [acme/api, acme/web] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: github-cli, workspace: acme }
spec:
  type: cli
  credential: gh-app
  tools: [{ name: read, match: "gh pr view *", tier: R }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: fixer, workspace: acme }
spec:
  role: task
  model: m
  instructions: |
    Fix it.
    Carefully.
  credentials: [gh-app]
  tools: [{ server: github-cli, allow: [read], repositories: [acme/web] }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: wide, workspace: acme }
spec:
  role: task
  model: m
  instructions: |
    Fix it.
    Carefully.
  tools: [{ server: github-cli, allow: [read], repositories: [other/x] }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: p, workspace: acme }
spec: { agent: fixer, steps: [{ id: s, do: look, tier: R }] }
`);
    const cat = loadCatalogue(dir);
    // a scope outside the credential's repositories does not read
    expect(cat.find('Agent', 'wide', 'acme')!.errors.join(' ')).toMatch(/other\/x is not in the repositories of gh-app/);
    expect(cat.find('Agent', 'fixer', 'acme')!.errors).toEqual([]);
    const store = new SqliteStateStore(':memory:');
    const seen: string[][] = [];
    const app: Minter = { type: 'github-app', async mint(ctx) { seen.push(ctx.spec.repositories ?? []); return { env: { GH_TOKEN: 'ghs_x' }, secrets: ['ghs_x'], expiresAt: ctx.now() + 3_600_000 }; } };
    const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring: { async get() { return 'root'; } }, minters: [app], redact: makeRedactor() });
    store.upsertTask({ key: 'A-1', workspace: 'acme', title: 't', state: 'Executing', playbook: 'p' });
    await broker.mint('A-1', 'gh-app', 's');
    expect(seen).toEqual([['acme/web']]);
  });
});
