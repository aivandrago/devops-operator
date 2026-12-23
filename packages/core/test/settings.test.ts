import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, parseResources } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Daemon, Operator, ScriptedModel, Settings, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** The examples plus a source that brings the terraform tool server, so switching it off takes a tool away. */
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-settings-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'sources-extra.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: cost-tools, workspace: acme }
spec:
  type: cost
  endpoint: https://cost.acme.example
  toolServers: [terraform-cli]
`);
  return dir;
}

function world() {
  const dir = folder();
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'Plan: 0 to add, 1 to change, 0 to destroy.', stderr: '', truncated: false, timedOut: false, ms: 2 });
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: () => ({ calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }], text: 'planned' }),
  };
  let op: Operator | undefined;
  const settings = new Settings({
    config, store, workspace: 'acme',
    load: (overrides) => loadCatalogue(dir, { overrides }),
    apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() },
  });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'test' });
  return { dir, store, config, settings, op: op! };
}

describe('Source resources', () => {
  it('a source is read from clusters or an endpoint, with kubeconfig clusters', () => {
    const dir = folder();
    writeFileSync(join(dir, 'bad.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: bad-one, workspace: acme }
spec: { type: skt }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: bad-two, workspace: acme }
spec: { type: subnet, clusters: [aws-prod], toolServers: [nope] }
`);
    const cat = loadCatalogue(dir);
    const err = (n: string) => cat.entries.find((e) => e.name === n)!.errors.join('; ');
    expect(err('bad-one')).toContain('clusters, an endpoint, the own cluster');
    expect(err('bad-two')).toContain('"aws-prod" is not a kubeconfig credential');
    expect(err('bad-two')).toContain('ToolServer "nope" not found');
    expect(parseResources('apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: x }\nspec: { type: vpn, endpoint: "https://x" }', 'x.yaml')[0]!.status).toBe('Invalid');
  });

  it('a config.db version replaces the folder document and keeps its file for relative paths', () => {
    const cat = loadCatalogue(EXAMPLES, { overrides: [{ kind: 'Source', workspace: 'acme', name: 'skt-staging', label: 'config.db (v1)', doc: { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Source', metadata: { name: 'skt-staging', workspace: 'acme' }, spec: { type: 'skt', clusters: ['eks-staging'], enabled: false } } }] });
    expect(cat.ok).toBe(true);
    const e = cat.entries.filter((x) => x.name === 'skt-staging');
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ file: 'sources.yaml', source: 'config.db (v1)' });
    expect(cat.isOff(e[0]!)).toBe(true);
  });
});

describe('Settings → Operators', () => {
  it('lists the workspace Sources and Intakes with what turning them off changes', () => {
    const { settings } = world();
    const l = settings.list();
    expect(l.map((o) => `${o.kind}/${o.name}:${o.enabled ? 'on' : 'off'}`)).toEqual(expect.arrayContaining([
      'Source/skt-staging:on', 'Source/subnet-aws-org:on', 'Source/alert-prom-staging:off', 'Source/cost-tools:on', 'Intake/platform-jira:on', 'Intake/devops-slack:on',
    ]));
    expect(l.find((o) => o.name === 'globex-jira')).toBeUndefined(); // another workspace's
    expect(l.find((o) => o.name === 'skt-staging')!.impact).toContain('kernel findings');
    expect(l.find((o) => o.name === 'cost-tools')!.impact).toContain('Agents lose terraform-cli');
    expect(l.find((o) => o.name === 'devops-slack')!.impact).toContain('Slack asks are no longer read');
  });

  it('off and on again are saves with who and why; nothing in the folder changes', () => {
    const { settings, store, config } = world();
    expect(settings.set('Source', 'skt-staging', false, 'anna', 'not in staging')).toMatchObject({ status: 'running', version: 1 });
    expect(settings.list().find((o) => o.name === 'skt-staging')).toMatchObject({ enabled: false, changed: { version: 1, by: 'anna', why: 'not in staging' } });
    expect(() => settings.set('Source', 'skt-staging', false, 'anna')).toThrow('already off');
    // the same connection was on before: on again needs nobody else
    expect(settings.set('Source', 'skt-staging', true, 'anna')).toMatchObject({ status: 'running', version: 2 });
    expect(config.history('Source', 'acme', 'skt-staging').map((v) => v.status)).toEqual(['superseded', 'running']);
    expect(store.auditRows(0, 1000).filter((r) => r.kind === 'config.saved').map((r) => [r.actor, (r.data as { enabled: boolean }).enabled])).toEqual([['anna', false], ['anna', true]]);
    expect(() => settings.set('Source', 'nope', false, 'anna')).toThrow('no Source "nope"');
  });

  it('a connection that was never on is W1: proposed, approved by a second person only', () => {
    const { settings, store } = world();
    const r = settings.set('Source', 'alert-prom-staging', true, 'anna', 'try alert grades');
    expect(r).toMatchObject({ status: 'proposed', approvers: ['platform-lead'] });
    const id = (r as { id: number }).id;
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')).toMatchObject({ enabled: false, pending: { id, by: 'anna' } });
    expect(() => settings.set('Source', 'alert-prom-staging', true, 'boris')).toThrow('already has a proposal');
    expect(() => settings.approve(id, 'anna', ['anna', 'platform-lead'])).toThrow('a second person');
    expect(() => settings.approve(id, 'boris', ['boris'])).toThrow('may not approve');
    expect(settings.approve(id, 'boris', ['boris', 'platform-lead'])).toMatchObject({ status: 'running' });
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')!.enabled).toBe(true);
    expect(store.auditRows(0, 1000).map((r) => r.kind)).toEqual(expect.arrayContaining(['config.proposed', 'config.approved']));
    // off and on again later is a normal save: this connection was on
    settings.set('Source', 'alert-prom-staging', false, 'anna');
    expect(settings.set('Source', 'alert-prom-staging', true, 'anna').status).toBe('running');
  });

  it('a rejected proposal changes nothing', () => {
    const { settings } = world();
    const { id } = settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    settings.reject(id, 'boris', 'not this quarter');
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')).toMatchObject({ enabled: false });
    expect(settings.list().find((o) => o.name === 'alert-prom-staging')!.pending).toBeUndefined();
  });

  it('agents lose the tools of a source that is off; the step waits and continues when it is on again', async () => {
    const { settings, op, store } = world();
    settings.set('Source', 'cost-tools', false, 'anna', 'cost tools paused');
    op.intake({ key: 'PLAT-31', title: 'Resize', requester: 'dana' });
    const out = await op.run('PLAT-31');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('source cost-tools is off') });
    expect(store.getSteps('PLAT-31').find((s) => s.step === 'plan')!.state).toBe('pending'); // not failed
    expect(op.errors('PLAT-31').steps).toEqual([]);
    expect(settings.list().find((o) => o.name === 'cost-tools')!.waiting).toEqual(['PLAT-31']);
    const r = settings.set('Source', 'cost-tools', true, 'anna');
    expect(r).toMatchObject({ status: 'running', resumed: ['PLAT-31'] });
    expect(store.getTask('PLAT-31')!.state).toBe('Planned');
    expect((await op.run('PLAT-31')).state).toBe('AwaitingApproval'); // the plan step ran with terraform-cli again
  });

  it('the inbox hides Slack asks while the Slack intake is off, and shows why a task waits', async () => {
    const { settings, op, store } = world();
    store.addAsk({ workspace: 'acme', channel: 'C1', thread: '1.1', ts: '1.1', user: 'U1', text: 'is staging down?', groups: [] });
    const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens: new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-t-')), 't.json')) });
    expect(api.inbox().asks).toHaveLength(1);
    settings.set('Intake', 'devops-slack', false, 'anna', 'quiet week');
    expect(api.inbox().asks).toHaveLength(0);
    settings.set('Source', 'cost-tools', false, 'anna');
    op.intake({ key: 'PLAT-32', title: 'Resize', requester: 'dana' });
    await op.run('PLAT-32');
    expect(api.inbox().blocked).toEqual([expect.objectContaining({ task: 'PLAT-32', source: 'cost-tools', retry: false })]);
  });

  it('the daemon does not poll Jira while the Jira intake is off', async () => {
    const { settings, op, store } = world();
    let polls = 0;
    const client = { search: async () => { polls++; return []; } };
    const daemon = new Daemon({ operator: op, store, jira: { client: client as never, poster: {} as never, jql: 'x', source: 'jira:platform-jira', enabled: () => !settings.catalogue.isOff(settings.catalogue.find('Intake', 'platform-jira', 'acme')!) } });
    await daemon.tick();
    settings.set('Intake', 'platform-jira', false, 'anna');
    await daemon.tick();
    expect(polls).toBe(1);
  });
});

describe('Settings → defaults', () => {
  it('a new resource with only its required fields: this profile, defaults listed, saved as written', () => {
    const { settings, config } = world();
    const doc = { kind: 'Intake', metadata: { name: 'issues' }, spec: { type: 'gitea', repository: 'platform/infra', labels: ['devops'] } };
    const c = settings.check({ doc });
    expect(c.errors).toEqual([]);
    expect(c.workspace).toBe('acme');
    expect(c.defaults.map((d) => d.path)).toEqual(['apiVersion', 'metadata.workspace', 'spec.coordinator']);
    expect(c.diff.map((l) => l.text).join('\n')).toContain('coordinator: coordinator');
    const r = settings.save({ doc }, 'anna');
    expect(r.status).toBe('running');
    // the version keeps what was written; the default is filled when it loads
    expect((config.current('Intake', 'acme', 'issues')!.doc.spec as Record<string, unknown>).coordinator).toBeUndefined();
    const res = settings.resource('Intake', 'issues', 'acme');
    expect(res.defaults.map((d) => d.path)).toEqual(['spec.coordinator']);
    expect(res.yaml).toContain('coordinator: coordinator');
    // saving the shown YAML again changes nothing in force
    expect(settings.check({ yaml: res.yaml }).unchanged).toBe(true);
  });

  it('shared on purpose stays shared; an existing shared resource is edited in place', () => {
    const { settings } = world();
    expect(settings.check({ doc: { kind: 'Intake', metadata: { name: 'issues' }, spec: { type: 'gitea', repository: 'o/r', labels: ['x'] } }, shared: true }).workspace).toBeNull();
    const pb = settings.check({ doc: { kind: 'Playbook', metadata: { name: 'p6-terraform-change' }, spec: { title: 'x', steps: [{ id: 'a', do: 'b' }] } } });
    expect(pb.workspace).toBeNull();
    expect(pb.isNew).toBe(false);
  });

  it('a defaulted tier never hides a widening: an agent that gets a write tool is still W1', () => {
    const { settings } = world();
    const r = settings.resource('Agent', 'terraform-specialist');
    const doc = structuredClone(r.doc) as { spec: Record<string, unknown> };
    delete doc.spec.role; // the default is the same role
    (doc.spec.tools as { allow: string[] }[])[0]!.allow.push('apply');
    const c = settings.check({ doc: doc as unknown as Record<string, unknown> });
    expect(c.tier).toBe('W1');
  });
});
