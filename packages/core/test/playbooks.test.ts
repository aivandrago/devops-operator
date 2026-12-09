import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Operator, ScriptedModel, type Runner, type TriageAnswer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** One playbook from the examples, driven in dry-run with a scripted model: R steps run, W steps do not. */
async function drive(playbook: string, inputs: TriageAnswer['inputs'], title: string) {
  const store = new SqliteStateStore(':memory:');
  const prompts: string[] = [];
  const systems: Record<string, string> = {};
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const model = new ScriptedModel({
    structured: {
      triage: (req) => {
        systems.triage = req.system ?? '';
        return { summary: title, playbook, environment: 'staging', inputs, questions: [], tags: [playbook] };
      },
      plan: (req) => ({
        steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: `detail for ${id}` })),
        risks: [], rollback: 'as in the playbook',
      }),
      report: () => ({ outcome: 'done', summary: `${playbook} (dry run)`, links: [] }),
    },
    agent: (req) => { prompts.push(req.prompt); systems[req.role ?? 'agent'] = req.system ?? ''; return { calls: [], text: 'ok' }; },
    costUsd: 0.01,
  });
  const cat = loadCatalogue(EXAMPLES);
  expect(cat.ok).toBe(true);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 'test' });
  op.intake({ key: 'PLAT-1', title, requester: 'dana' });
  const first = await op.run('PLAT-1');
  const steps = () => Object.fromEntries(store.getSteps('PLAT-1').map((s) => [s.step, s.state]));
  return { store, op, first, steps, prompts, systems, agent: (cat.ofKind('Playbook').find((e) => e.name === playbook)!.resource!.spec as { agent: string }).agent };
}

describe('the v0.1 playbooks (dry-run)', () => {
  it('P5 red CI: reads the logs, waits on the checks, everything that writes is skipped; no approval needed', async () => {
    const r = await drive('p5-red-ci', [{ name: 'repo', value: 'acme/api' }, { name: 'run', value: 'https://github.com/acme/api/actions/runs/1' }], 'CI is red on main');
    expect(r.agent).toBe('ci-fixer');
    expect(r.first).toMatchObject({ state: 'Done' });
    expect(r.steps()).toEqual({ logs: 'done', cause: 'skipped', fix: 'skipped', pr: 'skipped', checks: 'done' });
    expect(r.prompts.some((p) => p.includes('Plan step logs (R)'))).toBe(true);
  });

  it("each agent works with its own instructions file: the coordinator's at triage, the playbook agent's on its steps", async () => {
    const d = await drive('p5-red-ci', [{ name: 'repo', value: 'acme/payments-api' }, { name: 'run', value: '4711' }], 'CI red on main');
    expect(d.systems.triage).toContain('You triage infrastructure tickets');
    expect(d.systems.triage).toContain('# Your instructions (agent coordinator)');
    expect(d.systems.triage).toContain('You are the coordinator of devops-operator.');
    expect(d.systems.execute).toContain('You are a task agent working ticket PLAT-1');
    expect(d.systems.execute).toContain('# Your instructions (agent ci-fixer)');
    expect(d.systems.execute).toContain("Read the failing run's logs first.");
    expect(d.systems.execute).not.toContain('coordinator of devops-operator');
  });

  it('P0 unknown ticket: reads, then stops before acting', async () => {
    const r = await drive('p0-unknown', [], 'Something odd with the VPN');
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'act' });
    expect(r.steps()).toEqual({ read: 'done', questions: 'skipped', proposal: 'skipped', act: 'awaiting-approval' });
  });

  it('P1 access request: the grant waits for approval; the expiry watch comes after', async () => {
    const r = await drive('p1-access', [{ name: 'who', value: 'dana' }, { name: 'what', value: 'aws role ReadOnly in acme-staging' }, { name: 'environment', value: 'staging' }], 'Read-only access to staging');
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(r.steps()).toMatchObject({ check: 'done', branch: 'skipped', pr: 'skipped', apply: 'awaiting-approval' });
    r.op.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    expect(await r.op.run('PLAT-1')).toMatchObject({ state: 'Done' });
    expect(r.steps()).toMatchObject({ apply: 'skipped', expiry: 'skipped' });
  });

  it('P3 new repository: creating it waits for approval', async () => {
    const r = await drive('p3-new-repo', [{ name: 'name', value: 'billing-api' }, { name: 'template', value: 'service-node' }, { name: 'team', value: 'platform' }], 'New repo billing-api');
    expect(r.first).toMatchObject({ state: 'AwaitingApproval', step: 'create' });
    expect(r.steps()).toMatchObject({ check: 'done', create: 'awaiting-approval' });
  });
});
