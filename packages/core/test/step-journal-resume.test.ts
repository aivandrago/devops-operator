/**
 * The step journal end to end (SPEC §5.7.5): core is cut off in the middle of an agent step (the model session dies
 * after a changing call, or during one), and the step is started again by another core that takes the claim over.
 *
 * - after a changing call that returned: the command ran ONCE, the new session's prompt carries the recap, and the
 *   identical call gets the recorded result (journal.replayed);
 * - during a changing call (an intent, no result): the step blocks for a person with a Needs-you item that names the
 *   call; nothing runs again; Retry starts a new attempt;
 * - an approved W1 ssh step: a re-run never sends the approved command a second time;
 * - the journal keeps the arguments and the results redacted.
 * Sample data only.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { ShellDocker } from './shell-docker.js';
import {
  ApiServer, ApiTokens, Operator, ScriptedModel, WorkerPool, generateSshKey,
  type AgentRequest, type AgentResult, type Runner, type Script, type ScriptedCall, type SshRunRequest, type SshRunner,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const T0 = Date.parse('2026-12-31T09:00:00Z');
const LEASE = 15 * 60_000;
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const HOSTKEY = generateSshKey('example').publicKey.split(' ').slice(0, 2).join(' ');
/** A token-shaped secret in a command and in its output: the journal must never keep it. */
const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789';

const EXTRA = `${M} ToolServer
metadata: { name: kube-cli, workspace: acme }
spec:
  type: cli
  tools:
    - { name: get,   match: "kubectl get *",   tier: R }
    - { name: apply, match: "kubectl apply *", tier: W0 }
    - { name: job,   match: "kubectl create job *", tier: W0 }
    - { name: commit, match: "git commit -m *", tier: W0 }
    - { name: push,  match: "git push origin *", tier: W0 }
    - { name: drop,  match: "kubectl delete *", tier: W1 }
---
${M} Agent
metadata: { name: kube-agent, workspace: acme }
spec: { role: task, model: sonnet-exec, instructions: "You change the cluster.\\nRead first.", tools: [{ server: kube-cli, allow: [get, apply, job, commit, push] }] }
---
${M} Playbook
metadata: { name: kube-apply, workspace: acme }
spec:
  title: Apply a manifest
  agent: kube-agent
  steps:
    - { id: change, do: "apply the manifest and start the migration job", tier: W0 }
  verify: ["the job ran"]
---
${M} Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
${M} ToolServer
metadata: { name: hosts, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: example, address: example.example.com, user: dop, hostKeys: ["${HOSTKEY}"] }
---
${M} Agent
metadata: { name: server-agent, workspace: acme }
spec: { role: task, model: sonnet-exec, instructions: "You look after servers.\\nRead first.", tools: [{ server: hosts, allow: [run] }] }
`;

const APPLY = { tool: 'run', input: { server: 'kube-cli', command: 'kubectl apply -f job.yaml' } };
const JOB = { tool: 'run', input: { server: 'kube-cli', command: `kubectl create job migrate --image=registry.example.com/m:1 -- run --token=${TOKEN}` } };
const GET = { tool: 'run', input: { server: 'kube-cli', command: 'kubectl get pods' } };
const PRUNE = ['docker', 'builder', 'prune', '-f'];
const DF = ['df', '-h', '/'];
const ssh = (argv: string[], why = 'free space on the root disk') => ({ tool: 'ssh_run', input: { host: 'example', argv: JSON.stringify(argv), why } });

const gitIn = (dir: string, args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', dir, ...args], { stdio: 'pipe' });
/** A fake Docker whose every new worker folder is a git repository with one commit. */
class GitDocker extends ShellDocker {
  constructor(private readonly files: Record<string, string>, commands: ConstructorParameters<typeof ShellDocker>[0]) { super(commands); }
  override async create(spec: Parameters<ShellDocker['create']>[0]) {
    const id = await super.create(spec);
    const d = this.root.get(id)!;
    gitIn(d, ['init', '-q']);
    gitIn(d, ['commit', '--allow-empty', '-q', '-m', 'base']);
    for (const [f, c] of Object.entries(this.files)) writeFileSync(join(d, f), c);
    return id;
  }
}

/** A model session that core loses: its calls run, then the session ends without an answer (the process died). */
class Killed extends Error {}

/**
 * One store and one clock, several cores over time: `make(owner)` is a core process. `crash`: the next execute session
 * of a step whose prompt has this text makes its calls, then dies.
 */
function world(o: { stepCalls: (req: AgentRequest, n: number) => ScriptedCall[]; hang?: (argv: string[]) => boolean; workers?: boolean; files?: Record<string, string> }) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-journal-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'zz-journal.yaml'), EXTRA);
  const pol = join(dir, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  const catalogue = loadCatalogue(dir);
  expect(catalogue.invalid.flatMap((e) => e.errors)).toEqual([]);
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = memState({ now });
  const ran: string[] = [];
  const sshRan: string[] = [];
  const hung: (() => void)[] = [];
  const out = (argv: string[]) => (argv.includes('apply') ? `deployment.apps/web configured token=${TOKEN}\n` : 'ok\n');
  const runner: Runner = (argv) => {
    ran.push(argv.join(' '));
    if (o.hang?.(argv)) return new Promise((resolve) => { hung.push(() => resolve({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 })); });
    return Promise.resolve({ code: 0, signal: null, stdout: out(argv), stderr: '', truncated: false, timedOut: false, ms: 1 });
  };
  // with workers: a real folder per worker that is a git repository; the agent's commands are answered here, a
  // `git commit` makes a real commit (HEAD moves), everything else is only recorded
  const docker: GitDocker | undefined = o.workers ? new GitDocker(o.files ?? {}, (argv) => {
    ran.push(argv.join(' '));
    if (argv[0] === 'git' && argv[1] === 'commit') gitIn(docker!.dir(), ['commit', '--allow-empty', '-q', '-m', 'agent commit']);
    return { stdout: out(argv) };
  }) : undefined;
  const workers = docker ? new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }) : undefined;
  const sshRunner: SshRunner = {
    run(r: SshRunRequest) {
      sshRan.push(r.argv.join(' '));
      if (o.hang?.(r.argv)) return new Promise(() => undefined);
      return Promise.resolve({ code: 0, stdout: 'Total reclaimed space: 12GB\n', stderr: '', timedOut: false, truncated: false, ms: 1 });
    },
    async keyscan() { return ''; },
  };
  const reqs: AgentRequest[] = [];
  let crash: string | undefined;
  let dying = false;
  const script: Script = {
    structured: {
      triage: (req) => /DiskSpaceHigh/.test(req.prompt)
        ? { summary: 'disk', playbook: 'none', environment: 'unknown', inputs: [{ name: 'host', value: 'example' }], questions: [], tags: [] }
        : { summary: 'apply', playbook: 'kube-apply', environment: 'staging', inputs: [], questions: [], tags: [] },
      plan: (req) => ({
        steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum
          .map((id) => ({ id, detail: id === 'cleanup' ? `On example run \`${PRUNE.join(' ')}\` and nothing else.` : id })),
        risks: [], rollback: 'nothing',
      }),
      report: () => ({ outcome: 'done', summary: 'done', links: [] }),
    },
    agent: (req) => {
      reqs.push(req);
      if (req.role === 'verify') return { calls: [], text: 'PASS' };
      const n = reqs.filter((r) => r.role === 'execute' && r.prompt.split('\n')[0] === req.prompt.split('\n')[0]).length;
      // the session that dies never reports its outcome
      return { calls: o.stepCalls(req, n), text: 'working', ...(dying ? { outcome: 'none' as const } : {}) };
    },
  };
  const key = generateSshKey().privateKey;
  const make = (owner: string) => {
    const model = new ScriptedModel(script);
    const real = model.agent.bind(model);
    model.agent = async (req): Promise<AgentResult> => {
      const dies = !!crash && req.role === 'execute' && req.prompt.includes(crash);
      if (dies) { crash = undefined; dying = true; }
      let r: AgentResult;
      try { r = await real(req); } finally { dying = false; }
      if (dies) throw new Killed('core was killed in the middle of the step');
      return r;
    };
    return new Operator({ store, catalogue, model, workspace: 'acme', owner, runner, now, leaseMs: LEASE, ssh: { runner: sshRunner, key: () => key }, ...(workers ? { workers } : {}) });
  };
  return { store: store as RecordStateStore, catalogue, clock, ran, sshRan, hung, reqs, make, crashAt: (text: string) => { crash = text; }, folder: () => docker!.dir() };
}

const steps = (reqs: AgentRequest[], step: string) => reqs.filter((r) => r.role === 'execute' && r.prompt.startsWith(`Plan step ${step} `));

describe('core killed after a changing call: the call ran once, the next session gets the recap', () => {
  it('a W0 run step: claim taken over by another core, the identical apply is given back, not run again', async () => {
    const w = world({ stepCalls: (_req, n) => (n === 1 ? [GET, APPLY] : [GET, APPLY, JOB]) });
    const first = w.make('core-a');
    first.intake({ key: 'OPS-1', title: 'apply the job manifest' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-1')).rejects.toThrow(Killed);
    // the dead core left the step running, its claim held, the apply journaled with its result
    const plan = w.store.getPlan('OPS-1')!;
    expect(w.store.getSteps('OPS-1', plan.version).find((s) => s.step === 'change')?.state).toBe('running');
    const before = w.store.journalOf('OPS-1', plan.version, 'change');
    expect(before.map((r) => [r.n, r.tool, r.target, r.tier, r.state])).toEqual([[1, 'run', 'kube-cli', 'W0', 'done']]);
    expect(w.ran.filter((c) => c.startsWith('kubectl apply'))).toHaveLength(1);

    // another core: the claim is held until its lease runs out, then taken over (fence 2)
    const second = w.make('core-b');
    expect(await second.run('OPS-1')).toMatchObject({ state: 'Parked', reason: expect.stringContaining('held by core-a') });
    w.clock.t += LEASE + 1000;
    expect(await second.run('OPS-1')).toMatchObject({ state: 'Done' });

    // ONCE: the apply did not run again; the read ran again (reads are not journaled); the new write ran
    expect(w.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(1);
    expect(w.ran.filter((c) => c === 'kubectl get pods')).toHaveLength(2);
    expect(w.ran.filter((c) => c.startsWith('kubectl create job'))).toHaveLength(1);
    const sessions = steps(w.reqs, 'change');
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.prompt).not.toContain('Core keeps a journal');
    expect(sessions[1]!.prompt).toContain('This step started before and was cut off (core stopped or restarted)');
    expect(sessions[1]!.prompt).toContain('1. run on kube-cli: kubectl apply -f job.yaml → done at');
    const replayed = w.store.auditRows().filter((r) => r.kind === 'journal.replayed');
    expect(replayed.map((r) => r.data)).toEqual([expect.objectContaining({ step: 'change', n: 1, tool: 'run', target: 'kube-cli', tier: 'W0', state: 'done' })]);
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.recap').map((r) => r.data)).toEqual([expect.objectContaining({ step: 'change', calls: 1 })]);
    expect(w.store.getClaim(`OPS-1#${plan.version}#change`)).toMatchObject({ owner: 'core-b', fence: 2, state: 'done' });
    // the journal: the apply of the first session, the job of the second; the replay is not a new row
    const after = w.store.journalOf('OPS-1', plan.version, 'change');
    expect(after.map((r) => [r.n, r.fence, r.state, r.session === before[0]!.session])).toEqual([[1, 1, 'done', true], [2, 2, 'done', false]]);
  });

  it('the same core restarted at once (the same owner wins its claim back): the same rules', async () => {
    const w = world({ stepCalls: () => [APPLY] });
    const first = w.make('core-1');
    first.intake({ key: 'OPS-2', title: 'apply the job manifest' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-2')).rejects.toThrow(Killed);
    expect(await w.make('core-1').run('OPS-2')).toMatchObject({ state: 'Done' });
    expect(w.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(1);
    expect(steps(w.reqs, 'change')[1]!.prompt).toContain('kubectl apply -f job.yaml → done');
  });

  it('a call made twice before is given back twice; a third identical call runs', async () => {
    const w = world({ stepCalls: (_r, n) => (n === 1 ? [APPLY, APPLY] : [APPLY, APPLY, APPLY]) });
    const first = w.make('core-1');
    first.intake({ key: 'OPS-3', title: 'apply the job manifest' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-3')).rejects.toThrow(Killed);
    expect(await w.make('core-1').run('OPS-3')).toMatchObject({ state: 'Done' });
    expect(w.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(3);
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.replayed')).toHaveLength(2);
  });
});

describe('core killed during a changing call: the step blocks for a person', () => {
  it('an intent with no result: blocked, the Needs-you item names the call, nothing runs again; Retry starts afresh', async () => {
    // the first apply never returns (core dies while it runs); after the retry it does
    let hangs = 1;
    const w = world({ stepCalls: () => [GET, APPLY], hang: (argv) => argv[1] === 'apply' && hangs-- > 0 });
    const first = w.make('core-a');
    first.intake({ key: 'OPS-4', title: 'apply the job manifest' });
    // the apply never returns: core dies while it runs (the promise is left behind, as a killed process leaves it)
    void first.run('OPS-4').catch(() => undefined);
    await expect.poll(() => w.ran.filter((c) => c.startsWith('kubectl apply')).length).toBe(1);
    const plan = w.store.getPlan('OPS-4')!;
    expect(w.store.journalOf('OPS-4', plan.version, 'change').map((r) => [r.n, r.state])).toEqual([[1, 'intent']]);

    w.clock.t += LEASE + 1000;
    const second = w.make('core-b');
    const out = await second.run('OPS-4');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('run on kube-cli: kubectl apply -f job.yaml') });
    expect((out as { reason: string }).reason).toMatch(/^step change blocked: core stopped during a changing call of this step, so it may have run, or half ran/);
    // no model session, no command: the read is not run again either, the step stops before its tools exist
    expect(steps(w.reqs, 'change')).toHaveLength(1);
    expect(w.ran.filter((c) => c.startsWith('kubectl apply'))).toHaveLength(1);
    expect(w.ran.filter((c) => c === 'kubectl get pods')).toHaveLength(1);
    expect(w.store.getTask('OPS-4')!.state).toBe('Blocked');
    expect(w.store.getSteps('OPS-4', plan.version).find((s) => s.step === 'change')).toMatchObject({ state: 'failed', result: { outcome: 'blocked', by: 'core', inDoubt: { n: 1, tool: 'run', target: 'kube-cli', call: 'run on kube-cli: kubectl apply -f job.yaml' } } });
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.in-doubt').map((r) => r.data)).toEqual([expect.objectContaining({ step: 'change', n: 1, tool: 'run', call: 'run on kube-cli: kubectl apply -f job.yaml' })]);
    // Needs you: the blocked task with the step, the reason naming the call, and Retry
    const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-journal-api-')), 'tokens.json'));
    const api = new ApiServer({ store: w.store, operator: second, catalogue: w.catalogue, workspace: 'acme', tokens });
    expect(api.inbox().blocked).toEqual([expect.objectContaining({ task: 'OPS-4', step: 'change', outcome: 'blocked', retry: true, reason: expect.stringContaining('kubectl apply -f job.yaml') })]);

    // a person looked and retries: a new attempt, the old intent no longer counts, the apply runs (the person's call)
    expect(await second.retry('OPS-4', 'platform-lead', 'change')).toMatchObject({ state: 'Done' });
    expect(w.ran.filter((c) => c.startsWith('kubectl apply'))).toHaveLength(2);
    expect(steps(w.reqs, 'change')[1]!.prompt).not.toContain('Core keeps a journal');
  });
});

describe('approval: a re-run of an approved step never sends the approved command again', () => {
  const body = 'The root disk of example is 91% full.';
  async function approved(w: ReturnType<typeof world>, key: string, owner: string) {
    const op = w.make(owner);
    op.intake({ key, title: 'Ops: DiskSpaceHigh on example: disk 91% full', body }, 'ops');
    expect(await op.run(key)).toMatchObject({ state: 'AwaitingApproval' });
    op.approve(key, 'cleanup', 'platform-lead', 'approved');
    return op;
  }

  it('cut off after the approved ssh command returned: the second session gets its recorded result', async () => {
    const w = world({ stepCalls: (req) => (req.prompt.includes('Plan step cleanup') ? [ssh(DF), ssh(PRUNE), ssh(DF)] : []) });
    const first = await approved(w, 'OPS-7', 'core-a');
    w.crashAt('Plan step cleanup');
    await expect(first.run('OPS-7')).rejects.toThrow(Killed);
    expect(w.sshRan.filter((c) => c === PRUNE.join(' '))).toHaveLength(1);
    w.clock.t += LEASE + 1000;
    // the agent words its why differently the second time: the same call all the same
    const w2 = w.make('core-b');
    const out = await w2.run('OPS-7');
    expect(out.state).not.toBe('Blocked');
    expect(w.sshRan.filter((c) => c === PRUNE.join(' '))).toHaveLength(1);
    expect(w.sshRan.filter((c) => c === DF.join(' '))).toHaveLength(4);
    const cleanup = steps(w.reqs, 'cleanup');
    expect(cleanup).toHaveLength(2);
    expect(cleanup[1]!.prompt).toContain('ssh_run on example: ["docker","builder","prune","-f"] → done');
    expect(cleanup[1]!.prompt).toContain('Total reclaimed space: 12GB');
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.replayed').map((r) => r.data)).toEqual([expect.objectContaining({ step: 'cleanup', tool: 'ssh_run', target: 'example', tier: 'W1' })]);
    // the reads were never journaled
    const plan = w.store.getPlan('OPS-7')!;
    expect(w.store.journalOf('OPS-7', plan.version, 'cleanup').map((r) => [r.tool, r.tier, JSON.parse(r.args).argv])).toEqual([['ssh_run', 'W1', PRUNE]]);
    expect(w.store.auditRows().filter((r) => r.kind === 'ssh.ran' && (r.data as { argv: string[] }).argv.join(' ') === PRUNE.join(' '))).toHaveLength(1);
  });

  it('cut off while the approved ssh command ran: blocked for a person, never sent again', async () => {
    const w = world({ stepCalls: (req) => (req.prompt.includes('Plan step cleanup') ? [ssh(PRUNE)] : []), hang: (argv) => argv.join(' ') === PRUNE.join(' ') });
    const first = await approved(w, 'OPS-8', 'core-a');
    void first.run('OPS-8').catch(() => undefined);
    await expect.poll(() => w.sshRan.length).toBe(1);
    w.clock.t += LEASE + 1000;
    const out = await w.make('core-b').run('OPS-8');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('ssh_run on example: ["docker","builder","prune","-f"]') });
    expect(w.sshRan).toEqual([PRUNE.join(' ')]);
  });
});

describe('the journal keeps no secret', () => {
  it('arguments and results are redacted; only the hash is of the raw call', async () => {
    const w = world({ stepCalls: () => [APPLY, JOB] });
    const op = w.make('core-1');
    op.intake({ key: 'OPS-9', title: 'apply the job manifest' });
    expect(await op.run('OPS-9')).toMatchObject({ state: 'Done' });
    const plan = w.store.getPlan('OPS-9')!;
    const rows = w.store.journalOf('OPS-9', plan.version, 'change');
    expect(rows.map((r) => r.state)).toEqual(['done', 'done']);
    const kept = JSON.stringify(rows);
    expect(kept).not.toContain(TOKEN);
    expect(rows[0]!.result).toContain('deployment.apps/web configured');
    expect(rows[0]!.result).toMatch(/\[REDACTED/);
    expect(rows[1]!.args).toMatch(/--token=\[REDACTED/);
    // and in the store's own rows, as they are written
    expect(JSON.stringify(w.store.profile.rows.t('step_journal').all())).not.toContain(TOKEN);
  });
});

const PUSH = { tool: 'run', input: { server: 'kube-cli', command: 'git push origin fix-1' } };
const COMMIT = { tool: 'run', input: { server: 'kube-cli', command: 'git commit -m second' } };
const applyF = (f: string) => ({ tool: 'run', input: { server: 'kube-cli', command: `kubectl apply -f ${f}` } });
const rerun = (c: ScriptedCall, why: string): ScriptedCall => ({ tool: c.tool, input: { ...c.input, rerun: why } });

describe('the state a command depends on is part of the call: a needed re-run is never hidden', () => {
  it('git push: the same HEAD is given back; a push after a new commit is another call and runs', async () => {
    const w = world({ workers: true, stepCalls: (_r, n) => (n === 1 ? [PUSH] : [PUSH, COMMIT, PUSH]) });
    const first = w.make('core-a');
    first.intake({ key: 'OPS-11', title: 'push the fix' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-11')).rejects.toThrow(Killed);
    w.clock.t += LEASE + 1000;
    expect(await w.make('core-b').run('OPS-11')).toMatchObject({ state: 'Done' });
    // the first push of the second session is the same call (HEAD unchanged): given back; after the commit it runs
    expect(w.ran.filter((c) => c === 'git push origin fix-1')).toHaveLength(2);
    expect(w.ran.filter((c) => c.startsWith('git commit'))).toHaveLength(1);
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.replayed').map((r) => (r.data as { n: number }).n)).toEqual([1]);
    const plan = w.store.getPlan('OPS-11')!;
    const rows = w.store.journalOf('OPS-11', plan.version, 'change');
    expect(rows.map((r) => JSON.parse(r.args).command)).toEqual(['git push origin fix-1', 'git commit -m second', 'git push origin fix-1']);
    expect(rows[0]!.argsHash).not.toBe(rows[2]!.argsHash);
  });

  it('kubectl apply -f: a manifest edited since is another call and runs; an unchanged one is given back', async () => {
    const w = world({ workers: true, files: { 'job.yaml': 'v1', 'other.yaml': 'same' }, stepCalls: () => [applyF('job.yaml'), applyF('other.yaml')] });
    const first = w.make('core-a');
    first.intake({ key: 'OPS-12', title: 'apply the manifests' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-12')).rejects.toThrow(Killed);
    // a person (or the agent's own edit) changes one manifest before the step starts again
    writeFileSync(join(w.folder(), 'job.yaml'), 'v2');
    w.clock.t += LEASE + 1000;
    expect(await w.make('core-b').run('OPS-12')).toMatchObject({ state: 'Done' });
    expect(w.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(2);
    expect(w.ran.filter((c) => c === 'kubectl apply -f other.yaml')).toHaveLength(1);
  });
});

describe('rerun: the agent runs a journaled call again, on purpose', () => {
  it('after the recap: it runs, audited as journal.rerun with its reason', async () => {
    const w = world({ stepCalls: (_r, n) => (n === 1 ? [APPLY] : [rerun(APPLY, 'someone rolled the deployment back since')]) });
    const first = w.make('core-a');
    first.intake({ key: 'OPS-13', title: 'apply the job manifest' });
    w.crashAt('Plan step change');
    await expect(first.run('OPS-13')).rejects.toThrow(Killed);
    w.clock.t += LEASE + 1000;
    expect(await w.make('core-b').run('OPS-13')).toMatchObject({ state: 'Done' });
    expect(w.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(2);
    expect(steps(w.reqs, 'change')[1]!.prompt).toContain('add "rerun" to the call with one sentence why');
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.rerun').map((r) => [r.actor, r.data])).toEqual([['task-agent', expect.objectContaining({ step: 'change', n: 1, tool: 'run', tier: 'W0', reason: 'someone rolled the deployment back since' })]]);
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.replayed')).toEqual([]);
    // the re-run is journaled like any call, and rerun is not part of its identity
    const plan = w.store.getPlan('OPS-13')!;
    const rows = w.store.journalOf('OPS-13', plan.version, 'change');
    expect(rows.map((r) => [r.n, r.state])).toEqual([[1, 'done'], [2, 'done']]);
    expect(rows[0]!.argsHash).toBe(rows[1]!.argsHash);
  });

  it('without a recap it is refused and nothing runs; with one it still goes through the gate', async () => {
    const w = world({ stepCalls: () => [rerun(APPLY, 'just in case')] });
    const op = w.make('core-1');
    op.intake({ key: 'OPS-14', title: 'apply the job manifest' });
    await op.run('OPS-14');
    expect(w.ran.filter((c) => c.startsWith('kubectl apply'))).toEqual([]);
    expect(w.store.auditRows().filter((r) => r.kind === 'journal.rerun')).toEqual([]);

    const DROP = { tool: 'run', input: { server: 'kube-cli', command: 'kubectl delete ns web' } };
    const g = world({ stepCalls: (_r, n) => (n === 1 ? [APPLY] : [rerun(DROP, 'clean up'), rerun(APPLY, 'rolled back')]) });
    const a = g.make('core-a');
    a.intake({ key: 'OPS-15', title: 'apply the job manifest' });
    g.crashAt('Plan step change');
    await expect(a.run('OPS-15')).rejects.toThrow(Killed);
    g.clock.t += LEASE + 1000;
    await g.make('core-b').run('OPS-15');
    // the W1 delete is not offered by the agent's allow list: refused by the gate, rerun or not
    expect(g.ran.filter((c) => c.startsWith('kubectl delete'))).toEqual([]);
    expect(g.ran.filter((c) => c === 'kubectl apply -f job.yaml')).toHaveLength(2);
  });
});
