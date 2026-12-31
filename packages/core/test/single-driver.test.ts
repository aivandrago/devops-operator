import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { Operator, ScriptedModel, type Runner, type Script } from '../src/index.js';

// One driver per task (two runs of one task at once): seen live as two plans written seconds apart, the steps of both
// plan versions run side by side and two approval requests for the same step. The autofix replan called the operator
// directly while the loop's next pass started its own run of the now Triaged task.

const T0 = Date.UTC(2026, 11, 30, 10);

function autoCatalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  return loadCatalogue(dir);
}

const script: Script = {
  structured: {
    triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};

const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

/** A model whose calls take a while, like a real one: two runs that start together are both inside a call at once. */
function slowModel(ms = 15) {
  const model = new ScriptedModel(script);
  const structured = model.structured.bind(model);
  const agent = model.agent.bind(model);
  model.structured = (async (req: Parameters<typeof structured>[0]) => { await new Promise((r) => setTimeout(r, ms)); return structured(req); }) as typeof model.structured;
  model.agent = (async (req: Parameters<typeof agent>[0]) => { await new Promise((r) => setTimeout(r, ms)); return agent(req); }) as typeof model.agent;
  return model;
}

function world() {
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = memState({ now });
  const catalogue = autoCatalogue();
  const make = (owner: string, model = slowModel()) => ({ model, op: new Operator({ store, catalogue, model, workspace: 'acme', runner, owner, now, leaseMs: 60_000 }) });
  return { clock, store, make };
}

const kinds = (store: ReturnType<typeof memState>, task: string, kind: string) => store.auditRows().filter((r) => r.task === task && r.kind === kind);

describe('one driver per task', () => {
  it('two runs of one task at once plan it once and ask for the approval once', async () => {
    const { store, make } = world();
    const { op } = make('core-1');
    op.intake({ key: 'OPS-5', title: 'resize' });
    await op.triage('OPS-5');
    expect(store.getTask('OPS-5')!.state).toBe('Triaged');

    // the autofix replan and the loop's pass, started together
    const [a, b] = await Promise.all([op.run('OPS-5'), op.run('OPS-5')]);
    expect(a).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(b).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(kinds(store, 'OPS-5', 'plan')).toHaveLength(1);
    expect(store.getPlan('OPS-5')!.version).toBe(1);
    expect(kinds(store, 'OPS-5', 'approval.requested')).toHaveLength(1);
    // each step of the plan was started once
    expect(kinds(store, 'OPS-5', 'task.state').filter((r) => (r.data as { from?: string }).from === 'Executing' && (r.data as { to?: string }).to === 'Planned')).toHaveLength(0);
    // the lease is given back when the run ends
    expect(store.getClaim('drive:OPS-5')).toBeUndefined();
  });

  it('a task another core drives is parked here, and runs here once that run ended', async () => {
    const { store, make } = world();
    const one = make('core-1');
    const two = make('core-2');
    one.op.intake({ key: 'MCP-23', title: 'resize' });
    await one.op.triage('MCP-23');

    const first = one.op.run('MCP-23');
    await new Promise((r) => setTimeout(r, 5));
    expect(await two.op.run('MCP-23')).toMatchObject({ state: 'Parked', reason: expect.stringContaining('driven by core-1') });
    expect(await first).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(await two.op.run('MCP-23')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(kinds(store, 'MCP-23', 'plan')).toHaveLength(1);
    expect(kinds(store, 'MCP-23', 'approval.requested')).toHaveLength(1);
  });

  it('the lease of a core that died runs out, then the task runs again', async () => {
    const { clock, store, make } = world();
    const { op } = make('core-new');
    op.intake({ key: 'PLAT-40', title: 'resize' });
    await op.triage('PLAT-40');
    store.claimStep('drive:PLAT-40', 'core-dead/1', 60_000);
    expect(await op.run('PLAT-40')).toMatchObject({ state: 'Parked', reason: expect.stringContaining('driven by core-dead') });
    expect(kinds(store, 'PLAT-40', 'plan')).toHaveLength(0);
    clock.t += 61_000;
    expect(await op.run('PLAT-40')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
  });

  it('the approval is asked once per step and plan version, also after a pass that read the step before it waited', async () => {
    const { store, make } = world();
    const { op } = make('core-1');
    op.intake({ key: 'PLAT-41', title: 'resize' });
    expect(await op.run('PLAT-41')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    const v = store.getPlan('PLAT-41')!.version;
    // a pass that read the step's record before it was marked waiting
    store.setStep({ task: 'PLAT-41', step: 'apply', planVersion: v, tier: 'W1', state: 'pending' });
    expect(await op.run('PLAT-41')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    expect(kinds(store, 'PLAT-41', 'approval.requested')).toHaveLength(1);
  });

  it('a plan that comes back after the task moved on is not kept', async () => {
    const { store, make } = world();
    const { op } = make('core-1');
    op.intake({ key: 'PLAT-42', title: 'resize' });
    await op.triage('PLAT-42');
    const p = op.plan('PLAT-42');
    store.setTaskState('PLAT-42', 'Blocked');
    await expect(p).rejects.toThrow('PLAT-42 is Blocked now');
    expect(store.getPlan('PLAT-42')).toBeUndefined();
    expect(store.getTask('PLAT-42')!.state).toBe('Blocked');
  });
});
