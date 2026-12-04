import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Operator, QuotaError, ScriptedModel, Watcher, type Runner, type Script } from '../src/index.js';

const T0 = Date.UTC(2026, 11, 4, 9);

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

function world() {
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new SqliteStateStore(':memory:', { now });
  const catalogue = autoCatalogue();
  const watcher = new Watcher({ store, deps: { fetch: async () => { throw new Error('no network in this test'); } }, notify: () => {}, now });
  const make = (owner: string, model = new ScriptedModel(script)) => ({ model, op: new Operator({ store, catalogue, model, workspace: 'acme', runner, owner, watcher, now, leaseMs: 60_000 }) });
  return { clock, store, watcher, make };
}

describe('Claude quota watch', () => {
  it('a quota refusal parks the step on an "until" watch and resumes it when the window opens, with no model calls in between', async () => {
    const { clock, store, watcher, make } = world();
    const { op, model } = make('core-1');
    let out = true;
    const real = model.agent.bind(model);
    model.agent = async (req) => { if (out) throw new QuotaError('5-hour window is used up', 40 * 60_000); return real(req); };
    op.intake({ key: 'PLAT-30', title: 'resize' });

    const parked = await op.run('PLAT-30');
    expect(parked).toMatchObject({ state: 'Parked', reason: expect.stringContaining('resumes at 2026-12-04T09:40:00.000Z') });
    expect(store.getSteps('PLAT-30').find((s) => s.step === 'branch')!.state).toBe('waiting');
    const w = store.listWatches({ task: 'PLAT-30', status: 'active' })[0]!;
    expect(w).toMatchObject({ kind: 'until', nextAt: T0 + 40 * 60_000 });

    const calls = model.log.length;
    clock.t += 20 * 60_000;
    expect(await watcher.tick()).toEqual([]); // not due: the first check is at the window
    expect(await op.run('PLAT-30')).toMatchObject({ state: 'Waiting', what: 'until' });
    expect(model.log.length).toBe(calls);

    out = false;
    clock.t += 20 * 60_000;
    expect(await watcher.tick()).toMatchObject([{ outcome: 'fired', task: 'PLAT-30' }]);
    expect(await op.run('PLAT-30')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    const resumed = model.log.filter((l) => l.kind === 'agent' && l.prompt.includes('Plan step branch'));
    expect(resumed.at(-1)!.prompt).toContain('quota ran out; the window is open again');
    expect(store.auditRows().map((r) => r.kind)).toContain('quota.parked');
  });
});

describe('resume after a restart', () => {
  it('a step that was running when the process died is taken over after its lease, once', async () => {
    const { clock, store, make } = world();
    const first = make('core-dead');
    first.op.intake({ key: 'PLAT-31', title: 'resize' });
    await first.op.triage('PLAT-31');
    const plan = await first.op.plan('PLAT-31');
    // the dead process had claimed "branch" and was running it
    store.claimStep(`PLAT-31#${plan.version}#branch`, 'core-dead', 60_000);
    store.setStep({ task: 'PLAT-31', step: 'branch', planVersion: plan.version, tier: 'W0', state: 'running' });
    store.setTaskState('PLAT-31', 'Executing');

    const { op, model } = make('core-new');
    expect(await op.resumeAll()).toMatchObject({ 'PLAT-31': { state: 'Parked', reason: expect.stringContaining('held by core-dead') } });
    expect(model.log.filter((l) => l.kind === 'agent').length).toBe(0);

    clock.t += 61_000;
    expect(await op.resumeAll()).toMatchObject({ 'PLAT-31': { state: 'AwaitingApproval', step: 'apply' } });
    expect(store.getClaim(`PLAT-31#${plan.version}#branch`)).toMatchObject({ owner: 'core-new', fence: 2, state: 'done' });
    expect(store.auditRows().filter((r) => r.kind === 'resume').length).toBe(2);
  });

  it('resumes every unfinished task and leaves the ones waiting for a person alone', async () => {
    const { store, make } = world();
    const { op } = make('core-1');
    op.intake({ key: 'PLAT-32', title: 'new one' });
    op.intake({ key: 'PLAT-33', title: 'asked a question' });
    store.setTaskState('PLAT-33', 'Clarifying');
    op.intake({ key: 'PLAT-34', title: 'done' });
    store.setTaskState('PLAT-34', 'Done');
    const out = await make('core-2').op.resumeAll();
    expect(Object.keys(out)).toEqual(['PLAT-32']);
    expect(out['PLAT-32']).toMatchObject({ state: 'AwaitingApproval' });
  });
});
