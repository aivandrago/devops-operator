/**
 * Triage offers only the playbooks that fit the ticket's intake; a step ends done only on success; the approval comment
 * names only the channels that exist; an intake's default environment holds also when a task is planned again.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore, type PlanStep } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Broker, Daemon, Operator, ScriptedModel, WorkerPool, makeRedactor,
  type ContainerSpec, type DockerPort, type ExecRequest, type KeyringPort, type Minter, type Script, type SlackThreads, type Tracker, type TriageAnswer, autoOutbox, jargonIn } from '../src/index.js';
import { misfit, offerFor, playbookProviders } from '../src/fit.js';
import { judgeStep } from '../src/step-result.js';
import { playbookLine } from '../src/operator.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea-token
  source: { store: gitea-sandbox }
  repositories: ["owner/*"]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  credential: gitea-sandbox
  tools:
    - { name: ci, tier: R }
    - { name: ci_log, tier: R }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: ci-fixer-gitea, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: agents/prompts/ci-fixer.md
  tools:
    - { server: gitea-sandbox, allow: [ci, ci_log] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: p5-red-ci-gitea, workspace: acme }
spec:
  title: Red CI on Gitea
  agent: ci-fixer-gitea
  inputs: [{ name: repo, required: true }]
  steps:
    - { id: logs, do: "read the failing job's log and find the first real error", tier: R }
    - { id: cause, do: "write the root cause in the ticket", tier: W0, output: { kind: comment } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  credential: gitea-sandbox
  repository: owner/repo
  labels: [devops]
  coordinator: coordinator
`;

function catalogue(o: { autonomy?: 'auto'; intake?: string; jiraEnv?: string } = {}): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fit-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (o.autonomy) {
    const p = join(dir, 'policy.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', `metadata: { name: default }\nspec:\n  autonomy: ${o.autonomy}\n`));
  }
  if (o.jiraEnv) {
    const p = join(dir, 'intake.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('  pollEvery: 60s\n', `  pollEvery: 60s\n  environment: ${o.jiraEnv}\n`));
  }
  writeFileSync(join(dir, 'zz-gitea.yaml'), `${GITEA}${o.intake ?? ''}`);
  return loadCatalogue(dir);
}

const triaged = (playbook: string, over: Partial<TriageAnswer> = {}): TriageAnswer => ({ summary: 'CI is red on main', playbook, environment: 'dev', inputs: [{ name: 'repo', value: 'owner/repo' }], questions: [], tags: [], ...over });
const planned = (req: { schema: object }) => ({ steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'nothing' });

function world(o: { cat?: Catalogue; pick?: string; agent?: Script['agent']; slack?: boolean } = {}) {
  const store = new SqliteStateStore(':memory:');
  const offered: string[][] = [];
  const script: Script = {
    structured: {
      triage: (req) => { offered.push((req.schema as { properties: { playbook: { enum: string[] } } }).properties.playbook.enum); return triaged(o.pick ?? 'p5-red-ci-gitea'); },
      plan: planned,
      report: () => ({ outcome: 'done', summary: 'done', links: [] }),
    },
    ...(o.agent ? { agent: o.agent } : {}),
  };
  const cat = o.cat ?? catalogue({ autonomy: 'auto' });
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
  return { store, op, offered, cat };
}

describe('triage offers only the playbooks that fit the ticket', () => {
  it('a playbook\'s providers come from spec.providers, else from its agent\'s tools and credentials', () => {
    const cat = catalogue();
    expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
    expect(playbookProviders(cat, 'acme', 'p5-red-ci')).toEqual({ providers: ['github'], declared: false });
    expect(playbookProviders(cat, 'acme', 'p5-red-ci-gitea')).toEqual({ providers: ['gitea'], declared: false });
    expect(playbookProviders(cat, 'acme', 'p0-unknown')).toEqual({ providers: [], declared: true });
    expect(misfit('gitea', ['github'])).toBe('GitHub tools, ticket from Gitea');
    expect(misfit('gitea', ['github', 'gitea'])).toBeUndefined();
    expect(misfit('jira', ['github'])).toBeUndefined();          // a Jira ticket may be about any code host
    expect(misfit('jira', ['linear'])).toBe('Linear tools, ticket from Jira');
    expect(misfit(undefined, ['github'])).toBeUndefined();       // Slack, the CLI: no provider, every playbook
  });

  it('a Gitea ticket is not offered the GitHub playbook; the task page says what was left out and why', async () => {
    const w = world();
    w.op.intake({ key: 'owner/repo#3', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#3');
    expect(w.offered[0]).toContain('p5-red-ci-gitea');
    expect(w.offered[0]).toContain('p0-unknown');               // provider-neutral: always offered
    expect(w.offered[0]).not.toContain('p5-red-ci');
    expect(w.offered[0]).not.toContain('p6-terraform-change');
    expect(w.store.getTask('owner/repo#3')!.playbook).toBe('p5-red-ci-gitea');
    const row = w.store.auditOf(['triage.offered'], { task: 'owner/repo#3' })[0]!.data as { text: string; leftOut: { playbook: string; why: string }[]; intake: object };
    expect(row.intake).toEqual({ name: 'gitea-sandbox', type: 'gitea', provider: 'gitea' });
    expect(row.leftOut).toContainEqual({ playbook: 'p5-red-ci', why: 'GitHub tools, ticket from Gitea' });
    expect(row.text).toMatch(/^Offered: .*p5-red-ci-gitea.*; left out: .*p5-red-ci \(GitHub tools, ticket from Gitea\)/);
    const api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.cat, workspace: 'acme', tokens: new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-fit-t-')), 't.json')) });
    expect(api.taskView('owner/repo#3').offered).toBe(row.text);
  });

  it('a Jira ticket is offered the GitHub playbooks as before', async () => {
    const w = world({ pick: 'p5-red-ci' });
    w.op.intake({ key: 'PLAT-1', title: 'CI is red' }, 'jira:platform-jira');
    await w.op.triage('PLAT-1');
    expect(w.offered[0]).toEqual(expect.arrayContaining(['p5-red-ci', 'p5-red-ci-gitea', 'p0-unknown', 'none']));
    expect(w.store.getTask('PLAT-1')).toMatchObject({ state: 'Triaged', playbook: 'p5-red-ci' });
  });

  it('a playbook the model returns that was not offered never runs: the task waits for a person', async () => {
    const w = world({ pick: 'p5-red-ci' });
    w.op.intake({ key: 'owner/repo#4', title: 'CI is red' }, 'gitea:gitea-sandbox');
    const out = await w.op.run('owner/repo#4');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('triage chose playbook "p5-red-ci", which was not offered') });
    expect(w.store.getTask('owner/repo#4')).toMatchObject({ state: 'Blocked' });
    expect(w.store.getTask('owner/repo#4')!.playbook).toBeUndefined();
    expect(w.store.getPlan('owner/repo#4')).toBeUndefined();
    expect(w.store.auditOf(['triage.refused'], { task: 'owner/repo#4' })[0]!.data).toMatchObject({ playbook: 'p5-red-ci' });
  });

  it('Retry of a task that blocked before a plan triages it again, with the playbooks there are now', async () => {
    const o: { pick?: string } = { pick: 'p5-red-ci' };
    const w = world(o);
    w.op.intake({ key: 'owner/repo#9', title: 'CI is red' }, 'gitea:gitea-sandbox');
    expect(await w.op.run('owner/repo#9')).toMatchObject({ state: 'Blocked' });
    o.pick = 'p5-red-ci-gitea';                     // a person fixed what was offered (pinned a playbook): Retry
    await w.op.retry('owner/repo#9', 'ann');
    expect(w.store.getTask('owner/repo#9')!.playbook).toBe('p5-red-ci-gitea');
    expect(w.store.getPlan('owner/repo#9')).toBeDefined();
    expect(w.store.auditOf(['task.retriage'], { task: 'owner/repo#9' })).toHaveLength(1);
    expect(w.offered).toHaveLength(2);
  });

  it('triage sees each playbook\'s inputs, so it fills them under their own names', () => {
    expect(playbookLine('p6', { title: 'Terraform change', agent: 'a', steps: [], inputs: [{ name: 'repo', required: true }, { name: 'change', required: true, about: 'what to change, in words' }, { name: 'size', oneOf: ['s', 'm'] }] } as never))
      .toBe('p6 (Terraform change; inputs: repo (required), change (required): what to change, in words, size one of s|m)');
    expect(playbookLine('p0', { title: 'Plain', agent: 'a', steps: [] } as never)).toBe('p0 (Plain)');
  });

  it('Intake spec.playbooks pins the list; unknown names are refused when the catalogue loads', async () => {
    const cat = catalogue({ autonomy: 'auto', intake: '  playbooks: [p5-red-ci-gitea]\n' });
    expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
    const w = world({ cat });
    w.op.intake({ key: 'owner/repo#5', title: 'CI is red' }, 'gitea:gitea-sandbox');
    await w.op.triage('owner/repo#5');
    // the built-in fallbacks (SPEC §7.3) come after the pinned list: read first, only when the pinned one does not fit
    expect(w.offered[0]).toEqual(['p5-red-ci-gitea', 'answer', 'investigate', 'none']);
    const text = (w.store.auditOf(['triage.offered'], { task: 'owner/repo#5' })[0]!.data as { text: string }).text;
    expect(text).toMatch(/^Offered \(pinned by Intake gitea-sandbox\): p5-red-ci-gitea; left out: /);
    // pinned wins over the fit: a person chose it
    expect(offerFor(catalogue({ intake: '  playbooks: [p5-red-ci]\n' }), 'acme', ['p5-red-ci', 'p0-unknown'], { name: 'gitea-sandbox', spec: { type: 'gitea', coordinator: 'coordinator', playbooks: ['p5-red-ci'] } }).offered).toEqual(['p5-red-ci']);
    const bad = catalogue({ intake: '  playbooks: [p5-red-ci-gitea, nope]\n' });
    expect(bad.invalid.find((e) => e.kind === 'Intake' && e.name === 'gitea-sandbox')?.errors).toEqual(['spec.playbooks: Playbook "nope" not found in workspace acme or shared']);
  });
});

// ---------------------------------------------------------------- step outcome
class FakeDocker implements DockerPort {
  containers = new Map<string, ContainerSpec>();
  execs: ExecRequest[] = [];
  private n = 0;
  async create(spec: ContainerSpec) { const id = `c${++this.n}`; this.containers.set(id, spec); return id; }
  async start() {}
  async exec(_id: string, req: ExecRequest) { this.execs.push(req); return { code: 0, stdout: Buffer.from('Plan: 0 to add, 1 to change'), stderr: Buffer.alloc(0) }; }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) { return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).map(([id, c]) => ({ id, labels: c.labels })); }
  async inspect() { return undefined; }
}

/** p6 in dry-run with workers and a broker whose GitHub minter fails, as without a keyring bridge. */
function brokenCredentials() {
  const store = new SqliteStateStore(':memory:');
  const keyring: KeyringPort = { async get() { return 'root'; } };
  let ghWorks = false;
  const aws: Minter = { type: 'aws-sts', async mint(ctx) { return { env: { AWS_ACCESS_KEY_ID: 'ASI\x41TASK000000000001' }, secrets: [], expiresAt: ctx.now() + 3_600_000 }; } };
  const gh: Minter = { type: 'github-app', async mint(ctx) { if (!ghWorks) throw new Error('no keyring bridge'); return { env: { GH_TOKEN: 'ghs_x' }, secrets: [], expiresAt: ctx.now() + 3_600_000 }; } };
  const cat = loadCatalogue(EXAMPLES);
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring, minters: [aws, gh], redact: makeRedactor(), now: () => Date.now() });
  const docker = new FakeDocker();
  const model = new ScriptedModel({
    structured: { triage: () => triaged('p6-terraform-change', { environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }] }), plan: planned, report: () => ({ outcome: 'done', summary: 'ok', links: [] }) },
    // the agent says it is done, as in the live run, though nothing worked
    agent: (req) => (req.prompt.includes('Plan step plan')
      ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }, { tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }], text: 'I could not run the plan', outcome: 'done' }
      : { calls: [], text: 'ok' }),
  });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't', broker, workers: new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }) });
  return { store, op, cat, docker, fix: () => { ghWorks = true; } };
}

describe('a step ends done only on success', () => {
  it('every command refused because credentials could not be minted: the step blocks, the task stops there, Retry after the fix', async () => {
    const w = brokenCredentials();
    w.op.intake({ key: 'PLAT-9', title: 'Resize', requester: 'dana' }, 'jira:platform-jira');
    const out = await w.op.run('PLAT-9');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('step plan blocked: every tool call of this step was refused or failed (2); credentials could not be minted 2 time(s)') });
    expect(out.state === 'Blocked' && out.reason).toContain('could not be prepared');
    const steps = () => Object.fromEntries(w.store.getSteps('PLAT-9').map((s) => [s.step, s.state]));
    expect(steps()).toEqual({ branch: 'skipped', plan: 'failed', pr: 'pending', apply: 'pending' });   // never on to the next step
    expect(w.store.auditOf(['approval.requested'], { task: 'PLAT-9' })).toEqual([]);
    expect(w.docker.execs.filter((e) => e.stdin === undefined)).toEqual([]);                          // nothing ran
    expect(w.store.auditOf(['step.blocked'], { task: 'PLAT-9' })[0]!.data).toMatchObject({ step: 'plan', outcome: 'blocked', by: 'core' });

    const api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.cat, workspace: 'acme', tokens: new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-fit-t-')), 't.json')) });
    expect(api.inbox().blocked).toEqual([expect.objectContaining({ task: 'PLAT-9', step: 'plan', outcome: 'blocked', retry: true, reason: expect.stringContaining('every tool call') })]);
    expect(w.op.errors('PLAT-9').steps[0]).toMatchObject({ step: 'plan', reason: expect.stringContaining('blocked: every tool call') });

    w.fix();
    expect(await w.op.retry('PLAT-9', 'platform-lead')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(steps()).toMatchObject({ plan: 'done', pr: 'skipped', apply: 'awaiting-approval' });
  });

  it('the agent reports blocked: the task stops in Blocked with its reason, and the ticket is told', async () => {
    const w = world({ agent: (req) => (req.prompt.includes('Plan step logs') ? { calls: [], text: 'I could not read the logs', outcome: 'blocked', reason: "couldn't read the logs: credentials could not be prepared" } : { calls: [], text: 'ok' }) });
    w.op.intake({ key: 'owner/repo#6', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    expect(await w.op.run('owner/repo#6')).toMatchObject({ state: 'Blocked', reason: "step logs blocked: couldn't read the logs: credentials could not be prepared" });
    expect(Object.fromEntries(w.store.getSteps('owner/repo#6').map((s) => [s.step, s.state]))).toEqual({ logs: 'failed', cause: 'pending' });
    const posted: string[] = [];
    const t: Tracker = { source: 'gitea:gitea-sandbox', name: 'Gitea', poll: async () => [], comment: async (_k, _o, text) => { posted.push(text); return 'posted'; }, transition: async () => 'moved' };
    await new Daemon({ operator: w.op, store: w.store, trackers: [t], outbox: autoOutbox(w.store) }).flush();
    expect(posted).toEqual([expect.stringMatching(/^We ran into a problem: couldn't read the logs: credentials could not be prepared\n\nWe've paused here rather than carry on\. Once it's sorted out, we'll pick it up again\.$/)]);
  });

  it('an agent that reports no outcome does not pass as done', async () => {
    const w = world({ agent: () => ({ calls: [], text: 'looked around', outcome: 'none' }) });
    w.op.intake({ key: 'owner/repo#7', title: 'CI is red' }, 'gitea:gitea-sandbox');
    expect(await w.op.run('owner/repo#7')).toMatchObject({ state: 'Blocked', reason: 'step logs blocked: the agent ended the step without reporting its outcome (step_result)' });
  });

  it('a required output (expects) must be there: a posted comment, a pull request URL', () => {
    const r = makeRedactor();
    const step = (expects: PlanStep['expects']): PlanStep => ({ id: 's', do: 'x', tier: 'W0', expects });
    const done = { outcome: 'done' as const, reason: 'posted' };
    expect(judgeStep(step('comment'), done, [{ tool: 'run', ok: true, command: 'gh run view 1', urls: [] }], [], 0, r)).toMatchObject({ outcome: 'blocked', reason: expect.stringContaining('no comment was posted'), by: 'core' });
    expect(judgeStep(step('comment'), done, [{ tool: 'mcp_add_comment', ok: true, urls: [] }], [], 0, r)).toMatchObject({ outcome: 'done' });
    expect(judgeStep(step('comment'), done, [{ tool: 'run', ok: true, command: 'gh issue comment 3 --body x', urls: [] }], [], 0, r).outcome).toBe('done');
    expect(judgeStep(step('pull-request'), done, [{ tool: 'run', ok: true, command: 'gh pr create', urls: ['https://github.com/acme/x/pull/7'] }], [], 0, r).outcome).toBe('done');
    expect(judgeStep(step('pull-request'), done, [{ tool: 'run', ok: false, command: 'gh pr create', urls: ['https://github.com/acme/x/pull/7'], error: 'exit 1' }, { tool: 'run', ok: true, urls: [] }], [], 0, r)).toMatchObject({ outcome: 'blocked', reason: expect.stringContaining('no pull request URL') });
    // gate refusals count as failed calls; the agent's own failed wins over core's view
    expect(judgeStep(step(undefined), done, [], [{ tool: 'run', reason: 'not allowed' }], 0, r)).toMatchObject({ outcome: 'blocked', reason: expect.stringContaining('(1); last: not allowed') });
    expect(judgeStep(step(undefined), { outcome: 'failed', reason: 'tests fail' }, [], [], 0, r)).toEqual({ outcome: 'failed', reason: 'tests fail', by: 'agent' });
  });

  it('expects goes only on an agent step without an output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-fit-x-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    writeFileSync(join(dir, 'zz.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: px, workspace: acme }
spec:
  title: x
  agent: ci-fixer
  steps:
    - { id: a, do: "comment", tier: W0, expects: comment }
    - { id: b, do: "comment", tier: W0, expects: comment, output: { kind: comment } }
`);
    expect(loadCatalogue(dir).invalid.find((e) => e.name === 'px')?.errors).toEqual(['spec.steps[1] (b): expects is for an agent step without an output; core writes an output, a run or a change itself']);
  });
});

describe('the approval notice on the ticket (SPEC §7.2)', () => {
  async function comments(outbox: 'default' | 'auto', slack = false) {
    const store = new SqliteStateStore(':memory:');
    const model = new ScriptedModel({ structured: { triage: () => triaged('p6-terraform-change', { environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }] }), plan: planned, report: () => ({ outcome: 'done', summary: 'ok', links: [] }) } });
    const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model, workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
    op.intake({ key: 'PLAT-2', title: 'Resize' }, 'jira:platform-jira');
    await op.run('PLAT-2');
    const posted: string[] = [];
    const cards: string[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (_k, _o, text) => { posted.push(text); return 'posted'; }, transition: async () => 'moved' };
    const threads = { askApproval: async (c: { key: string }) => { cards.push(c.key); return 'posted'; }, reply: async () => 'posted' } as unknown as SlackThreads;
    await new Daemon({ operator: op, store, ...(outbox === 'auto' ? { outbox: autoOutbox(store) } : {}), trackers: [t], taskLink: (k) => `https://ops.example.com/#task/${k}`, ...(slack ? { slack: { threads } } : {}) }).flush();
    return { posted, cards, store };
  }
  it('by default nothing goes to the ticket: the dashboard shows approvals; the Slack approval card (the buttons) stays', async () => {
    const r = await comments('default', true);
    expect(r.posted).toEqual([]);
    expect(r.store.listOutbox({ task: 'PLAT-2' }).filter((d) => d.kind === 'approval')).toEqual([]);
    expect(r.cards).toEqual(['PLAT-2']);
  });
  it('notifyApprovals auto: in plain words (no tier, no step id, no role id), with the link to the task', async () => {
    const note = (await comments('auto')).posted.find((x) => x.includes('go-ahead'))!;
    expect(note).toBeDefined();
    expect(jargonIn(note)).toEqual([]);
    expect(note).not.toMatch(/W[01]|@|step|tier/i);
    expect(note).toContain('https://ops.example.com/#task/PLAT-2');
  });
});

describe('an intake\'s default environment holds when a task is planned again', () => {
  const answer = (env = 'unknown'): Script => ({
    structured: { triage: () => triaged('p0-unknown', { environment: env, inputs: [] }), plan: planned, report: () => ({ outcome: 'done', summary: 'ok', links: [] }) },
    agent: (req) => (req.prompt.includes('Plan step read') ? { calls: [], text: 'read' } : { calls: [{ tool: 'ticket_comment', input: { text: 'q' } }], text: 'ok' }),
  });

  it('planning a triaged task without an environment takes the default the intake has now', async () => {
    const store = new SqliteStateStore(':memory:');
    const op = new Operator({ store, catalogue: catalogue(), model: new ScriptedModel(answer()), workspace: 'acme', owner: 't' });
    op.intake({ key: 'PLAT-3', title: 'the VPN drops' }, 'jira:platform-jira');
    await op.triage('PLAT-3');
    expect(store.getTask('PLAT-3')!.env).toBeUndefined();
    op.reload(catalogue({ jiraEnv: 'staging' }));
    await op.plan('PLAT-3');
    expect(store.getTask('PLAT-3')!.env).toBe('staging');
    expect(store.auditOf(['task.environment'], { task: 'PLAT-3' }).map((r) => r.data)).toEqual([{ environment: 'staging', why: 'from the intake default (Intake platform-jira): the ticket names no environment' }]);
  });

  it('a retried task without an environment takes it too; one that has an environment keeps it', async () => {
    const store = new SqliteStateStore(':memory:');
    let blocked = true;
    const model = new ScriptedModel({ ...answer(), agent: (req) => (req.prompt.includes('Plan step read') ? (blocked ? { calls: [], text: 'x', outcome: 'blocked', reason: 'cannot read' } : { calls: [], text: 'read' }) : { calls: [{ tool: 'ticket_comment', input: { text: 'q' } }], text: 'ok' }) });
    const op = new Operator({ store, catalogue: catalogue(), model, workspace: 'acme', owner: 't' });
    op.intake({ key: 'PLAT-4', title: 'the VPN drops' }, 'jira:platform-jira');
    expect(await op.run('PLAT-4')).toMatchObject({ state: 'Blocked', reason: 'step read blocked: cannot read' });
    expect(store.getTask('PLAT-4')!.env).toBeUndefined();
    op.reload(catalogue({ jiraEnv: 'staging' }));
    blocked = false;
    await op.retry('PLAT-4', 'platform-lead');
    expect(store.getTask('PLAT-4')!.env).toBe('staging');

    // named by the ticket: never replaced
    const s2 = new SqliteStateStore(':memory:');
    const op2 = new Operator({ store: s2, catalogue: catalogue({ jiraEnv: 'staging' }), model: new ScriptedModel(answer('prod')), workspace: 'acme', owner: 't' });
    op2.intake({ key: 'PLAT-5', title: 'x' }, 'jira:platform-jira');
    await op2.triage('PLAT-5');
    await op2.plan('PLAT-5');
    expect(s2.getTask('PLAT-5')!.env).toBe('prod');
    expect(s2.auditOf(['task.environment'], { task: 'PLAT-5' })).toEqual([]);
  });
});
