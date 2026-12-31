import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { StateError } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { Operator, QuotaError, ScriptedModel, type Runner, type Script, type TriageAnswer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** The example catalogue, optionally with the default policy switched to another autonomy. */
function catalogue(autonomy?: 'auto' | 'assisted') {
  if (!autonomy) return loadCatalogue(EXAMPLES);
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', `metadata: { name: default }\nspec:\n  autonomy: ${autonomy}\n`));
  const cat = loadCatalogue(dir);
  expect(cat.ok).toBe(true);
  return cat;
}

const triage = (over: Partial<TriageAnswer> = {}): TriageAnswer => ({
  summary: 'resize the staging node group',
  playbook: 'p6-terraform-change',
  environment: 'staging',
  inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'node group to m7i.xlarge' }],
  questions: [],
  tags: ['node pool resize'],
  ...over,
});

const script = (over: Partial<Script> = {}): Script => ({
  structured: {
    triage: () => triage(),
    plan: (req) => ({
      steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: `detail for ${id}` })),
      risks: ['nodes roll one by one'],
      rollback: 'revert the PR',
    }),
    report: () => ({ outcome: 'done', summary: 'node group resized (dry run)', links: [] }),
  },
  agent: (req) => (req.prompt.includes('Plan step plan')
    ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }], text: 'plan: 0 to add, 1 to change' }
    : req.prompt.includes('Plan step apply')
      ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform apply tf.plan' } }], text: 'tried apply' }
      : { calls: [], text: 'ok' }),
  costUsd: 0.05,
  ...over,
});

function setup(opts: { autonomy?: 'auto' | 'assisted'; script?: Script } = {}) {
  const store = memState();
  const ran: string[][] = [];
  const runner: Runner = async (argv) => { ran.push(argv); return { code: 0, signal: null, stdout: 'Plan: 0 to add, 1 to change, 0 to destroy.', stderr: '', truncated: false, timedOut: false, ms: 5 }; };
  const model = new ScriptedModel(opts.script ?? script());
  const op = new Operator({ store, catalogue: catalogue(opts.autonomy), model, workspace: 'acme', runner, owner: 'test' });
  return { store, op, model, ran };
}

describe('operator loop (dry-run, the M2 acceptance)', () => {
  it('a ticket goes New → Done in dry-run with a plan, and the W1 step stops for approval', async () => {
    const { store, op, ran } = setup();
    expect(op.intake({ key: 'PLAT-7', title: 'Resize staging node group', body: 'please, m7i.xlarge', requester: 'dana' })).toBeDefined();
    expect(op.intake({ key: 'PLAT-7', title: 'again' })).toBeUndefined();

    const first = await op.run('PLAT-7');
    expect(first).toMatchObject({ state: 'AwaitingApproval', step: 'apply', approvers: ['platform-lead'] });
    expect(store.getTask('PLAT-7')).toMatchObject({ state: 'AwaitingApproval', playbook: 'p6-terraform-change', env: 'staging', tier: 'W1' });

    const steps = Object.fromEntries(store.getSteps('PLAT-7').map((s) => [s.step, s.state]));
    expect(steps).toEqual({ branch: 'skipped', plan: 'done', pr: 'skipped', apply: 'awaiting-approval' });
    expect(ran).toEqual([['terraform', 'plan', '-out=tf.plan']]); // only the R step ran

    op.approve('PLAT-7', 'apply', 'platform-lead', 'approved');
    const end = await op.run('PLAT-7');
    expect(end).toMatchObject({ state: 'Done', report: { outcome: 'done' } });
    expect(store.getSteps('PLAT-7').find((s) => s.step === 'apply')!.state).toBe('skipped'); // dry-run: never applied
    expect(ran.length).toBe(1);

    const kinds = store.auditRows().filter((r) => r.task === 'PLAT-7').map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['ticket', 'triage', 'plan', 'approval.requested', 'approval.approved', 'step.dry-run', 'report']));
    expect(store.verifyAudit().ok).toBe(true);
    expect(store.spent('PLAT-7').task).toBeGreaterThan(0);
    expect(store.tagCounts()).toEqual([{ tag: 'node pool resize', tasks: 1 }]);
  });

  it('missing inputs send the task to Clarifying with questions', async () => {
    const { store, op } = setup({ script: script({ structured: { ...script().structured, triage: () => triage({ inputs: [{ name: 'repo', value: 'acme/infra' }] }) } }) });
    op.intake({ key: 'PLAT-8', title: 'make it bigger' });
    const out = await op.run('PLAT-8');
    expect(out.state).toBe('Clarifying');
    expect((out as { questions: string[] }).questions).toEqual(expect.arrayContaining(['What is the environment?', 'What is the change?']));
    expect(store.getTask('PLAT-8')!.state).toBe('Clarifying');
  });

  it('a ticket no playbook fits takes the built-in fallback investigate: read-only, it ends with a report (SPEC §7.3)', async () => {
    const { op, store } = setup({ script: script({ structured: { ...script().structured, triage: () => triage({ playbook: 'none', inputs: [] }) } }) });
    op.intake({ key: 'OPS-1', title: 'something is weird with the VPN' });
    expect(await op.run('OPS-1')).toMatchObject({ state: 'Done' });
    expect(store.getTask('OPS-1')).toMatchObject({ playbook: 'investigate', tier: 'R' });
  });

  it('a rejected step blocks the task', async () => {
    const { op, store } = setup();
    op.intake({ key: 'PLAT-9', title: 'resize', requester: 'dana' });
    await op.run('PLAT-9');
    op.approve('PLAT-9', 'apply', 'platform-lead', 'rejected', 'wait for the freeze to end');
    expect(await op.run('PLAT-9')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('freeze') });
    expect(store.getTask('PLAT-9')!.state).toBe('Blocked');
  });

  it('only listed approvers approve, and four eyes holds on prod', async () => {
    const { op } = setup({ script: script({ structured: { ...script().structured, triage: () => triage({ environment: 'prod', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'prod' }, { name: 'change', value: 'x' }] }) } }) });
    op.intake({ key: 'PLAT-10', title: 'resize prod', requester: 'platform-lead' });
    const out = await op.run('PLAT-10');
    expect(out).toMatchObject({ state: 'AwaitingApproval', fourEyes: true });
    expect(() => op.approve('PLAT-10', (out as { step: string }).step, 'mallory', 'approved')).toThrow(/not an approver/);
    expect(() => op.approve('PLAT-10', (out as { step: string }).step, 'platform-lead', 'approved')).toThrow(StateError);
  });
});

describe('operator loop (auto)', () => {
  it('runs W0 steps, refuses what the agent is not granted, and never applies without the person', async () => {
    const { op, store, ran } = setup({ autonomy: 'auto' });
    op.intake({ key: 'PLAT-11', title: 'resize', requester: 'dana' });
    expect(await op.run('PLAT-11')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(store.getSteps('PLAT-11').filter((s) => s.state === 'done').map((s) => s.step)).toEqual(['branch', 'plan', 'pr']);
    op.approve('PLAT-11', 'apply', 'platform-lead', 'approved');
    await op.run('PLAT-11');
    // terraform apply is not in the agent's allow list: the gate refused it, and the runner never saw it
    expect(ran.every((a) => a[1] !== 'apply')).toBe(true);
    const apply = store.getSteps('PLAT-11').find((s) => s.step === 'apply')!;
    expect(JSON.stringify(apply.result)).toContain('not in this agent');
  });

  it('a quota refusal parks the task instead of failing it', async () => {
    const s = script();
    const { op, store } = setup({ autonomy: 'auto', script: { ...s, agent: () => { throw new QuotaError('5-hour window is used up'); } } });
    const model = (op as unknown as { o: { model: ScriptedModel } }).o.model;
    model.agent = async () => { throw new QuotaError('5-hour window is used up'); };
    op.intake({ key: 'PLAT-12', title: 'resize' });
    expect(await op.run('PLAT-12')).toMatchObject({ state: 'Parked' });
    expect(store.getTask('PLAT-12')!.state).toBe('Executing');
    expect(store.getSteps('PLAT-12').find((x) => x.step === 'branch')!.state).toBe('pending');
  });

  it('stops at the task budget', async () => {
    const { op, store } = setup({ autonomy: 'auto' });
    op.intake({ key: 'PLAT-13', title: 'resize' });
    store.addSpend('PLAT-13', 5);
    expect(await op.run('PLAT-13')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('budget') });
  });
});
