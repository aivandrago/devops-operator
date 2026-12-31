import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { Daemon, FailureAnalyzer, Operator, ScriptedModel, WorkerPool, expiryFollowUps, type OperatorOptions, type Runner, type ScriptedCall, type Tracker, type TriageAnswer, autoOutbox } from '../src/index.js';
import { ShellDocker, repoArchive } from './shell-docker.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-17T10:00:00Z');

/** The examples, with the default policy's autonomy changed and resources added (a copy in a temporary folder). */
function catalogue(o: { autonomy?: 'auto'; extra?: string; files?: Record<string, string> } = {}): Catalogue {
  if (!o.autonomy && !o.extra && !o.files) return loadCatalogue(EXAMPLES);
  const dir = mkdtempSync(join(tmpdir(), 'dop-playbooks-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (o.autonomy) {
    const p = join(dir, 'policy.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('spec:\n  environments:', `spec:\n  autonomy: ${o.autonomy}\n  environments:`));
  }
  if (o.extra) writeFileSync(join(dir, 'agents/zz-extra.yaml'), o.extra);
  for (const [p, text] of Object.entries(o.files ?? {})) writeFileSync(join(dir, p), text);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
  return cat;
}

/** A Git host API that answers what core writes and records every request. */
function fakeHost(routes: Record<string, (body: any) => [number, unknown]>) {
  const calls: { method: string; path: string; body?: any; auth?: string }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname + u.search, body, auth: (init.headers as Record<string, string>).Authorization });
    expect(init.redirect).toBe('manual');
    const hit = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`];
    if (!hit) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const [status, json] = hit(body);
    return new Response(status === 204 ? null : JSON.stringify(json), { status });
  };
  return { calls, fetch, writes: () => calls.filter((c) => c.method !== 'GET') };
}

/** What a tracker got: the comments core posted on the ticket. */
function tracker(): Tracker & { posted: { key: string; text: string }[] } {
  const posted: { key: string; text: string }[] = [];
  return { source: 'jira', name: 'Jira', posted, poll: async () => [], comment: async (key, _once, text) => { posted.push({ key, text }); return 'posted'; }, transition: async () => 'moved' };
}

interface Drive {
  playbook: string;
  inputs: TriageAnswer['inputs'];
  title: string;
  /** The tool calls the task agent makes in each step. */
  steps?: Record<string, ScriptedCall[] | ((prompt: string) => ScriptedCall[])>;
  cat?: Catalogue;
  runner?: Runner;
  extra?: Partial<OperatorOptions>;
}

/** One playbook driven with a scripted model from intake as far as it goes: the coordinator triages and plans, the agent calls the tools given per step. */
async function drive(d: Drive) {
  const store = memState();
  const prompts: Record<string, string> = {};
  const systems: Record<string, string> = {};
  const offered: Record<string, string[]> = {};
  const denied: Record<string, { tool: string; reason: string }[]> = {};
  /** What the agent's tools answered in each step (the scripted model joins their texts). */
  const results: Record<string, string> = {};
  const runner: Runner = d.runner ?? (async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }));
  const model = new ScriptedModel({
    structured: {
      triage: (req) => {
        systems.triage = req.system ?? '';
        return { summary: d.title, playbook: d.playbook, environment: 'staging', inputs: d.inputs, questions: [], tags: [d.playbook] };
      },
      plan: (req) => ({
        steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: `detail for ${id}` })),
        risks: [], rollback: 'as in the playbook',
      }),
      report: () => ({ outcome: 'done', summary: `${d.playbook} finished`, links: [] }),
    },
    agent: (req) => {
      if (req.role === 'verify') return { calls: [], text: 'PASS\nchecked' };
      const step = /^Plan step (\S+) \(/.exec(req.prompt)?.[1] ?? req.role;
      prompts[step] = req.prompt;
      offered[step] = req.tools.map((t) => t.name);
      systems[req.role ?? 'agent'] = req.system ?? '';
      const calls = d.steps?.[step];
      return { calls: typeof calls === 'function' ? calls(req.prompt) : calls ?? [], text: `step ${step} finished` };
    },
    costUsd: 0.01,
  });
  // the scripted model drops what the gate refused; keep it for the assertions
  const agent = model.agent.bind(model);
  model.agent = async (req) => {
    const r = await agent(req);
    const step = /^Plan step (\S+) \(/.exec(req.prompt)?.[1] ?? req.role;
    denied[step] = r.denied;
    results[step] = r.text;
    return r;
  };
  const cat = d.cat ?? catalogue();
  expect(cat.ok).toBe(true);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 'test', now: () => NOW, ...d.extra });
  op.intake({ key: 'PLAT-1', title: d.title, requester: 'dana' });
  const first = await op.run('PLAT-1');
  const steps = () => Object.fromEntries(store.getSteps('PLAT-1').map((s) => [s.step, s.state]));
  const audit = (kind: string) => store.auditOf([kind], { task: 'PLAT-1' }).map((r) => r.data as Record<string, any>);
  return { store, op, first, steps, audit, prompts, systems, offered, denied, results, agent: (cat.ofKind('Playbook').find((e) => e.name === d.playbook)!.resource!.spec as { agent: string }).agent };
}

const LOG = [
  'npm ci',
  'npm ERR! code ERESOLVE',
  'npm ERR! ERESOLVE could not resolve',
  'npm ERR! peer react@"^18" from react-dom@18.3.1',
  'npm ERR! Found: react@19.0.0 (bumped in 3f2a91c "deps: react 19")',
  'Error: Process completed with exit code 1.',
].join('\n');

const P5_STEPS = (repo: string): Record<string, ScriptedCall[]> => ({
  logs: [{ tool: 'run', input: { server: 'github-cli', command: `gh run view 4711 -R ${repo} --log-failed` } }],
  cause: [{ tool: 'ticket_comment', input: { text: 'Root cause: `npm ci` fails with ERESOLVE.\n\n```\nnpm ERR! peer react@"^18" from react-dom@18.3.1\nnpm ERR! Found: react@19.0.0\n```\n\nCommit 3f2a91c bumped react to 19, react-dom stayed on 18. Fix: bump react-dom to 19 in package.json.' } }],
  fix: [
    { tool: 'stage_file', input: { path: 'package.json', content: '{\n  "dependencies": { "react": "19.0.0", "react-dom": "19.0.0" }\n}\n' } },
    { tool: 'open_pull_request', input: { base: 'main', branch: 'fix/PLAT-1-react-dom-19', title: 'Bump react-dom to 19 to match react', body: 'npm ci failed with ERESOLVE since 3f2a91c (react 19, react-dom 18). PLAT-1' } },
    // never merged by the agent: not even offered
    { tool: 'run', input: { server: 'github-cli', command: 'gh pr merge 7 -R acme/platform-api --squash' } },
  ],
});

describe('P5 red CI', () => {
  it('dry-run: reads the failing log, drafts the root cause and plans the fix PR; nothing is written', async () => {
    const ran: string[][] = [];
    const gh = fakeHost({});
    const r = await drive({
      playbook: 'p5-red-ci', title: 'CI is red on main', inputs: [{ name: 'repo', value: 'acme/platform-api' }, { name: 'run', value: '4711' }], steps: P5_STEPS('acme/platform-api'),
      runner: async (argv) => { ran.push(argv); return { code: 0, signal: null, stdout: LOG, stderr: '', truncated: false, timedOut: false, ms: 1 }; },
      extra: { vcs: { fetch: gh.fetch, github: async () => 'ghs_never' } },
    });
    expect(r.agent).toBe('ci-fixer');
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.steps()).toEqual({ logs: 'done', cause: 'skipped', fix: 'skipped', checks: 'done' });
    expect(ran).toEqual([['gh', 'run', 'view', '4711', '-R', 'acme/platform-api', '--log-failed']]);
    // the cause step sees what the logs step found; it drafts, core shows
    expect(r.prompts.cause).toContain('logs (R) done');
    expect(r.prompts.cause).toContain('ticket_comment');
    expect(r.prompts.cause).toContain('dry run');
    expect(r.offered.cause).toContain('ticket_comment');
    const [comment] = r.audit('ticket.draft');
    expect(comment).toMatchObject({ step: 'cause' });
    expect(comment!.text).toContain('npm ERR! Found: react@19.0.0');
    expect(r.audit('ticket.note')).toEqual([]);
    const [pr] = r.audit('pr.planned');
    expect(pr).toMatchObject({ step: 'fix', host: 'github', repo: 'acme/platform-api', base: 'main', branch: 'fix/PLAT-1-react-dom-19', title: 'Bump react-dom to 19 to match react', files: [{ path: 'package.json', lines: 4 }] });
    expect(pr!.body).toContain('PLAT-1');
    expect(r.prompts.checks).toContain('pull request acme/platform-api fix/PLAT-1-react-dom-19 → main');
    // the merge was refused by the gate; no request reached GitHub
    expect(r.denied.fix?.map((x) => x.tool)).toEqual(['run']);
    expect(r.denied.fix?.[0]?.reason).toContain('merge');
    expect(gh.calls).toEqual([]);
    expect(r.audit('pr.opened')).toEqual([]);
    // no step of P5 waits for a person: nothing above W0
    expect(r.audit('approval.requested')).toEqual([]);
  });

  it('auto: the root cause goes into the ticket, core opens the fix PR on a new branch; never merges', async () => {
    const gh = fakeHost({
      'GET /repos/acme/platform-api': () => [200, { default_branch: 'main' }],
      'GET /repos/acme/platform-api/git/ref/heads/main': () => [200, { object: { sha: 'c0ffee' } }],
      'POST /repos/acme/platform-api/git/refs': () => [201, {}],
      'PUT /repos/acme/platform-api/contents/package.json': () => [201, {}],
      'GET /repos/acme/platform-api/pulls': () => [200, []],
      'POST /repos/acme/platform-api/pulls': () => [201, { number: 7, html_url: 'https://github.com/acme/platform-api/pull/7' }],
    });
    const tokens: string[] = [];
    const r = await drive({
      playbook: 'p5-red-ci', title: 'CI is red on main', inputs: [{ name: 'repo', value: 'acme/platform-api' }], steps: P5_STEPS('acme/platform-api'), cat: catalogue({ autonomy: 'auto' }),
      runner: async () => ({ code: 0, signal: null, stdout: LOG, stderr: '', truncated: false, timedOut: false, ms: 1 }),
      extra: { vcs: { fetch: gh.fetch, github: async (cred, task, step) => { tokens.push(`${cred} ${task} ${step}`); return 'ghs_test'; } } },
    });
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.steps()).toEqual({ logs: 'done', cause: 'done', fix: 'done', checks: 'done' });
    expect(tokens).toEqual(['gh-app PLAT-1 fix']);
    expect(gh.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /repos/acme/platform-api/git/refs',
      'PUT /repos/acme/platform-api/contents/package.json',
      'POST /repos/acme/platform-api/pulls',
    ]);
    expect(gh.writes()[0]!.body).toEqual({ ref: 'refs/heads/fix/PLAT-1-react-dom-19', sha: 'c0ffee' });
    expect(gh.writes()[1]!.body).toMatchObject({ branch: 'fix/PLAT-1-react-dom-19' });
    expect(Buffer.from(gh.writes()[1]!.body.content, 'base64').toString()).toContain('"react-dom": "19.0.0"');
    expect(gh.writes()[2]!.body).toMatchObject({ head: 'fix/PLAT-1-react-dom-19', base: 'main' });
    expect(gh.calls.every((c) => c.auth === 'Bearer ghs_test')).toBe(true);
    expect(gh.calls.some((c) => c.path.includes('merge'))).toBe(false);
    expect(r.audit('pr.opened')[0]).toMatchObject({ url: 'https://github.com/acme/platform-api/pull/7', number: 7 });
    expect(r.prompts.checks).toContain('https://github.com/acme/platform-api/pull/7');
    // the outbox: the daemon posts the root cause, then the report
    const t = tracker();
    await new Daemon({ operator: r.op, store: r.store, trackers: [t], outbox: autoOutbox(r.store) }).flush();
    expect(t.posted.map((x) => x.text)[0]).toContain('Root cause: `npm ci` fails with ERESOLVE.');
    expect(t.posted).toHaveLength(2);
  });

  it('an empty draft blocks the step instead of opening an empty PR; a repository outside the ticket is refused', async () => {
    const r = await drive({
      playbook: 'p5-red-ci', title: 'CI is red', inputs: [{ name: 'repo', value: 'acme/platform-api' }],
      steps: { cause: [{ tool: 'ticket_comment', input: { text: 'cause' } }], fix: [{ tool: 'stage_file', input: { repo: 'acme/infra-live', path: 'a.txt', content: 'x' } }, { tool: 'stage_file', input: { path: '.env', content: 'x' } }] },
    });
    expect(r.first).toMatchObject({ state: 'Blocked' });
    expect(r.steps()).toMatchObject({ fix: 'failed' });
    expect(r.audit('output.failed')[0]).toMatchObject({ step: 'fix', reason: 'no pull request was drafted (open_pull_request)' });
    const outside = await drive({ playbook: 'p5-red-ci', title: 'CI is red', inputs: [{ name: 'repo', value: 'acme/payroll' }], steps: { cause: [{ tool: 'ticket_comment', input: { text: 'cause' } }] } });
    expect(outside.first).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('acme/payroll is not in the repositories of credential gh-app') });
  });
});

describe('no change needed (step_result noChange, owner 2026-12-30; repro MCP-5-r1)', () => {
  const NONE = { tool: 'step_result', input: { outcome: 'done', reason: 'The branch is main already: nothing to change.', noChange: 'yes' } };
  it('the PR step that finds nothing to change drafts nothing and is not blocked: the task ends Done, "no change needed"', async () => {
    const r = await drive({ playbook: 'p5-red-ci', title: 'CI is red', inputs: [{ name: 'repo', value: 'acme/platform-api' }], steps: { cause: [{ tool: 'ticket_comment', input: { text: 'cause' } }], fix: [NONE] } });
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.steps()).toMatchObject({ fix: 'done' });
    expect(r.audit('output.failed')).toEqual([]);
    expect(r.store.getSteps('PLAT-1').find((x) => x.step === 'fix')!.result).toMatchObject({ noChange: true, reason: 'The branch is main already: nothing to change.' });
    expect(r.store.auditOf(['task.state'], { task: 'PLAT-1' }).at(-1)!.data).toMatchObject({ to: 'Done', reason: 'no change needed: The branch is main already: nothing to change.' });
  });
  it('an earlier step that finds nothing to change: the PR step is skipped and nothing is written; the ticket comment still goes', async () => {
    const gh = fakeHost({});
    const r = await drive({
      playbook: 'p5-red-ci', title: 'CI is red', inputs: [{ name: 'repo', value: 'acme/platform-api' }], cat: catalogue({ autonomy: 'auto' }),
      steps: { logs: [{ tool: 'run', input: { server: 'github-cli', command: 'gh run view 4711 -R acme/platform-api --log-failed' } }, NONE], cause: [{ tool: 'ticket_comment', input: { text: 'CI is green again: no change needed.' } }], fix: [{ tool: 'stage_file', input: { path: 'a.txt', content: 'x' } }] },
      runner: async () => ({ code: 0, signal: null, stdout: LOG, stderr: '', truncated: false, timedOut: false, ms: 1 }),
      extra: { vcs: { fetch: gh.fetch, github: async () => 'ghs_test' } },
    });
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.steps()).toMatchObject({ logs: 'done', cause: 'done', fix: 'skipped' });
    expect(r.prompts.fix).toBeUndefined();
    expect(gh.writes()).toEqual([]);
    expect(r.audit('step.skipped')).toContainEqual({ step: 'fix', why: 'no change needed', after: 'logs' });
    expect(r.audit('ticket.note')[0]).toMatchObject({ text: 'CI is green again: no change needed.' });
  });
  it('a word in the reason is no flag: "no change" said without noChange still demands the pull request', async () => {
    const r = await drive({ playbook: 'p5-red-ci', title: 'CI is red', inputs: [{ name: 'repo', value: 'acme/platform-api' }], steps: { cause: [{ tool: 'ticket_comment', input: { text: 'cause' } }], fix: [{ tool: 'step_result', input: { outcome: 'done', reason: 'no change needed' } }] } });
    expect(r.first).toMatchObject({ state: 'Blocked' });
    expect(r.audit('output.failed')[0]).toMatchObject({ step: 'fix', reason: 'no pull request was drafted (open_pull_request)' });
  });
});

describe('P5 on Gitea: the failing job log over the Gitea API, the PR through it', () => {
  const EXTRA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-ci, workspace: acme }
spec:
  type: gitea-token
  source: { store: gitea-ci }
  repositories: ["acme/*"]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea-ci
  tools:
    - { name: ci, tier: R }
    - { name: ci_log, tier: R }
    - { name: file, tier: R }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: ci-fixer-gitea, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: prompts/ci-fixer.md
  tools:
    - { server: gitea, allow: [ci, ci_log, file] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: p5-red-ci-gitea, workspace: acme }
spec:
  title: Red CI on Gitea
  agent: ci-fixer-gitea
  inputs: [{ name: repo, required: true }, { name: run }]
  steps:
    - { id: logs, do: "read the failing job's log and find the first real error", tier: R }
    - { id: cause, do: "write the root cause in the ticket", tier: W0, output: { kind: comment } }
    - { id: fix, do: "make the smallest fix and open the PR", tier: W0, output: { kind: pull-request, host: gitea, credential: gitea-ci, repo: "{{repo}}" } }
`;
  it('auto: reads the job log, posts the cause, opens the PR on Gitea', async () => {
    const reads = fakeHost({
      'GET /api/v1/repos/acme/infra/actions/runs/31/jobs': () => [200, { jobs: [{ id: 90, name: 'plan', status: 'completed', conclusion: 'failure', steps: [{ name: 'terraform plan', conclusion: 'failure' }] }] }],
    });
    const logFetch = async (url: string, init: RequestInit = {}) => (url.endsWith('/actions/jobs/90/logs') ? new Response('2026-12-17T10:00:00Z Error: Unsupported argument "instance_class"\n2026-12-17T10:00:01Z cleanup\n') : reads.fetch(url, init));
    const host = fakeHost({
      'GET /api/v1/repos/acme/infra': () => [200, { default_branch: 'main' }],
      'POST /api/v1/repos/acme/infra/branches': () => [201, {}],
      'POST /api/v1/repos/acme/infra/contents/modules/db/main.tf': () => [201, {}],
      'GET /api/v1/repos/acme/infra/pulls': () => [200, []],
      'POST /api/v1/repos/acme/infra/pulls': () => [201, { number: 12, html_url: 'https://git.example.com/acme/infra/pulls/12' }],
    });
    const login = { url: 'https://git.example.com', token: 'gitea-token-1234567890', repositories: ['acme/*'] };
    const r = await drive({
      playbook: 'p5-red-ci-gitea', title: 'plan job red', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'run', value: '31' }], cat: catalogue({ autonomy: 'auto', extra: EXTRA }),
      steps: {
        logs: [{ tool: 'gitea_ci', input: { repo: 'acme/infra', run: '31' } }, { tool: 'gitea_ci_log', input: { repo: 'acme/infra', job: '90', find: 'error' } }],
        cause: [{ tool: 'ticket_comment', input: { text: 'Root cause: `Unsupported argument "instance_class"` in modules/db.' } }],
        fix: [{ tool: 'stage_file', input: { path: 'modules/db/main.tf', content: 'resource "x" "y" {}\n' } }, { tool: 'open_pull_request', input: { base: 'main', branch: 'fix/PLAT-1-db-arg', title: 'Fix the db module argument', body: 'PLAT-1' } }],
      },
      extra: { reads: { gitea: () => login, giteaFetch: logFetch }, vcs: { fetch: host.fetch } },
    });
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.prompts.cause).toContain('Unsupported argument');
    expect(host.writes().map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/v1/repos/acme/infra/branches', 'POST /api/v1/repos/acme/infra/contents/modules/db/main.tf', 'POST /api/v1/repos/acme/infra/pulls']);
    expect(host.writes()[0]!.body).toEqual({ new_branch_name: 'fix/PLAT-1-db-arg', old_branch_name: 'main' });
    expect(host.calls.every((c) => c.auth === `token ${login.token}`)).toBe(true);
    expect(r.audit('pr.opened')[0]).toMatchObject({ host: 'gitea', url: 'https://git.example.com/acme/infra/pulls/12' });
    expect(r.audit('ticket.note')[0]!.text).toContain('instance_class');
  });
});

describe('P6 on Gitea: core checks the repository out into the worker, terraform plans it there, the PR carries the plan', () => {
  const GITEA = join(EXAMPLES, '../gitea/agents');
  const files = () => ({
    'agents/zz-p6-gitea.yaml': readFileSync(join(GITEA, 'p6-terraform-change-gitea.yaml'), 'utf8'),
    'agents/prompts/terraform-gitea.md': readFileSync(join(GITEA, 'prompts/terraform-gitea.md'), 'utf8'),
  });
  const SHA = 'c0ffee'.padEnd(40, '0');
  const BRANCH_SHA = 'b'.repeat(40);
  const TOKEN = 'gitea-token-0123456789abcdef';
  const VERSIONS = 'terraform {\n  required_providers {\n    random = { source = "hashicorp/random", version = "3.5.1" }\n  }\n}\n';
  const BUMPED = VERSIONS.replace('3.5.1', '3.6.3');
  const MAIN = 'resource "random_pet" "name" {}\n';
  const PLAN = 'Terraform will perform the following actions:\n\n  # random_pet.name will be created\n  + resource "random_pet" "name" {}\n\nPlan: 1 to add, 0 to change, 0 to destroy.\n';
  const BRANCH = 'tf/PLAT-1-random-3.6';
  const STEPS: Drive['steps'] = {
    checkout: [{ tool: 'list_files', input: { path: 'repo' } }, { tool: 'read_file', input: { path: 'repo/versions.tf' } }],
    change: [{ tool: 'write_file', input: { path: 'repo/versions.tf', content: BUMPED } }],
    plan: [{ tool: 'run', input: { server: 'terraform-repo', command: 'terraform init -backend=false' } }, { tool: 'run', input: { server: 'terraform-repo', command: 'terraform plan -input=false -no-color' } }],
    // the body takes the plan summary from what the plan step reported, as the agent would
    pr: (prompt) => [
      { tool: 'stage_file', input: { path: 'versions.tf' } },
      { tool: 'open_pull_request', input: { base: 'main', branch: BRANCH, title: 'Bump the random provider to 3.6.3', body: `PLAT-1: random 3.5.1 → 3.6.3.\n\nterraform plan: ${/^Plan: .*$/m.exec(prompt)?.[0] ?? 'no plan in the prompt'}` } },
    ],
    apply: [{ tool: 'run', input: { server: 'terraform-repo', command: 'terraform apply -auto-approve' } }],
  };

  function setup(o: { repositories?: string[]; maxBytes?: number; versions?: string } = {}) {
    const base: Record<string, string> = { 'versions.tf': o.versions ?? VERSIONS, 'main.tf': MAIN, 'terraform.tfvars': 'pet_length = 2\n', '.env': 'AWS_SECRET_ACCESS_KEY=never\n' };
    const archive = repoArchive('dop-sandbox', base);
    const branchArchive = repoArchive('dop-sandbox', { 'versions.tf': BUMPED, 'main.tf': MAIN, 'CHANGELOG.md': 'from the PR branch\n' });
    const ran: { argv: string[]; workdir: string }[] = [];
    const docker: ShellDocker = new ShellDocker((argv, workdir) => {
      ran.push({ argv, workdir });
      // core's plan writes the plan file into the checkout
      const out = argv.find((a) => a.startsWith('-out='));
      if (out) writeFileSync(join(docker.dir(), 'repo', out.slice(5)), `plan of ${readFileSync(join(docker.dir(), 'repo/versions.tf'), 'utf8')}`);
      return { stdout: argv[1] === 'plan' ? (argv.includes('-detailed-exitcode') ? 'No changes. Your infrastructure matches the configuration.\n' : PLAN) : argv[1] === 'apply' ? 'Apply complete! Resources: 1 added, 0 changed, 0 destroyed.\n' : 'Terraform has been successfully initialized!\n' };
    });
    const workers = new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' });
    const at = '/api/v1/repos/acme/dop-sandbox';
    const q = (ref: string) => `?${new URLSearchParams({ sha: ref, limit: '1', stat: 'false', files: 'false', verification: 'false' }).toString()}`;
    const host = fakeHost({
      [`GET ${at}`]: () => [200, { default_branch: 'main' }],
      [`GET ${at}/commits${q('main')}`]: () => [200, [{ sha: SHA }]],
      [`GET ${at}/commits${q(BRANCH)}`]: () => [200, [{ sha: BRANCH_SHA }]],
      [`GET ${at}/commits${q(SHA)}`]: () => [200, [{ sha: SHA }]],
      [`POST ${at}/branches`]: () => [201, {}],
      [`POST ${at}/contents/versions.tf`]: () => [201, {}],
      [`GET ${at}/pulls`]: () => [200, []],
      [`POST ${at}/pulls`]: () => [201, { number: 4, html_url: 'https://git.example.com/acme/dop-sandbox/pulls/4' }],
    });
    const archives: Record<string, Buffer> = { [`${at}/archive/${SHA}.tar.gz`]: archive, [`${at}/archive/${BRANCH_SHA}.tar.gz`]: branchArchive };
    const fetch = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      // a file of main as Gitea has it (raw): what core checks the pull request's files against
      if (u.pathname.startsWith(`${at}/raw/`) && u.searchParams.get('ref') === 'main') {
        host.calls.push({ method: 'GET', path: u.pathname + u.search, auth: (init.headers as Record<string, string>).Authorization });
        const f = base[decodeURIComponent(u.pathname.slice(`${at}/raw/`.length))];
        return f === undefined ? new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }) : new Response(f);
      }
      const hit = archives[u.pathname];
      if (!hit) return host.fetch(url, init);
      host.calls.push({ method: 'GET', path: new URL(url).pathname, auth: (init.headers as Record<string, string>).Authorization });
      return new Response(new Uint8Array(hit));
    };
    const login = { url: 'https://git.example.com', token: TOKEN, repositories: o.repositories ?? ['acme/dop-sandbox'] };
    return { docker, ran, host, extra: { workers, reads: { gitea: () => login, giteaFetch: fetch }, vcs: { fetch }, ...(o.maxBytes ? { checkout: { maxBytes: o.maxBytes } } : {}) } satisfies Partial<OperatorOptions> };
  }
  const INPUTS = (repo = 'acme/dop-sandbox') => [{ name: 'repo', value: repo }, { name: 'change', value: 'bump the random provider to 3.6.3' }];

  it('auto: checkout → change → plan in the worker → PR with the plan on Gitea → apply waits; the token never reaches the worker', async () => {
    const w = setup();
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply', approvers: ['platform-lead'] });
    expect(r.steps()).toEqual({ checkout: 'done', change: 'done', plan: 'done', pr: 'done', 'plan-pr': 'done', apply: 'awaiting-approval' });
    expect(r.denied.checkout).toEqual([]);

    // the files are in the worker, without the credential files; the agent's change is there
    const dir = w.docker.dir();
    expect(readFileSync(join(dir, 'repo/main.tf'), 'utf8')).toBe(MAIN);
    expect(readFileSync(join(dir, 'repo/versions.tf'), 'utf8')).toBe(BUMPED);
    expect(existsSync(join(dir, 'repo/.env'))).toBe(false);
    expect(existsSync(join(dir, 'repo/terraform.tfvars'))).toBe(false);
    const [co] = r.audit('repo.checkout');
    expect(co).toMatchObject({ step: 'checkout', host: 'gitea', repo: 'acme/dop-sandbox', ref: 'main', commit: SHA, dir: 'repo', files: 2, bytes: VERSIONS.length + MAIN.length });
    expect(co!.skipped.secret.sort()).toEqual(['.env', 'terraform.tfvars']);
    expect(r.prompts.checkout).toContain(`Core checked out acme/dop-sandbox at main (commit ${SHA.slice(0, 12)})`);
    expect(r.prompts.plan).toContain('still has the checkout of acme/dop-sandbox');

    // the token: in every call to Gitea, in nothing sent to the worker
    expect(w.host.calls.every((c) => c.auth === `token ${TOKEN}`)).toBe(true);
    expect(w.docker.sent()).not.toContain(TOKEN);
    expect(w.docker.execs.flatMap((e) => e.env).join(' ')).not.toMatch(/token/i);

    // terraform ran in the checkout, without the agent naming the folder
    // then core itself planned the pull request's branch into a plan file; the agent never ran it
    expect(w.ran.map((x) => `${x.workdir}: ${x.argv.join(' ')}`)).toEqual(['/work/repo: terraform init -backend=false', '/work/repo: terraform plan -input=false -no-color', '/work/repo: terraform init -input=false -no-color', '/work/repo: terraform plan -input=false -no-color -out=tfplan']);
    expect(r.prompts['plan-pr']).toBeUndefined();
    const [saved] = r.audit('plan.saved');
    expect(saved).toMatchObject({ step: 'plan-pr', file: 'repo/tfplan', dir: 'repo', commit: BRANCH_SHA, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(r.audit('approval.requested').at(-1)).toMatchObject({ step: 'apply', plan: { sha256: saved!.sha256, commit: BRANCH_SHA } });

    // the PR: the changed file from the worker, the plan in its body
    const writes = w.host.writes();
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/v1/repos/acme/dop-sandbox/branches', 'POST /api/v1/repos/acme/dop-sandbox/contents/versions.tf', 'POST /api/v1/repos/acme/dop-sandbox/pulls']);
    expect(Buffer.from(writes[1]!.body.content, 'base64').toString('utf8')).toBe(BUMPED);
    expect(writes[2]!.body).toMatchObject({ head: BRANCH, base: 'main' });
    expect(writes[2]!.body.body).toContain('Plan: 1 to add, 0 to change, 0 to destroy.');
    expect(r.audit('pr.opened')[0]).toMatchObject({ host: 'gitea', url: 'https://git.example.com/acme/dop-sandbox/pulls/4', files: [{ path: 'versions.tf' }] });

    // core checked out the PR's branch for its plan; after approval it applies exactly that plan, then plans again
    expect(r.audit('repo.checkout')[1]).toMatchObject({ step: 'plan-pr', ref: BRANCH, commit: BRANCH_SHA, files: 3 });
    expect(readFileSync(join(dir, 'repo/CHANGELOG.md'), 'utf8')).toBe('from the PR branch\n');
    expect(w.ran.some((x) => x.argv.includes('apply'))).toBe(false);
    r.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    const done = await r.op.run('PLAT-1');
    expect(done).toMatchObject({ state: 'Done' });
    expect(r.prompts.apply).toBeUndefined();
    expect(w.ran.slice(4).map((x) => x.argv.join(' '))).toEqual(['terraform apply -input=false -no-color tfplan', 'terraform plan -input=false -no-color -detailed-exitcode']);
    expect(r.audit('step.core-run').filter((x) => x.step === 'apply')).toMatchObject([{ phase: 'run', code: 0, planHash: saved!.sha256 }, { phase: 'verify', code: 0 }]);
    // before the final check core checks out the PR's branch again (the worker may be a new one by now)
    expect(r.audit('repo.checkout')).toHaveLength(3);
    expect(r.audit('repo.checkout').at(-1)).toMatchObject({ step: 'plan-pr', ref: BRANCH, commit: BRANCH_SHA });
    expect(r.prompts.verify ?? '').not.toContain('can\'t cd');
    expect(w.docker.sent()).not.toContain(TOKEN);
  });

  it('dry-run: the checkout, the change and the plan run in the worker; the PR with the plan is only drafted', async () => {
    const w = setup();
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps: STEPS, cat: catalogue({ files: files() }), extra: w.extra });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.steps()).toMatchObject({ checkout: 'done', change: 'done', plan: 'done', pr: 'skipped' });
    expect(r.audit('repo.checkout')[0]).toMatchObject({ commit: SHA, files: 2 });
    const [pr] = r.audit('pr.planned');
    expect(pr).toMatchObject({ repo: 'acme/dop-sandbox', branch: BRANCH, files: [{ path: 'versions.tf', bytes: BUMPED.length }] });
    expect(pr!.body).toContain('Plan: 1 to add');
    expect(w.host.writes()).toEqual([]);
    expect(w.docker.sent()).not.toContain(TOKEN);
  });

  it('a step retried after the task blocked runs in a new worker: core checks the earlier folder out again, at the same commit', async () => {
    const w = setup();
    let tries = 0;
    const steps: Drive['steps'] = {
      ...STEPS,
      change: () => (++tries === 1
        ? [{ tool: 'write_file', input: { path: 'repo/versions.tf', content: BUMPED } }, { tool: 'step_result', input: { outcome: 'blocked', reason: 'which version?' } }]
        // the retry: the edit of the first try is back in the new worker, nothing to write again
        : [{ tool: 'read_file', input: { path: 'repo/main.tf' } }, { tool: 'read_file', input: { path: 'repo/versions.tf' } }]),
    };
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps, cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
    expect(r.first).toMatchObject({ state: 'Blocked' });
    expect(r.steps()).toMatchObject({ checkout: 'done', change: 'failed' });
    const before = w.docker.dir();

    // the blocked task's worker is gone; the retried step gets a new one with the checkout back in it
    const again = await r.op.retry('PLAT-1', 'dana', 'change');
    expect(again).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(w.docker.dir()).not.toBe(before);
    expect(r.audit('repo.checkout').map((c) => [c.step, c.commit, c.again ?? false])).toEqual([['checkout', SHA, false], ['checkout', SHA, true], ['plan-pr', BRANCH_SHA, false]]);
    expect(r.prompts.change).toContain(`Core checked out acme/dop-sandbox again at commit ${SHA.slice(0, 12)} into repo/`);
    // what the first try changed was kept when its worker went, and put back into the new one (repro MCP-12, MCP-22)
    expect(r.audit('work.kept')).toMatchObject([{ dir: 'repo', repo: 'acme/dop-sandbox', commit: SHA, why: 'Blocked', files: [{ path: 'versions.tf', content: BUMPED }], deleted: [] }]);
    expect(r.audit('work.restored')).toMatchObject([{ dir: 'repo', step: 'checkout', files: 1, deleted: 0, paths: ['versions.tf'] }]);
    expect(r.prompts.change).toContain('Core put back what earlier steps of this task changed in repo/');
    expect(r.prompts.change).toContain('1 changed or new file (versions.tf)');
    expect(r.prompts.change).not.toContain('What earlier steps changed there is not in it');
    expect(r.prompts.change).not.toContain('still has the checkout');
    expect(r.results.change).toContain('random_pet');
    expect(r.results.change).toContain('3.6.3');
    // the pull request has the kept edit
    expect(Buffer.from(w.host.writes().find((c) => c.path.endsWith('/contents/versions.tf'))!.body.content, 'base64').toString('utf8')).toBe(BUMPED);
    expect(w.docker.sent()).not.toContain(TOKEN);
  });

  it('a ref in words is the default branch; "master" that the repository does not have is its default branch', async () => {
    const words = setup();
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: [...INPUTS(), { name: 'ref', value: "the repository's default branch (not master)" }], steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: words.extra });
    expect(r.steps()).toMatchObject({ checkout: 'done' });
    expect(r.audit('repo.checkout')[0]).toMatchObject({ step: 'checkout', ref: 'main', commit: SHA });

    const master = setup();
    const m = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: [...INPUTS(), { name: 'ref', value: 'master' }], steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: master.extra });
    expect(m.steps()).toMatchObject({ checkout: 'done' });
    expect(m.audit('repo.checkout')[0]).toMatchObject({ step: 'checkout', ref: 'main', commit: SHA, missing: 'master' });
    expect(m.prompts.checkout).toContain('master is not the default branch of acme/dop-sandbox: core took its default branch main.');
    expect(m.prompts.checkout).toContain('The default branch of acme/dop-sandbox is main: a pull request goes into it unless the ticket names another existing branch.');

    // any other branch that is not there still blocks the step
    const other = setup();
    const o = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: [...INPUTS(), { name: 'ref', value: 'release-9' }], steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: other.extra });
    expect(o.first).toMatchObject({ state: 'Blocked' });
    // checked when the plan is made (read twice), and again when the step runs: the error names the default branch
    const why = 'release-9 is not a branch, tag or commit of acme/dop-sandbox (read twice); its default branch is main: name an existing branch, or leave the ref out for the default branch';
    expect(o.audit('plan.ref.missing')[0]).toMatchObject({ step: 'checkout', repo: 'acme/dop-sandbox', ref: 'release-9', error: why });
    expect(o.audit('repo.checkout.failed')[0]!.reason).toContain(why);
    expect(other.host.calls.filter((c) => c.path.includes('sha=release-9')).length).toBe(4);
  });

  it('the base of the pull request is the default branch the host reports: "master" becomes main, a branch that is not there is refused', async () => {
    const pr = (base: string): Drive['steps'] => ({ ...STEPS, pr: [{ tool: 'stage_file', input: { path: 'versions.tf' } }, { tool: 'open_pull_request', input: { base, branch: BRANCH, title: 'Bump random', body: 'PLAT-1' } }] });
    const master = setup();
    const m = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), steps: pr('master'), cat: catalogue({ autonomy: 'auto', files: files() }), extra: master.extra });
    expect(m.steps()).toMatchObject({ pr: 'done' });
    expect(m.audit('pr.base')[0]).toMatchObject({ step: 'pr', repo: 'acme/dop-sandbox', asked: 'master', base: 'main' });
    expect(m.audit('pr.opened')[0]).toMatchObject({ base: 'main' });
    expect(master.host.writes()[0]!.body).toEqual({ new_branch_name: BRANCH, old_branch_name: 'main' });

    const gone = setup();
    const g = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), steps: pr('release-9'), cat: catalogue({ autonomy: 'auto', files: files() }), extra: gone.extra });
    expect(g.steps()).toMatchObject({ pr: 'failed' });
    expect(g.audit('output.failed')[0]!.reason).toBe('acme/dop-sandbox has no branch release-9 (read twice); its default branch is main: the pull request needs an existing base branch');
    expect(gone.host.writes()).toEqual([]);
    expect(gone.host.calls.filter((c) => c.path === '/api/v1/repos/acme/dop-sandbox/branches/release-9')).toHaveLength(2);
  });

  it('a retried step whose stored plan still says a ref in words is no branch is planned again: the default branch', async () => {
    // the plan was saved by a core before the words rule: the checkout carries the error, as a live plan v1 did
    const WORDS = "the repository's default branch (not master)";
    const old = vi.spyOn(Operator.prototype as unknown as { planStepCheckout: (...a: unknown[]) => unknown }, 'planStepCheckout').mockImplementationOnce(() => ({
      host: 'gitea', credential: 'gitea-sandbox', dir: 'repo', repo: 'acme/dop-sandbox', error: `"${WORDS}" is not a branch, tag or commit`,
    }));
    // and that core ran the step on the stored reason
    const oldRun = vi.spyOn(Operator.prototype as unknown as { planAgainUnplanned: (...a: unknown[]) => void }, 'planAgainUnplanned').mockImplementation(() => undefined);
    const w = setup();
    try {
      const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: [...INPUTS(), { name: 'ref', value: WORDS }], steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
      expect(r.first).toMatchObject({ state: 'Blocked', reason: `step checkout: "${WORDS}" is not a branch, tag or commit` });
      expect(r.store.getPlan('PLAT-1')!.steps.find((s) => s.id === 'checkout')!.checkout).toMatchObject({ error: expect.stringContaining('is not a branch') });
      old.mockRestore(); oldRun.mockRestore();

      const again = await r.op.retry('PLAT-1', 'dana', 'checkout');
      expect(again).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
      expect(r.steps()).toMatchObject({ checkout: 'done' });
      expect(r.audit('repo.checkout')[0]).toMatchObject({ step: 'checkout', ref: 'main', commit: SHA });
      expect(r.audit('step.planned.again')).toMatchObject([{ step: 'checkout', cleared: [{ part: 'checkout', was: `"${WORDS}" is not a branch, tag or commit` }] }]);
    } finally { old.mockRestore(); oldRun.mockRestore(); }
  });

  // SPEC §8.1: the steps name no credential; core takes the agent's own Gitea connection and its scope
  const inherited = (o: { write?: string[] | null; narrow?: string[] } = {}) => {
    let y = files()['agents/zz-p6-gitea.yaml'].replaceAll('credential: gitea-sandbox, ', '');
    if (o.write !== null) y = y.replace('  repositories: ["acme/dop-sandbox"]        # core reads', `  repositories: ["acme/dop-sandbox", "acme/other"]\n  writeRepositories: ${JSON.stringify(o.write ?? ['acme/dop-sandbox'])}  # core reads`);
    if (o.narrow) y = y.replace('- { server: gitea-sandbox,  allow: [file, commits, pulls, pull] }', `- { server: gitea-sandbox,  allow: [file, commits, pulls, pull], repositories: ${JSON.stringify(o.narrow)} }`);
    return { ...files(), 'agents/zz-p6-gitea.yaml': y };
  };

  it('steps without a credential sign in with the agent\'s Gitea connection: checkout, PR and the PR branch, as with it named', async () => {
    const w = setup();
    const cat = catalogue({ autonomy: 'auto', files: inherited() });
    const pb = cat.find('Playbook', 'p6-terraform-change-gitea', 'acme')!.resource!.spec as { steps: { checkout?: { credential?: string }; output?: { credential?: string } }[] };
    expect(pb.steps.some((s) => s.checkout?.credential || s.output?.credential)).toBe(false);
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps: STEPS, cat, extra: w.extra });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.steps()).toMatchObject({ checkout: 'done', pr: 'done', 'plan-pr': 'done' });
    const plan = r.store.getPlan('PLAT-1')!;
    expect(plan.steps.find((s) => s.id === 'checkout')!.checkout).toMatchObject({ credential: 'gitea-sandbox', inherited: { agent: 'terraform-gitea', server: 'gitea-sandbox' } });
    expect(plan.steps.find((s) => s.id === 'pr')!.output).toMatchObject({ credential: 'gitea-sandbox', inherited: { agent: 'terraform-gitea', server: 'gitea-sandbox' } });
    expect(r.audit('pr.opened')[0]).toMatchObject({ host: 'gitea', url: 'https://git.example.com/acme/dop-sandbox/pulls/4' });
    expect(w.docker.sent()).not.toContain(TOKEN);
  });

  it('the agent\'s scope holds at plan time: a repository it may read but not write in blocks the PR step, naming where to add it, before anything is fetched', async () => {
    const w = setup({ repositories: ['acme/dop-sandbox', 'acme/other'] });
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS('acme/other'), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: inherited() }), extra: w.extra });
    // the checkout of acme/other is allowed (read); the PR step was planned with the refusal and blocks when it comes
    expect(r.store.getPlan('PLAT-1')!.steps.find((s) => s.id === 'pr')!.output!.error).toBe('acme/other is not in the repositories agent terraform-gitea may write in through gitea-sandbox (acme/dop-sandbox): add it in Agent terraform-gitea → Connections → gitea-sandbox (write)');
    expect(r.first).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('step pr: acme/other is not in the repositories agent terraform-gitea may write in') });
    expect(w.host.writes()).toEqual([]);
    // a grant narrowed to one repository narrows the checkout too
    const n = setup({ repositories: ['acme/dop-sandbox', 'acme/other'] });
    const ncat = catalogue({ autonomy: 'auto', files: inherited({ narrow: ['acme/dop-sandbox'] }) });
    const x = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS('acme/other'), steps: STEPS, cat: ncat, extra: n.extra });
    expect(x.first).toMatchObject({ state: 'Blocked', reason: 'step checkout: acme/other is not in the repositories agent terraform-gitea may read through gitea-sandbox (acme/dop-sandbox): add it in Agent terraform-gitea → Connections → gitea-sandbox' });
    expect(n.host.calls).toEqual([]);
    // the failure analysis offers the one click: Add repo to connection
    const f = new FailureAnalyzer({ store: x.store, catalogue: () => ncat, workspace: 'acme' }).classify(x.store.getTask('PLAT-1')!);
    expect(f).toMatchObject({ category: 'permission', code: 'repo-scope', fix: { action: 'add-repo', addRepo: { agent: 'terraform-gitea', via: 'gitea-sandbox', repo: 'acme/other', write: false } } });
  });

  it('a Gitea credential without writeRepositories writes nowhere for an inherited PR step', async () => {
    const w = setup();
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: inherited({ write: null }) }), extra: w.extra });
    expect(r.first).toMatchObject({ state: 'Blocked', reason: 'step pr: acme/dop-sandbox is not in the repositories agent terraform-gitea may write in through gitea-sandbox: add it in Agent terraform-gitea → Connections → gitea-sandbox (write)' });
    expect(w.host.writes()).toEqual([]);
  });

  it('a repository outside the credential is refused before anything is fetched; an archive over the limit blocks the step', async () => {
    const out = setup();
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS('acme/other'), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: out.extra });
    expect(r.first).toMatchObject({ state: 'Blocked', reason: 'step checkout: acme/other is not in the repositories of credential gitea-sandbox (acme/dop-sandbox)' });
    expect(out.host.calls).toEqual([]);
    expect(out.docker.execs).toEqual([]);

    // the stored connection may list fewer repositories than the catalogue: core refuses too
    const narrow = setup({ repositories: ['acme/infra'] });
    const n = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: narrow.extra });
    expect(n.first).toMatchObject({ state: 'Blocked', reason: 'step checkout: checkout of acme/dop-sandbox: acme/dop-sandbox is not in the repositories of gitea-sandbox (acme/infra)' });
    expect(narrow.host.calls).toEqual([]);

    const big = setup({ maxBytes: 64 });
    const b = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), steps: STEPS, cat: catalogue({ autonomy: 'auto', files: files() }), extra: big.extra });
    expect(b.first).toMatchObject({ state: 'Blocked' });
    expect(b.audit('repo.checkout.failed')[0]).toMatchObject({ step: 'checkout', repo: 'acme/dop-sandbox', reason: expect.stringContaining('larger than 1 KiB') });
    expect(b.audit('repo.checkout')).toEqual([]);
    expect(b.steps()).toMatchObject({ checkout: 'failed' });
  });

  // #334: a built file of a few MB (the dashboard page is ~1.6 MB) is changed by one passage and goes into the PR whole
  const AWS_KEY = `AKIA${'Q'.repeat(16)}`;
  const PAD = '# padding of a large generated file, line after line, so that the file is several MiB\n';
  const large = (bytes: number) => {
    const tail = `# key = "${AWS_KEY}"\n`;
    const body = PAD.repeat(Math.ceil(bytes / PAD.length)).slice(0, bytes - VERSIONS.length - tail.length);
    return VERSIONS + body + tail;
  };
  const LARGE_STEPS = (from: number): NonNullable<Drive['steps']> => ({
    ...STEPS,
    // deep into the file, past the first MiB: one bounded part is read
    checkout: [{ tool: 'find_in_files', input: { path: 'repo', text: 'key = ' } }, { tool: 'read_file', input: { path: 'repo/versions.tf', from_line: String(from), lines: '5000' } }],
    change: [{ tool: 'edit_file', input: { path: 'repo/versions.tf', old_text: 'version = "3.5.1"', new_text: 'version = "3.6.3"' } }],
  });

  it('a text file of ~2 MiB: read in a bounded part, one passage edited, staged without content, the PR holds the whole file as it is', async () => {
    const big = large(2 * 1024 * 1024);
    const lines = big.split('\n').length - 1;
    const w = setup({ versions: big });
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps: LARGE_STEPS(lines - 20), cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
    expect(r.steps()).toMatchObject({ checkout: 'done', change: 'done', pr: 'done' });
    // the model read one part: the last lines, the key in them redacted, far below the size of the file
    expect(r.results.checkout).toContain('versions.tf:');
    expect(r.results.checkout).toContain(`lines ${lines - 20}-${lines} of ${lines}`);
    expect(r.results.checkout).not.toContain(AWS_KEY);
    expect(r.results.checkout!.length).toBeLessThan(70_000);
    expect(r.results.change).toContain('edited repo/versions.tf: one passage replaced');
    const changed = big.replace('3.5.1', '3.6.3');
    // the pull request carries the whole changed file, not a cut one; the key line is main's, so it stays as it is:
    // redaction is for what the model reads, never for the file core writes (MCP-13)
    const put = w.host.writes().find((c) => c.path.endsWith('/contents/versions.tf'))!;
    const sent = Buffer.from(put.body.content, 'base64').toString('utf8');
    expect(sent).toBe(changed);
    expect(sent).not.toContain('[REDACTED');
    expect(r.audit('pr.opened')[0]).toMatchObject({ files: [{ path: 'versions.tf', bytes: Buffer.byteLength(sent) }] });
  }, 60_000);

  it('a text file over 4 MiB: edit_file and stage_file refuse it, naming the limit; write_file stays at 1 MiB; nothing is written to Gitea', async () => {
    const over = large(4 * 1024 * 1024 + 1);
    // the change step: the edit is refused, and a whole content over 1 MiB too, so the step fails
    const w = setup({ versions: over });
    const steps = LARGE_STEPS(1);
    steps.change = [...(steps.change as ScriptedCall[]), { tool: 'write_file', input: { path: 'repo/new.tf', content: PAD.repeat(Math.ceil((1024 * 1024 + 1) / PAD.length)) } }];
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps, cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
    expect(r.results.change).toContain('refused: repo/versions.tf is larger than 4 MiB');
    expect(r.results.change).toContain('refused: a file is at most 1 MiB');
    expect(r.steps()).toMatchObject({ checkout: 'done', change: 'failed' });
    expect(readFileSync(join(w.docker.dir(), 'repo/versions.tf'), 'utf8')).toBe(over);
    // staged as it is in the checkout: refused, the pull request is not opened
    const s = setup({ versions: over });
    const r2 = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps: { ...STEPS, change: [], pr: [{ tool: 'stage_file', input: { path: 'versions.tf' } }] }, cat: catalogue({ autonomy: 'auto', files: files() }), extra: s.extra });
    expect(r2.results.pr).toContain('refused: versions.tf is larger than 4 MiB');
    expect(r2.steps().pr).not.toBe('done');
    expect([...w.host.writes(), ...s.host.writes()].filter((c) => c.path.includes('/contents/'))).toEqual([]);
  }, 60_000);

  // MCP-13: code lines that look like a secret are shown redacted to the model; copied back, the placeholder replaced the
  // real code in the pull request (the page script no longer parsed). Core refuses such writes and never redacts the file it commits.
  const CODE = 'provider "gitea" {\n  token = var.gitea_token\n}\n';
  const WITH_CODE = VERSIONS + CODE;
  const SHOWN = WITH_CODE.replace('var.gitea_token', '[REDACTED:assignment]');
  const MCP13_PR = [
    { tool: 'stage_file', input: { path: 'versions.tf' } },
    { tool: 'open_pull_request', input: { base: 'main', branch: BRANCH, title: 'Bump the random provider to 3.6.3', body: 'PLAT-1' } },
  ];

  it('MCP-13: a write or edit carrying a placeholder from a redacted read is refused; the PR holds the real code line', async () => {
    const w = setup({ versions: WITH_CODE });
    const steps: Drive['steps'] = {
      ...STEPS,
      checkout: [{ tool: 'read_file', input: { path: 'repo/versions.tf' } }],
      change: [
        // the whole file again from what the model read
        { tool: 'write_file', input: { path: 'repo/versions.tf', content: SHOWN.replace('3.5.1', '3.6.3') } },
        // a passage copied with the placeholder in it, as old_text and as new_text
        { tool: 'edit_file', input: { path: 'repo/versions.tf', old_text: '}\nprovider "gitea" {\n  token = [REDACTED:assignment]', new_text: '}\nprovider "gitea" {\n  token = var.other' } },
        { tool: 'edit_file', input: { path: 'repo/versions.tf', old_text: 'version = "3.5.1" }', new_text: 'version = "3.6.3" }\n  # token = [REDACTED:assignment]' } },
        // the passage it means to change, without the line that shows the placeholder
        { tool: 'edit_file', input: { path: 'repo/versions.tf', old_text: 'version = "3.5.1"', new_text: 'version = "3.6.3"' } },
      ],
      pr: MCP13_PR,
    };
    const r = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump random to 3.6.3', inputs: INPUTS(), steps, cat: catalogue({ autonomy: 'auto', files: files() }), extra: w.extra });
    expect(r.results.checkout).toContain('token = [REDACTED:assignment]');
    expect(r.results.checkout).not.toContain('var.gitea_token');
    const change = r.results.change!;
    expect(change).toContain('refused: content holds "[REDACTED…]" (line 7 of the file after the change)');
    expect(change).toContain('Do not write the whole file again from what you read');
    expect(change).toContain('refused: old_text holds "[REDACTED…]", which is not in the file');
    expect(change).toContain('refused: new_text holds "[REDACTED…]" (line 4 of the file after the change)');
    expect(change).toContain('edited repo/versions.tf: one passage replaced');
    const bumped = WITH_CODE.replace('3.5.1', '3.6.3');
    expect(r.steps()).toMatchObject({ checkout: 'done', change: 'done', pr: 'done' });
    // the pull request: the file as it is in the checkout after the one good edit, the code line as main has it
    const put = w.host.writes().find((c) => c.path.endsWith('/contents/versions.tf'))!;
    expect(Buffer.from(put.body.content, 'base64').toString('utf8')).toBe(bumped);
    expect(w.host.calls.some((c) => c.path === '/api/v1/repos/acme/dop-sandbox/raw/versions.tf?ref=main')).toBe(true);
  }, 60_000);

  it('MCP-13: a staged file holding a placeholder main does not have is refused, by stage_file, open_pull_request and core; nothing is written', async () => {
    // given as content: refused at once
    const a = setup({ versions: WITH_CODE });
    const r1 = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), cat: catalogue({ autonomy: 'auto', files: files() }), extra: a.extra,
      steps: { ...STEPS, change: [], pr: [{ tool: 'stage_file', input: { path: 'versions.tf', content: SHOWN } }, ...MCP13_PR.slice(1)] } });
    expect(r1.results.pr).toContain('refused: versions.tf holds the placeholder "[REDACTED…]" on line 7, where its base has other text');
    expect(r1.steps().pr).toBe('failed');
    // the checkout's file was changed another way (a command): taken without content, open_pull_request refuses it
    const b = setup({ versions: WITH_CODE });
    const r2 = await drive({ playbook: 'p6-terraform-change-gitea', title: 'Bump', inputs: INPUTS(), cat: catalogue({ autonomy: 'auto', files: files() }), extra: b.extra,
      steps: { ...STEPS, change: [], pr: () => { writeFileSync(join(b.docker.dir(), 'repo/versions.tf'), SHOWN); return MCP13_PR; } } });
    expect(r2.results.pr).toContain('staged versions.tf');
    expect(r2.results.pr).toContain('refused: versions.tf holds the placeholder "[REDACTED…]" on line 7, where its base has other text');
    expect(r2.results.pr).toContain('Nothing was drafted');
    expect(r2.steps().pr).toBe('failed');
    expect([...a.host.writes(), ...b.host.writes()]).toEqual([]);
  }, 60_000);
});

describe('P0 unknown ticket', () => {
  const steps = {
    read: [],
    questions: [{ tool: 'ticket_comment', input: { text: '1. Which VPN profile do you use (office or remote)?\n2. Since when does it drop?\n3. Does it happen on another network?' } }],
    proposal: [{ tool: 'ticket_comment', input: { text: 'Proposed plan:\n1. Read the VPN gateway logs for your user (R).\n2. If the session limit is hit, raise it from 2 to 3 in the IaC repo (W1, PR, rollback: revert).' } }],
  };

  it('dry-run: drafts the questions and the plan, then waits; after approval nothing acts', async () => {
    const r = await drive({ playbook: 'p0-unknown', title: 'Something odd with the VPN', inputs: [], steps });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'act' });
    expect(r.steps()).toEqual({ read: 'done', questions: 'skipped', proposal: 'skipped', act: 'awaiting-approval' });
    expect(r.audit('ticket.draft').map((x) => x.step)).toEqual(['questions', 'proposal']);
    expect(r.audit('ticket.draft')[0]!.text).toContain('2. Since when does it drop?');
    expect(r.audit('approval.requested')).toEqual([expect.objectContaining({ step: 'act', tier: 'W1', approvers: ['platform-lead'] })]);
    expect(r.prompts.act).toBeUndefined();
    r.op.approve('PLAT-1', 'act', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(r.steps()).toMatchObject({ act: 'skipped' });
    expect(r.prompts.act).toBeUndefined();
  });

  it('auto: questions and plan go into the ticket; a rejected plan never acts', async () => {
    const r = await drive({ playbook: 'p0-unknown', title: 'Something odd with the VPN', inputs: [], steps, cat: catalogue({ autonomy: 'auto' }) });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'act' });
    const t = tracker();
    await new Daemon({ operator: r.op, store: r.store, trackers: [t], outbox: autoOutbox(r.store) }).flush();
    // the agent's questions and plan as it wrote them, then who it waits for in plain words (no tier, no step id, no role id)
    expect(t.posted.map((x) => x.text.split('\n')[0])).toEqual(['1. Which VPN profile do you use (office or remote)?', 'Proposed plan:', expect.stringMatching(/^Quick update: everything is ready .* waiting for a go-ahead from platform lead[ .]/)]);
    expect(t.posted[2]!.text).not.toMatch(/W1|platform-lead|\bstep\b/i);
    r.op.approve('PLAT-1', 'act', 'platform-lead', 'rejected', 'not this way');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Blocked' });
    expect(r.prompts.act).toBeUndefined();
  });
});

const P1_INPUTS = [{ name: 'who', value: 'dana' }, { name: 'what', value: 'aws role ReadOnly in acme-staging' }, { name: 'environment', value: 'staging' }, { name: 'expires', value: '30d' }];
const P1_STEPS: Record<string, ScriptedCall[]> = {
  check: [],
  grant: [
    { tool: 'stage_file', input: { repo: 'acme/infra-access', path: 'aws/staging/readonly.tf', content: 'module "dana_readonly" {\n  source  = "../modules/grant"\n  user    = "dana"\n  role    = "ReadOnly"\n  expires = "2027-01-16"  # PLAT-1\n}\n' } },
    { tool: 'open_pull_request', input: { repo: 'acme/infra-access', base: 'main', branch: 'access/PLAT-1-dana-readonly', title: 'ReadOnly in acme-staging for dana until 2027-01-16', body: 'Who: dana. What: ReadOnly in acme-staging. Why: on-call reads. Until: 2027-01-16. PLAT-1' } },
  ],
  expiry: [{ tool: 'record_expiry', input: { who: 'dana', what: 'aws role ReadOnly in acme-staging', until: '30d', removal: 'delete module "dana_readonly" in aws/staging/readonly.tf of acme/infra-access' } }],
};

describe('P1 access request', () => {
  it('dry-run: the grant PR with its expiry is planned, the apply waits for approval, the expiry is planned', async () => {
    const r = await drive({ playbook: 'p1-access', title: 'Read-only access to staging', inputs: P1_INPUTS, steps: P1_STEPS });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.steps()).toMatchObject({ check: 'done', grant: 'skipped', apply: 'awaiting-approval', expiry: 'pending' });
    expect(r.audit('pr.planned')[0]).toMatchObject({ repo: 'acme/infra-access', branch: 'access/PLAT-1-dana-readonly', files: [{ path: 'aws/staging/readonly.tf' }] });
    expect(r.audit('pr.planned')[0]!.title).toContain('until 2027-01-16');
    r.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(r.steps()).toMatchObject({ apply: 'skipped', expiry: 'skipped' });
    expect(r.audit('expiry.planned')[0]).toMatchObject({ who: 'dana', until: NOW + 30 * DAY });
    // planned only: nothing follows up on a dry run
    expect(expiryFollowUps(r.store, () => { throw new Error('no ticket'); }, NOW + 40 * DAY)).toEqual({ noticed: [], opened: [] });
  });

  it('auto: PR opened, apply approved, expiry recorded; a week before the requester is told, at the end a removal ticket opens', async () => {
    const gh = fakeHost({
      'GET /repos/acme/infra-access': () => [200, { default_branch: 'main' }],
      'GET /repos/acme/infra-access/git/ref/heads/main': () => [200, { object: { sha: 'abc' } }],
      'POST /repos/acme/infra-access/git/refs': () => [201, {}],
      'PUT /repos/acme/infra-access/contents/aws/staging/readonly.tf': () => [201, {}],
      'GET /repos/acme/infra-access/pulls': () => [200, []],
      'POST /repos/acme/infra-access/pulls': () => [201, { number: 3, html_url: 'https://github.com/acme/infra-access/pull/3' }],
    });
    const r = await drive({ playbook: 'p1-access', title: 'Read-only access to staging', inputs: P1_INPUTS, steps: P1_STEPS, cat: catalogue({ autonomy: 'auto' }), extra: { vcs: { fetch: gh.fetch, github: async () => 'ghs_x' } } });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.audit('pr.opened')[0]).toMatchObject({ url: 'https://github.com/acme/infra-access/pull/3' });
    r.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    const [rec] = r.audit('expiry.recorded');
    expect(rec).toMatchObject({ who: 'dana', until: NOW + 30 * DAY, pr: 'https://github.com/acme/infra-access/pull/3' });
    // the daemon's pass over the expiries: once each, also when asked again
    const t = tracker();
    const daemon = new Daemon({ operator: r.op, store: r.store, outbox: autoOutbox(r.store), trackers: [t], now: () => NOW + 24 * DAY });
    await daemon.flush();
    t.posted.length = 0;
    await daemon.tick();
    expect(t.posted.map((x) => x.text)).toEqual(['The access "aws role ReadOnly in acme-staging" for dana ends on 2027-01-16. Then a ticket opens to remove it. To keep it, open a new access request with the reason.']);
    expect(expiryFollowUps(r.store, () => { throw new Error('not twice'); }, NOW + 25 * DAY)).toEqual({ noticed: [], opened: [] });
    const opened: { key: string; title: string; body: string; requester?: string }[] = [];
    expect(expiryFollowUps(r.store, (x) => opened.push(x), NOW + 31 * DAY)).toEqual({ noticed: [], opened: ['PLAT-1-expiry-1'] });
    expect(opened[0]).toMatchObject({ key: 'PLAT-1-expiry-1', title: 'Remove expired access: aws role ReadOnly in acme-staging for dana', requester: 'dana' });
    expect(opened[0]!.body).toContain('delete module "dana_readonly"');
    expect(opened[0]!.body).toContain('https://github.com/acme/infra-access/pull/3');
    expect(expiryFollowUps(r.store, () => { throw new Error('not twice'); }, NOW + 32 * DAY).opened).toEqual([]);
  });

  it('a grant never lasts forever: more than a year is refused, the step blocks', async () => {
    const r = await drive({ playbook: 'p1-access', title: 'access', inputs: P1_INPUTS, steps: { ...P1_STEPS, expiry: [{ tool: 'record_expiry', input: { who: 'dana', what: 'x', until: '2030-01-01', removal: 'y' } }] } });
    r.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('no expiry was recorded') });
  });
});

const P3_INPUTS = [{ name: 'name', value: 'acme/platform-billing' }, { name: 'template', value: 'acme/platform-service-template' }, { name: 'team', value: 'platform' }];
const P3_STEPS: Record<string, ScriptedCall[]> = {
  check: [],
  create: [{ tool: 'create_repository', input: { repo: 'acme/platform-billing', template: 'acme/platform-service-template', team: 'platform', description: 'Billing API' } }],
  protection: [{ tool: 'protect_branch', input: { repo: 'acme/platform-billing', branch: 'main', checks: 'ci / test, ci / lint', approvals: '1' } }],
  pipeline: [
    { tool: 'stage_file', input: { path: '.github/workflows/ci.yml', content: 'name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci && npm test\n' } },
    { tool: 'open_pull_request', input: { base: 'main', branch: 'ci/PLAT-1-pipeline', title: 'Add the CI pipeline from the template', body: 'From acme/platform-service-template. PLAT-1' } },
  ],
};

describe('P3 new repository', () => {
  it('dry-run: every W1 step stops for approval; repository, protection and pipeline are planned, nothing is made', async () => {
    const gh = fakeHost({});
    const r = await drive({ playbook: 'p3-new-repo', title: 'New repo platform-billing', inputs: P3_INPUTS, steps: P3_STEPS, extra: { vcs: { fetch: gh.fetch, github: async () => 'ghs_never' } } });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'create' });
    const stops: string[] = [];
    for (const step of ['create', 'protection', 'pipeline', 'secrets']) {
      expect(r.steps()[step]).toBe('awaiting-approval');
      expect(r.prompts[step]).toBeUndefined();
      stops.push(step);
      r.op.approve('PLAT-1', step, 'platform-lead', 'approved');
      const o = await r.op.run('PLAT-1');
      if (step !== 'secrets') expect(o).toMatchObject({ state: 'AwaitingApproval' });
      else expect(o).toMatchObject({ state: 'Done' });
    }
    expect(r.audit('approval.requested').map((x) => x.step)).toEqual(stops);
    expect(r.steps()).toEqual({ check: 'done', create: 'skipped', protection: 'skipped', pipeline: 'skipped', secrets: 'skipped' });
    expect(r.audit('repo.planned')[0]).toMatchObject({ repo: 'acme/platform-billing', template: 'acme/platform-service-template', team: 'platform', private: true });
    expect(r.audit('protection.planned')[0]).toMatchObject({ repo: 'acme/platform-billing', branch: 'main', checks: ['ci / test', 'ci / lint'], approvals: 1 });
    expect(r.audit('pr.planned')[0]).toMatchObject({ repo: 'acme/platform-billing', files: [{ path: '.github/workflows/ci.yml' }] });
    expect(gh.calls).toEqual([]);
  });

  it('auto: after each approval core makes the repository, protects main and opens the pipeline PR', async () => {
    const gh = fakeHost({
      'POST /repos/acme/platform-service-template/generate': () => [201, { html_url: 'https://github.com/acme/platform-billing' }],
      'PUT /orgs/acme/teams/platform/repos/acme/platform-billing': () => [204, null],
      'PUT /repos/acme/platform-billing/branches/main/protection': () => [200, { url: 'https://api.github.com/repos/acme/platform-billing/branches/main/protection' }],
      'GET /repos/acme/platform-billing': () => [200, { default_branch: 'main' }],
      'GET /repos/acme/platform-billing/git/ref/heads/main': () => [200, { object: { sha: 'f00' } }],
      'POST /repos/acme/platform-billing/git/refs': () => [201, {}],
      'PUT /repos/acme/platform-billing/contents/.github/workflows/ci.yml': () => [201, {}],
      'GET /repos/acme/platform-billing/pulls': () => [200, []],
      'POST /repos/acme/platform-billing/pulls': () => [201, { number: 1, html_url: 'https://github.com/acme/platform-billing/pull/1' }],
    });
    const r = await drive({ playbook: 'p3-new-repo', title: 'New repo platform-billing', inputs: P3_INPUTS, steps: P3_STEPS, cat: catalogue({ autonomy: 'auto' }), extra: { vcs: { fetch: gh.fetch, github: async () => 'ghs_x' } } });
    for (const step of ['create', 'protection', 'pipeline', 'secrets']) {
      expect(r.steps()[step]).toBe('awaiting-approval');
      const before = gh.writes().length;
      r.op.approve('PLAT-1', step, 'platform-lead', 'approved');
      await r.op.run('PLAT-1');
      if (step !== 'secrets') expect(gh.writes().length).toBeGreaterThan(before);
    }
    expect(r.store.getTask('PLAT-1')?.state).toBe('Done');
    expect(gh.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /repos/acme/platform-service-template/generate',
      'PUT /orgs/acme/teams/platform/repos/acme/platform-billing',
      'PUT /repos/acme/platform-billing/branches/main/protection',
      'POST /repos/acme/platform-billing/git/refs',
      'PUT /repos/acme/platform-billing/contents/.github/workflows/ci.yml',
      'POST /repos/acme/platform-billing/pulls',
    ]);
    expect(gh.writes()[0]!.body).toMatchObject({ owner: 'acme', name: 'platform-billing', private: true });
    expect(gh.writes()[2]!.body).toMatchObject({ allow_force_pushes: false, allow_deletions: false, required_status_checks: { strict: true, contexts: ['ci / test', 'ci / lint'] }, required_pull_request_reviews: { required_approving_review_count: 1 } });
    expect(r.audit('repo.created')[0]).toMatchObject({ url: 'https://github.com/acme/platform-billing' });
  });

  it('the repository is bound to the ticket: the agent cannot make another one', async () => {
    const r = await drive({ playbook: 'p3-new-repo', title: 'New repo', inputs: P3_INPUTS, steps: { ...P3_STEPS, create: [{ tool: 'create_repository', input: { repo: 'acme/platform-other', template: 'acme/platform-service-template' } }] } });
    r.op.approve('PLAT-1', 'create', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('no repository was drafted') });
  });
});

describe('the v0.1 playbooks (dry-run)', () => {
  it("each agent works with its own instructions file: the coordinator's at triage, the playbook agent's on its steps", async () => {
    const d = await drive({ playbook: 'p5-red-ci', title: 'CI red on main', inputs: [{ name: 'repo', value: 'acme/platform-payments' }, { name: 'run', value: '4711' }] });
    expect(d.systems.triage).toContain('You triage infrastructure tickets');
    expect(d.systems.triage).toContain('# Your instructions (agent coordinator)');
    expect(d.systems.triage).toContain('You are the coordinator of devops-operator.');
    expect(d.systems.execute).toContain('You are a task agent working ticket PLAT-1');
    expect(d.systems.execute).toContain('# Your instructions (agent ci-fixer)');
    expect(d.systems.execute).toContain("Read the failing run's logs first.");
    expect(d.systems.execute).not.toContain('coordinator of devops-operator');
  });

  it('P6 Terraform change: as before, the apply waits for approval', async () => {
    const r = await drive({ playbook: 'p6-terraform-change', title: 'resize', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }] });
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.steps()).toEqual({ branch: 'skipped', plan: 'done', pr: 'skipped', apply: 'awaiting-approval' });
  });
});
