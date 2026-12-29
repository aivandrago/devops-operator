import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, loadTemplates, type Agent, type Credential, type Intake, type Source, type ToolServer } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { Settings, connectAsk, connectHref, connectionCards, planBundle, removalPlan, signInHow, systemGroups, systemsView, type BundleContext } from '../src/index.js';

// a profile of its own (no example resources): a GitHub App with a CLI server a reviewer reads with, a Gitea token
// with an intake, an agent without tools and a coordinator
const PROFILE = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { title: ACME, policy: default }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec:
  environments: { dev: { W0: auto, W1: approve } }
  approvers: { W1: [platform-lead] }
  budgets: { usdPerTask: 3, usdPerDay: 10 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gh-app, workspace: acme }
spec: { type: github-app, appId: 123456, source: { keychain: gh-app-key }, repositories: [acme/api, acme/web] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gh-tools, workspace: acme }
spec:
  type: cli
  image: dop-toolbox
  credential: gh-app
  egress: [github.com]
  tools:
    - { name: read, match: "gh pr view *", tier: R }
    - { name: push, match: "git push origin *", tier: W0 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: gitea-issues, workspace: acme }
spec: { type: gitea, repository: acme/infra, labels: [devops], credential: gitea, coordinator: boss }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: boss, workspace: acme }
spec: { role: coordinator, model: m, instructions: "Route the work.\\nNever change anything." }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: fixer, workspace: acme }
spec: { role: task, model: m, instructions: "Fix red CI.\\nOpen a pull request." }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: reviewer, workspace: acme }
spec:
  role: task
  model: m
  instructions: "Review.\\nOnly read."
  tools: [{ server: gh-tools, allow: [read] }]
  credentials: [gh-app]
`;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-connect-'));
  writeFileSync(join(dir, 'all.yaml'), PROFILE);
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  const templates = loadTemplates();
  const ctx = (): BundleContext => {
    const cat = settings.catalogue;
    const of = <T extends { spec: unknown }>(kind: string) => new Map(cat.ofKind(kind as 'Credential').filter((e) => e.resource && e.status !== 'Invalid').map((e) => [e.name, (e.resource as unknown as T).spec as T['spec']]));
    const agents = new Map(cat.ofKind('Agent').filter((e) => e.resource).map((e) => [e.name, structuredClone(settings.resource('Agent', e.name, e.workspace || undefined).doc) as { spec: Agent['spec'] } & Record<string, unknown>]));
    return { workspace: 'acme', templates, creds: of<Credential>('Credential'), servers: of<ToolServer>('ToolServer'), intakes: of<Intake>('Intake'), sources: of<Source>('Source'), agents, exists: (k, n) => settings.has(k, n) };
  };
  const inForce = (kind: string, name: string) => !!settings.catalogue.entries.find((e) => e.kind === kind && e.name === name && e.status !== 'Invalid' && e.resource);
  return { settings, ctx, inForce };
}

describe('Connect a system: one bundle', () => {
  it('a new GitHub token, its CLI tools at Read for an agent: Credential, ToolServer and grant planned in order', () => {
    const { ctx } = world();
    const plan = planBundle({ system: 'github', newCredential: { connection: 'gh-token' }, tools: { level: 'read', agents: ['fixer'] } }, ctx());
    expect(plan.problems).toEqual({});
    expect(plan.parts.map((p) => `${p.kind}/${p.name}`)).toEqual(['Credential/gh-token', 'ToolServer/github-cli', 'Agent/fixer']);
    const agent = plan.parts[2]!.doc as { spec: Agent['spec'] };
    expect(agent.spec.tools).toEqual([{ server: 'github-cli', allow: ['read', 'clone', 'inspect'] }]);
    expect(agent.spec.credentials).toEqual(['gh-token']);
  });

  it('reuses what is there: the server that signs in with the credential, the intake that reads with it', () => {
    const { ctx } = world();
    const gh = planBundle({ system: 'github', credential: 'gh-app', tools: { level: 'write', agents: ['fixer'] } }, ctx());
    expect(gh.server).toBe('gh-tools');
    expect(gh.parts.map((p) => `${p.kind}/${p.name}`)).toEqual(['Agent/fixer']);
    const gitea = planBundle({ system: 'gitea', credential: 'gitea', reads: {}, tools: { level: 'read', agents: ['reviewer'] } }, ctx());
    expect(gitea.reads).toBe('gitea-issues');
    expect(gitea.parts.map((p) => `${p.kind}/${p.name}`)).toEqual(['ToolServer/gitea', 'Agent/reviewer']);
    // a credential of another system is refused in plain words
    expect(planBundle({ system: 'gitea', credential: 'gh-app', tools: { level: 'read', agents: [] } }, ctx()).problems.credential).toMatch(/does not sign in to Gitea/);
  });

  it('a part that needs approval makes the whole bundle ONE proposal; approving it makes every part, in order', () => {
    const { settings, ctx, inForce } = world();
    const plan = planBundle({ system: 'github', newCredential: { connection: 'gh-token' }, tools: { level: 'read', agents: ['fixer'] } }, ctx());
    const r = settings.saveBundle(plan.parts.map((p) => p.doc), 'anna', 'connect GitHub');
    expect(r.status).toBe('proposed');
    expect(r.items.map((i) => `${i.kind}/${i.name}:${i.status}`)).toEqual(['Credential/gh-token:proposed', 'ToolServer/github-cli:proposed', 'Agent/fixer:proposed']);
    const ps = settings.proposals();
    expect(ps.map((p) => `${p.kind}/${p.name}`)).toEqual(['Agent/fixer']);
    expect((ps[0] as { bundle?: { kind: string; name: string; isNew: boolean }[] }).bundle!.map((m) => `${m.kind}/${m.name}:${m.isNew}`)).toEqual(['Credential/gh-token:true', 'ToolServer/github-cli:true']);
    // nothing is in force while it waits; its parts count as waiting
    expect(inForce('Credential', 'gh-token')).toBe(false);
    expect(inForce('ToolServer', 'github-cli')).toBe(false);
    expect(settings.has('ToolServer', 'github-cli')).toBe(true);
    expect(settings.pendingFor('ToolServer', 'github-cli', 'acme')?.id).toBe(r.id);
    settings.approve(r.id!, 'bob', ['bob', 'platform-lead']);
    expect(inForce('Credential', 'gh-token')).toBe(true);
    expect(inForce('ToolServer', 'github-cli')).toBe(true);
    expect((settings.catalogue.find('Agent', 'fixer', 'acme')!.resource as Agent).spec.tools).toEqual([{ server: 'github-cli', allow: ['read', 'clone', 'inspect'] }]);
    expect(settings.proposals()).toEqual([]);
  });

  it('rejecting the proposal drops the whole bundle', () => {
    const { settings, ctx, inForce } = world();
    const plan = planBundle({ system: 'github', newCredential: { connection: 'gh-token' }, tools: { level: 'read', agents: ['fixer'] } }, ctx());
    const r = settings.saveBundle(plan.parts.map((p) => p.doc), 'anna', 'connect GitHub');
    settings.reject(r.id!, 'bob');
    expect(inForce('Credential', 'gh-token')).toBe(false);
    expect(settings.has('ToolServer', 'github-cli')).toBe(false);
  });

  it('nothing that needs approval: every part in force at once', () => {
    const { settings, ctx, inForce } = world();
    const plan = planBundle({ system: 'github', newCredential: { connection: 'gh-token', name: 'gh-ci' }, tools: { level: 'read', agents: [] } }, ctx());
    const r = settings.saveBundle(plan.parts.map((p) => p.doc), 'anna', 'connect GitHub');
    expect(r.status).toBe('running');
    expect(inForce('Credential', 'gh-ci')).toBe(true);
    expect(inForce('ToolServer', 'github-cli')).toBe(true);
  });
});

describe('where a sign-in is entered', () => {
  it('a system that stores a token takes it in its own step 1; every other provider, and a fixed name, on Something else', () => {
    expect(connectHref()).toBe('#connect');
    expect(connectHref('gitea')).toBe('#connect/gitea?token=gitea');
    expect(connectHref('git')).toBe('#connect/gitlab?token=git');
    expect(connectHref('github', 'gh-bot')).toBe('#connect/other/github/gh-bot');
    expect(connectHref('github-app')).toBe('#connect/other/github-app');
    expect(connectHref('aws')).toBe('#connect/other/aws');
    expect(connectHref('jenkins')).toBe('#connect/other/jenkins');
  });
});

describe('Connection cards', () => {
  it('groups what exists by its sign-in: reads, tools and their agents with the level', () => {
    const { ctx } = world();
    const c = ctx();
    const cards = connectionCards({ creds: c.creds, servers: c.servers, intakes: c.intakes, sources: c.sources, agents: new Map([...c.agents].map(([n, d]) => [n, d.spec])), credState: (n) => (n === 'gitea' ? { state: 'unset', reason: 'never set up' } : undefined) });
    const gh = cards.find((x) => x.credential === 'gh-app')!;
    expect(gh).toMatchObject({ system: 'github', title: 'GitHub', signIn: { how: 'app', state: 'unknown' }, tools: [{ server: 'gh-tools', agents: [{ name: 'reviewer', level: 'read' }] }], holders: ['reviewer'] });
    const gitea = cards.find((x) => x.credential === 'gitea')!;
    expect(gitea).toMatchObject({ system: 'gitea', signIn: { how: 'stored', state: 'unset', from: 'the stored connection gitea' }, reads: [{ kind: 'Intake', name: 'gitea-issues', what: 'tickets', on: true }], tools: [] });
  });

  it('a removal takes the grants and the parts; a credential still used elsewhere is kept', () => {
    const { ctx } = world();
    const c = ctx();
    const cards = connectionCards({ creds: c.creds, servers: c.servers, intakes: c.intakes, sources: c.sources, agents: new Map([...c.agents].map(([n, d]) => [n, d.spec])), credState: () => undefined, refs: (n) => (n === 'gitea' ? ['Playbook deploy'] : []) });
    const gh = removalPlan(cards.find((x) => x.credential === 'gh-app')!, 'all');
    expect(gh).toEqual({ grants: [{ agent: 'reviewer', server: 'gh-tools' }], remove: [{ kind: 'ToolServer', name: 'gh-tools' }, { kind: 'Credential', name: 'gh-app' }] });
    const gitea = removalPlan(cards.find((x) => x.credential === 'gitea')!, 'all');
    expect(gitea.remove).toEqual([{ kind: 'Intake', name: 'gitea-issues' }]);
    expect(gitea.keep).toBe('kept: Playbook deploy still uses it');
    // only the server: the credential stays for what is left
    expect(removalPlan(cards.find((x) => x.credential === 'gh-app')!, [{ kind: 'ToolServer', name: 'gh-tools' }]).remove).toEqual([{ kind: 'ToolServer', name: 'gh-tools' }]);
  });
});

describe('Connections: one card per system', () => {
  const spec = <T,>(x: unknown) => x as T;
  it('groups the sign-ins by their system; stored connections, readers and tool servers without a credential find their system too', () => {
    const { ctx } = world();
    const c = ctx();
    const creds = new Map(c.creds);
    // the live shape (owner 2026-12-28): a GitHub token from the stored connection of the same name
    creds.set('github', spec<Credential['spec']>({ type: 'github-token', source: { store: 'github' } }));
    creds.set('gh-ref', spec<Credential['spec']>({ type: 'github-token', source: { cli: 'gh' } }));
    creds.set('pg', spec<Credential['spec']>({ type: 'postgres-url', source: { store: 'pg' } }));
    const servers = new Map(c.servers);
    servers.set('custom-mcp', spec<ToolServer['spec']>({ type: 'mcp-http', url: 'https://mcp.acme.test/mcp', tools: [{ name: 'search', tier: 'R' }] }));
    servers.set('cluster', spec<ToolServer['spec']>({ type: 'kubernetes', tools: [{ name: 'get', tier: 'R' }] }));
    const intakes = new Map(c.intakes);
    intakes.set('jira-ops', spec<Intake['spec']>({ type: 'jira', site: 'https://acme.atlassian.net', jql: 'project = OPS', labels: ['ops'] } as never));
    const groups = systemGroups({
      creds, servers, intakes, sources: c.sources, agents: new Map([...c.agents].map(([n, d]) => [n, d.spec])),
      credState: (n) => (n === 'gitea' ? { state: 'failing', reason: 'token revoked' } : n === 'github' ? { state: 'ok', reason: 'works' } : undefined),
      connections: [{ name: 'github', provider: 'github', title: 'GitHub' }, { name: 'gitea', provider: 'gitea', title: 'Gitea' }, { name: 'linear', provider: 'linear', title: 'Linear', usedBy: ['Intake linear-ops'] }, { name: 'claude', provider: 'claude', title: 'Claude' }],
      found: [{ via: 'gh', state: 'new' }, { via: 'kubeconfig', state: 'connected', exists: true }],
    });
    const by = (id: string) => groups.find((g) => g.id === id)!;
    // one card per system, never two of the same
    expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
    const gh = by('github');
    expect(gh.signIns.map((x) => x.credential).sort()).toEqual(['gh-app', 'gh-ref', 'github']);
    expect(gh.signIns.find((x) => x.credential === 'github')!.signIn).toMatchObject({ how: 'stored', state: 'ok', connection: 'github' });
    expect(gh.signIns.find((x) => x.credential === 'gh-ref')!.signIn.how).toBe('reference');
    expect(gh.tools.map((t) => t.server)).toEqual(['gh-tools']);
    // the stored connection github is used by the Credential github: not listed again as unused
    expect(gh.stored).toEqual([]);
    expect(gh.found).toBe(1);
    // a failing sign-in makes the system failing, and it comes first
    expect(by('gitea')).toMatchObject({ state: 'failing', reads: [{ kind: 'Intake', name: 'gitea-issues', what: 'tickets', credential: 'gitea' }] });
    expect(groups[0]!.id).toBe('gitea');
    // a stored connection no credential signs in with, that something else uses, is its system's card
    expect(by('linear')).toMatchObject({ known: true, state: 'unknown', stored: [{ name: 'linear', usedBy: ['Intake linear-ops'] }], signIns: [] });
    // one nothing uses is no system's card (All sign-ins → Unused sign-ins)
    expect(groups.find((g) => g.id === 'claude')).toBeUndefined();
    // a reader without a credential lands on the system that reads that type
    expect(by('jira').reads).toEqual([{ kind: 'Intake', name: 'jira-ops', what: 'tickets', on: true, credential: null, state: 'unknown' }]);
    // the cluster dop runs in, and tool servers of no system
    expect(by('kubernetes').signIns[0]).toMatchObject({ credential: null, signIn: { how: 'cluster' } });
    expect(by('tools').tools.map((t) => t.server)).toEqual(['custom-mcp']);
    // a credential of a system dop does not know: its own card, by its type
    expect(by('other-postgres-url').signIns.map((x) => x.credential)).toEqual(['pg']);
  });

  it('a push receiver needs no sign-in: connected while pushes come, a warning when none came for longer than staleAfter', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    const sources = new Map([['infra-alerts', spec<Source['spec']>({ type: 'alertmanager', alertmanager: { receive: true, staleAfter: '3h', exclude: [{ alertname: 'Watchdog' }] } })]]);
    const base = { creds: new Map(), servers: new Map(), intakes: new Map(), sources, agents: new Map(), credState: () => undefined, now };
    const at = (pushedAt: number | undefined) => systemsView({ ...base, readState: (k, n) => (k === 'Source' && n === 'infra-alerts' ? { state: 'ok' as const, ...(pushedAt ? { pushedAt } : {}) } : undefined) }).systems.find((g) => g.id === 'alertmanager')!;
    const fresh = at(now - 2 * 3_600_000);
    expect(fresh).toMatchObject({ state: 'ok', noSignIn: true, signIns: [] });
    expect(fresh.warning).toBeUndefined();
    expect(fresh.reads).toEqual([{ kind: 'Source', name: 'infra-alerts', what: 'alerts', on: true, credential: null, state: 'ok',
      receive: { path: 'api/sources/infra-alerts/alertmanager', staleAfter: '3h', pushedAt: now - 2 * 3_600_000, stale: false } }]);
    // nothing for 4 h: still connected, a warning that names the webhook to check
    const stale = at(now - 4 * 3_600_000);
    expect(stale).toMatchObject({ state: 'warning', noSignIn: true, reads: [{ state: 'stale', receive: { stale: true } }] });
    expect(stale.warning).toMatch(/nothing received for 3h or more \(last 4 h ago\): check the Alertmanager's webhook to \/api\/sources\/infra-alerts\/alertmanager/);
    // never pushed: where to point the webhook
    expect(at(undefined).warning).toMatch(/nothing received yet: point the Alertmanager's webhook at \/api\/sources\/infra-alerts\/alertmanager/);
    // switched off: not "not set up", it exists
    const off = systemsView({ ...base, sources: new Map([['infra-alerts', spec<Source['spec']>({ type: 'alertmanager', enabled: false, alertmanager: { receive: true } } as never)]]) }).systems[0]!;
    expect(off).toMatchObject({ id: 'alertmanager', state: 'unknown', reads: [{ state: 'off' }] });
    // a polled source without a credential that fails is failing, with its reason
    const polled = systemsView({ ...base, sources: new Map([['am', spec<Source['spec']>({ type: 'alertmanager', alertmanager: { url: 'http://am:9093' } })]]), readState: () => ({ state: 'failing', reason: 'connection refused' }) }).systems[0]!;
    expect(polled).toMatchObject({ state: 'failing', warning: 'Source am fails: connection refused' });
    // an Intake whose sign-in is not there yet: not set up, and why
    const jira = systemsView({ ...base, sources: new Map(), intakes: new Map([['ops', spec<Intake['spec']>({ type: 'jira', site: 'https://acme.atlassian.net', jql: 'project = OPS' } as never)]]), readState: () => ({ state: 'unset', reason: 'no jira connection' }) }).systems[0]!;
    expect(jira).toMatchObject({ id: 'jira', state: 'unset', noSignIn: false, warning: 'Intake ops has no sign-in yet: no jira connection' });
  });

  it('tools without a credential (Prometheus over curl, the cluster by its service account) are connected, no sign-in needed', () => {
    const servers = new Map([
      ['prometheus', spec<ToolServer['spec']>({ type: 'cli', image: 'dop-toolbox', tools: [{ name: 'query', match: 'curl -s http://prometheus:9090/api/v1/query*', tier: 'R' }] })],
      ['cluster', spec<ToolServer['spec']>({ type: 'kubernetes', tools: [{ name: 'get', tier: 'R' }] })],
    ]);
    const groups = systemGroups({ creds: new Map(), servers, intakes: new Map(), sources: new Map(), agents: new Map(), credState: () => undefined });
    expect(groups.find((g) => g.id === 'prometheus')).toMatchObject({ state: 'ok', noSignIn: true, tools: [{ server: 'prometheus', credential: null }] });
    expect(groups.find((g) => g.id === 'kubernetes')).toMatchObject({ state: 'ok', noSignIn: true, signIns: [{ credential: null, signIn: { how: 'cluster' } }] });
    // a tool server that names a credential the profile does not have needs a look
    const gh = systemGroups({ creds: new Map([['github', spec<Credential['spec']>({ type: 'github-token', source: { store: 'github' } })]]), servers: new Map([['github-cli', spec<ToolServer['spec']>({ type: 'cli', image: 'dop-toolbox', credential: 'gh-app', tools: [{ name: 'read', match: 'gh pr view *', tier: 'R' }] })]]),
      intakes: new Map(), sources: new Map(), agents: new Map(), credState: () => ({ state: 'ok', reason: 'works' }) }).find((g) => g.id === 'github')!;
    expect(gh).toMatchObject({ state: 'warning', warning: 'ToolServer github-cli signs in with gh-app, which is not a Credential of this profile: its tools cannot sign in' });
  });

  it('a model key is no system: under Models with the ModelConfigs that use it; a sign-in nothing uses is Unused', () => {
    const creds = new Map([
      ['own-llm', spec<Credential['spec']>({ type: 'model-api', source: { store: 'own-llm' } })],
      ['old-llm', spec<Credential['spec']>({ type: 'model-api', source: { store: 'old-llm' } })],
    ]);
    const v = systemsView({
      creds, servers: new Map(), intakes: new Map(), sources: new Map(), agents: new Map(), credState: () => undefined,
      connections: [{ name: 'claude', provider: 'claude', title: 'Claude', route: 'subscription', usedBy: ['the model'] }, { name: 'own-llm', provider: 'model-endpoint', title: 'Own model endpoint' },
        { name: 'old-llm', provider: 'model-endpoint', title: 'Own model endpoint' }, { name: 'jira-old', provider: 'jira', title: 'Jira', usedBy: [] }],
      modelConfigs: new Map([['opus-plan', { model: 'claude-opus-5-5', route: 'subscription' }], ['sonnet-exec', { model: 'claude-sonnet-5-5', route: 'subscription' }], ['local', { model: 'vllm/qwen', route: 'api' }]]),
      modelProviders: new Map([['vllm', { credential: 'own-llm' }]]),
    });
    expect(v.systems).toEqual([]);
    expect(v.models).toEqual([
      { name: 'claude', kind: 'connection', title: 'Claude', connection: 'claude', usedBy: [{ kind: 'ModelConfig', name: 'opus-plan' }, { kind: 'ModelConfig', name: 'sonnet-exec' }] },
      { name: 'own-llm', kind: 'Credential', title: 'model-api', type: 'model-api', connection: 'own-llm', usedBy: [{ kind: 'ModelProvider', name: 'vllm' }] },
    ]);
    expect(v.unused).toEqual([
      { name: 'jira-old', kind: 'connection', title: 'Jira', provider: 'jira', system: 'jira' },
      { name: 'old-llm', kind: 'Credential', title: 'model-api', type: 'model-api' },
    ]);
  });

  it('says how each sign-in gets its value', () => {
    expect(signInHow(spec<Credential['spec']>({ type: 'github-token', source: { store: 'github' } }))).toBe('stored');
    expect(signInHow(spec<Credential['spec']>({ type: 'github-token', source: { cli: 'gh' } }))).toBe('reference');
    expect(signInHow(spec<Credential['spec']>({ type: 'git-https', source: { 'git-credential': 'gitlab.com' } }))).toBe('helper');
    expect(signInHow(spec<Credential['spec']>({ type: 'github-token', source: { file: 'laptop', item: 'gh' } }))).toBe('file');
    expect(signInHow(spec<Credential['spec']>({ type: 'github-app', appId: 1, source: { keychain: 'k' } } as never))).toBe('app');
    expect(signInHow(spec<Credential['spec']>({ type: 'ssh-key', source: { keychain: 'k' } }))).toBe('keychain');
  });
});

describe('the chat asks to connect', () => {
  it('finds the system in the person\'s words, in English and Russian; agent access is the Tools card instead', () => {
    expect(connectAsk('connect GitHub')?.id).toBe('github');
    expect(connectAsk('подключи github')?.id).toBe('github');
    expect(connectAsk('подключи кластер')?.id).toBe('kubernetes');
    expect(connectAsk('please add Jira')?.id).toBe('jira');
    expect(connectAsk('what does GitHub do')).toBeUndefined();
    expect(connectAsk('дай агенту fixer доступ к github')).toBeUndefined();
  });
});
