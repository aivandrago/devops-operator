/**
 * Steps core runs itself (`runBy: core` with `run`, SPEC §8.2): the plan step saves a plan file and its hash, the W1
 * apply step runs only on that exact plan after approval, once, with the step's credential for each command alone.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, Operator, ScriptedModel, WorkerPool, type Broker } from '../src/index.js';
import { ShellDocker } from './shell-docker.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const NOW = Date.parse('2026-12-17T10:00:00Z');
const SECRET = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';

const EXTRA = `
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: tf-core, workspace: acme }
spec:
  type: cli
  workdir: repo
  egress: ["registry.terraform.io"]
  tools: [{ name: show, match: "terraform show *", tier: R }]
  deny: ["terraform apply *"]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: tf-apply, workspace: acme }
spec:
  title: Terraform apply by core
  agent: terraform-specialist
  steps:
    - id: plan
      do: core plans
      tier: R
      runBy: core
      credential: aws-nonprod
      run: { server: tf-core, commands: ["terraform plan -input=false -out=tfplan"], planFile: repo/tfplan }
    - id: apply
      do: core applies
      tier: W1
      runBy: core
      credential: aws-nonprod
      run: { server: tf-core, commands: ["terraform apply -input=false tfplan"], plan: plan, verify: ["terraform plan -input=false -detailed-exitcode"], timeout: 20m }
`;

function catalogue(autonomy: 'auto' | 'dry-run' = 'auto'): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-core-run-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  if (autonomy === 'auto') writeFileSync(p, readFileSync(p, 'utf8').replace('spec:\n  environments:', 'spec:\n  autonomy: auto\n  environments:'));
  writeFileSync(join(dir, 'agents/zz-core-run.yaml'), EXTRA);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
  return cat;
}

function setup(o: { autonomy?: 'auto' | 'dry-run'; store?: RecordStateStore; applyOut?: string; applyCode?: number } = {}) {
  const store = o.store ?? memState();
  const ran: string[] = [];
  const docker: ShellDocker = new ShellDocker((argv) => {
    ran.push(argv.join(' '));
    const out = argv.find((a) => a.startsWith('-out='));
    if (out) {
      mkdirSync(join(docker.dir(), 'repo'), { recursive: true });
      writeFileSync(join(docker.dir(), 'repo', out.slice(5)), `plan ${ran.length}`);
    }
    if (argv[1] === 'apply') return { code: o.applyCode ?? 0, stdout: o.applyOut ?? 'Apply complete! Resources: 0 added, 1 changed, 0 destroyed.\n' };
    return { stdout: argv.includes('-detailed-exitcode') ? 'No changes.\n' : 'Plan: 0 to add, 1 to change, 0 to destroy.\n' };
  });
  const workers = new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' });
  const mints: { step: string; name: string }[] = [];
  const revoked: number[] = [];
  let lease = 0;
  const broker = {
    mintForCoreStep: async (_task: string, name: string, step: string) => { mints.push({ step, name }); return { env: { AWS_SECRET_ACCESS_KEY: SECRET }, files: { 'aws/credentials': `key=${SECRET}\n` }, secrets: [SECRET], expiresAt: NOW + 3600_000, lease: ++lease }; },
    revokeLease: async (_task: string, id: number) => { revoked.push(id); },
    revokeTask: async () => [], revokeWorkspace: async () => 0, reload: () => undefined,
  } as unknown as Broker;
  const model = new ScriptedModel({
    structured: {
      triage: () => ({ summary: 'apply', playbook: 'tf-apply', environment: 'staging', inputs: [], questions: [], tags: ['tf-apply'] }),
      plan: () => ({ steps: [{ id: 'plan', detail: '' }, { id: 'apply', detail: '' }], risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'applied', links: [] }),
    },
    agent: () => { throw new Error('no model call in a step core runs'); },
  });
  const op = new Operator({ store, catalogue: catalogue(o.autonomy), model, workspace: 'acme', owner: `test-${Math.random()}`, now: () => NOW, workers, broker });
  const audit = (kind: string) => store.auditOf([kind], { task: 'PLAT-1' }).map((r) => r.data as Record<string, any>);
  const steps = () => Object.fromEntries(store.getSteps('PLAT-1').map((s) => [s.step, s.state]));
  const result = (step: string) => store.getSteps('PLAT-1').find((s) => s.step === step)?.result as { text?: string } | string | undefined;
  return { store, op, docker, ran, mints, revoked, audit, steps, result, model };
}

async function toApproval(s: ReturnType<typeof setup>) {
  s.op.intake({ key: 'PLAT-1', title: 'apply the change', requester: 'dana' });
  const first = await s.op.run('PLAT-1');
  expect(first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
  return first;
}

describe('runBy core: core runs the fixed commands, the model never does', () => {
  it('plans, saves the hash, waits; after approval applies the approved plan once, checks, revokes each credential', async () => {
    const s = setup();
    await toApproval(s);
    expect(s.steps()).toEqual({ plan: 'done', apply: 'awaiting-approval' });
    const [saved] = s.audit('plan.saved');
    expect(saved).toMatchObject({ step: 'plan', file: 'repo/tfplan', dir: 'repo', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(s.audit('approval.requested')[0]).toMatchObject({ step: 'apply', commands: ['terraform apply -input=false tfplan'], plan: { sha256: saved!.sha256 } });

    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(s.audit('approval.approved')[0]).toMatchObject({ step: 'apply', plan: { sha256: saved!.sha256, file: 'repo/tfplan' } });
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(s.ran).toEqual(['terraform plan -input=false -out=tfplan', 'terraform apply -input=false tfplan', 'terraform plan -input=false -detailed-exitcode']);
    expect(s.model.log.filter((x) => x.kind === 'agent')).toEqual([]);

    // audited with command, exit code, duration and the plan hash
    const runs = s.audit('step.core-run');
    expect(runs.map((r) => [r.step, r.phase, r.command, r.code])).toEqual([
      ['plan', 'run', 'terraform plan -input=false -out=tfplan', 0],
      ['apply', 'run', 'terraform apply -input=false tfplan', 0],
      ['apply', 'verify', 'terraform plan -input=false -detailed-exitcode', 0],
    ]);
    expect(runs[1]).toMatchObject({ planHash: saved!.sha256, credential: 'aws-nonprod', ms: expect.any(Number) });
    expect((s.result('apply') as { text: string }).text).toContain('Apply complete!');

    // a credential per command, revoked after it; its file is gone from the worker; env only on those execs
    expect(s.mints).toEqual([{ step: 'plan', name: 'aws-nonprod' }, { step: 'apply', name: 'aws-nonprod' }, { step: 'apply', name: 'aws-nonprod' }]);
    expect(s.revoked).toEqual([1, 2, 3]);
    const timed = s.docker.execs.filter((e) => e.argv[0] === 'timeout');
    expect(timed.every((e) => e.env.includes(`AWS_SECRET_ACCESS_KEY=${SECRET}`))).toBe(true);
    expect(timed[1]!.argv.slice(0, 6)).toEqual(['timeout', '-s', 'TERM', '-k', '10', '1200']);
    expect(timed[1]!.env.some((x) => x.startsWith('HTTPS_PROXY='))).toBe(false); // no egress proxy in this test, nothing invented
    expect(existsSync(join(s.docker.dir(), '.dop/aws/credentials'))).toBe(false);

    // a second core with the same state, as after a crash right after the apply (task and step records not updated):
    // the step's claim is done, so the apply does not run again
    s.store.setTaskState('PLAT-1', 'Executing');
    s.store.setStep({ task: 'PLAT-1', step: 'apply', planVersion: s.store.getPlan('PLAT-1')!.version, tier: 'W1', state: 'running' });
    const again = setup({ store: s.store });
    await again.op.resumeAll();
    expect(again.ran).toEqual([]);
    expect(s.store.getTask('PLAT-1')!.state).toBe('Done');
    expect(s.ran).toHaveLength(3);
  });

  it('retry of a task blocked only by the final check checks again; nothing that writes runs twice', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    await s.op.run('PLAT-1');
    // as if the final check had failed after every step was done
    s.store.setTaskState('PLAT-1', 'Blocked');
    s.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'task.state', data: { from: 'Verifying', to: 'Blocked', reason: 'verification failed' } });
    expect(await s.op.retry('PLAT-1', 'platform-lead')).toMatchObject({ state: 'Done' });
    expect(s.audit('verify.retry')).toHaveLength(1);
    expect(s.ran).toHaveLength(3); // plan, apply, core's check: no second apply
    // blocked for another reason with every step done: still refused
    s.store.setTaskState('PLAT-1', 'Blocked');
    s.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Blocked', reason: 'a person stopped it' } });
    await expect(s.op.retry('PLAT-1', 'platform-lead')).rejects.toThrow(/no failed step/);
  });

  it('the verifier is told the checks core already ran and in which folder', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    await s.op.run('PLAT-1');
    const note = s.op.coreChecks('PLAT-1', { steps: [{ id: 'apply', run: { dir: 'repo/infra' } }] } as never);
    expect(note).toContain('step apply: core ran "terraform plan -input=false -detailed-exitcode" in repo/infra/: exit 0');
    expect(note).not.toContain('-out=tfplan'); // only the checks, not the commands
  });

  it('refuses when the plan file is not the one approved, or the checkout changed since approval', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    writeFileSync(join(s.docker.dir(), 'repo/tfplan'), 'another plan');
    const out = await s.op.run('PLAT-1');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('is not the one approved') });
    expect(s.audit('step.core-run.refused')[0]).toMatchObject({ step: 'apply' });
    expect(s.ran).toEqual(['terraform plan -input=false -out=tfplan']);

    const c = setup();
    c.op.intake({ key: 'PLAT-1', title: 'apply the change', requester: 'dana' });
    c.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'repo.checkout', data: { step: 'x', dir: 'repo', repo: 'acme/infra', ref: 'main', commit: 'a'.repeat(40) } });
    await c.op.run('PLAT-1');
    expect(c.audit('plan.saved')[0]).toMatchObject({ commit: 'a'.repeat(40) });
    c.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    c.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'repo.checkout', data: { step: 'y', dir: 'repo', repo: 'acme/infra', ref: 'main', commit: 'b'.repeat(40) } });
    expect(await c.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('the checkout changed since the approval') });
    expect(c.ran).toHaveLength(1);
  });

  it('plan again: the plan file is gone (new worker), core plans again and the apply needs a NEW approval', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    const [first] = s.audit('plan.saved');
    rmSync(join(s.docker.dir(), 'repo/tfplan'));
    const out = await s.op.run('PLAT-1');
    expect(out).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('is not in the worker any more') });
    expect(s.audit('step.core-run.refused').at(-1)).toMatchObject({ step: 'apply', replan: 'plan' });
    // a plain retry would only be refused again; who may not approve may not plan again either
    await expect(s.op.replanStep('PLAT-1', 'someone', 'apply', ['nobody'])).rejects.toThrow(/may not plan apply again/);

    const again = await s.op.replanStep('PLAT-1', 'platform-lead', 'apply');
    expect(again).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(s.ran).toEqual(['terraform plan -input=false -out=tfplan', 'terraform plan -input=false -out=tfplan']);
    const saved = s.audit('plan.saved');
    expect(saved).toHaveLength(2);
    expect(saved[1]!.sha256).not.toBe(first!.sha256);
    expect(s.audit('step.replan')[0]).toMatchObject({ step: 'plan', apply: 'apply', approvalWithdrawn: true, old: { sha256: first!.sha256 } });
    // the old approval never carries over: a new request with the new hash
    expect(s.store.getApproval('PLAT-1', 'apply', s.store.getPlan('PLAT-1')!.version)).toBeUndefined();
    expect(s.audit('approval.requested').at(-1)).toMatchObject({ step: 'apply', plan: { sha256: saved[1]!.sha256 } });
    expect(s.steps()).toEqual({ plan: 'done', apply: 'awaiting-approval' });

    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(s.audit('approval.approved').at(-1)).toMatchObject({ plan: { sha256: saved[1]!.sha256 } });
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(s.audit('step.core-run').filter((r) => r.step === 'apply' && r.phase === 'run')).toMatchObject([{ planHash: saved[1]!.sha256 }]);
    // once: the apply ran once, a second ask is refused
    await expect(s.op.replanStep('PLAT-1', 'platform-lead', 'apply')).rejects.toThrow(/only a blocked task/);
  });

  it('plan again from the API: the inbox offers it, POST /api/tasks/<key>/replan-step runs it', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    rmSync(join(s.docker.dir(), 'repo/tfplan'));
    await s.op.run('PLAT-1');
    const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-replan-')), 'tokens.json'));
    const lead = tokens.add('platform-lead');
    const api = new ApiServer({ store: s.store, operator: s.op, catalogue: catalogue(), workspace: 'acme', tokens });
    try {
      expect(api.inbox().blocked).toEqual([expect.objectContaining({ task: 'PLAT-1', step: 'apply', replan: 'plan', retry: false, reason: expect.stringContaining('plan again') })]);
      const { port } = await api.listen(0);
      const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${lead}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const r = await post('/api/tasks/PLAT-1/replan-step', { step: 'apply' });
      expect(r.status).toBe(202);
      expect(await r.json()).toEqual({ task: 'PLAT-1', accepted: 'replan-step' });
      await expect.poll(() => s.store.getTask('PLAT-1')!.state).toBe('AwaitingApproval');
      expect(s.audit('step.replan')[0]).toMatchObject({ step: 'plan', apply: 'apply' });
      expect((await post('/api/tasks/PLAT-1/replan-step', { step: 'apply' })).status).toBe(409);
    } finally { await api.close(); }
  });

  it('plan again only after a refusal for the saved plan, never after a failed apply command', async () => {
    const s = setup({ applyCode: 1 });
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Blocked' });
    await expect(s.op.replanStep('PLAT-1', 'platform-lead', 'apply')).rejects.toThrow(/was not refused for its saved plan/);
    expect(s.ran).toHaveLength(2);
  });

  it('plan again after the checkout changed: the new plan records the new commit', async () => {
    const c = setup();
    c.op.intake({ key: 'PLAT-1', title: 'apply the change', requester: 'dana' });
    c.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'repo.checkout', data: { step: 'x', dir: 'repo', repo: 'acme/infra', ref: 'main', commit: 'a'.repeat(40) } });
    await c.op.run('PLAT-1');
    c.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    c.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'repo.checkout', data: { step: 'y', dir: 'repo', repo: 'acme/infra', ref: 'main', commit: 'b'.repeat(40) } });
    expect(await c.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('the checkout changed') });
    expect(await c.op.replanStep('PLAT-1', 'platform-lead', 'plan')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(c.audit('plan.saved').at(-1)).toMatchObject({ commit: 'b'.repeat(40) });
  });

  it('a run that started and never ended is not run again by itself', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    const plan = s.store.getPlan('PLAT-1')!;
    s.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'step.core-run.started', data: { step: 'apply', planVersion: plan.version, commands: [] } });
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('core stopped while this step ran') });
    expect(s.ran).toHaveLength(1);
  });

  it('the kill switch stops it: nothing runs, nothing is minted', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    s.store.addDeny('workspace:acme', 'incident (ops)');
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('blocked by deny entry "workspace:acme"') });
    expect(s.ran).toHaveLength(1);
    expect(s.mints).toHaveLength(1);
  });

  it('a person stopping the task while the command runs ends it', async () => {
    const s = setup();
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    // the apply "runs" until the stop: the fake Docker answers after the stop aborted it
    const exec = s.docker.exec.bind(s.docker);
    s.docker.exec = async (id, req) => {
      if (req.argv[0] === 'timeout' && req.argv.includes('apply')) { await s.op.stop('PLAT-1', 'ops', 'kill switch: incident'); throw new Error('aborted'); }
      return exec(id, req);
    };
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Failed', reason: 'stopped' });
    expect(s.audit('step.core-run').filter((r) => r.step === 'apply')).toMatchObject([{ phase: 'run', code: null }]);
    expect(s.steps()).toMatchObject({ apply: 'failed' });
    expect(s.revoked).toEqual([1, 2]);
  });

  it('dry-run: never runs what writes, shows what would run', async () => {
    const s = setup({ autonomy: 'dry-run' });
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(s.ran).toEqual(['terraform plan -input=false -out=tfplan']);
    expect(s.steps()).toEqual({ plan: 'done', apply: 'skipped' });
    expect(s.result('apply')).toMatch(/^dry-run, nothing ran: core would run "terraform apply -input=false tfplan" with the plan repo\/tfplan \(sha256 [0-9a-f]{12}\), then check "terraform plan -input=false -detailed-exitcode"$/);
    expect(s.audit('step.dry-run')[0]).toMatchObject({ step: 'apply', commands: ['terraform apply -input=false tfplan'] });
  });

  it('a failed command blocks the step; its check does not run', async () => {
    const s = setup({ applyCode: 1 });
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Blocked', reason: 'step apply: "terraform apply -input=false tfplan" failed (exit 1)' });
    expect(s.ran).toHaveLength(2);
    expect(s.revoked).toEqual([1, 2]);
  });

  it('the output is redacted in the task and the audit', async () => {
    const s = setup({ applyOut: `Error: provider said password=hunter2hunter2 and key ${SECRET}\n` });
    await toApproval(s);
    s.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await s.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    const text = (s.result('apply') as { text: string }).text;
    expect(text).toContain('[REDACTED');
    expect(text).not.toContain('hunter2hunter2');
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(s.store.auditRows(1, 1_000_000))).not.toContain(SECRET);
  });
});
