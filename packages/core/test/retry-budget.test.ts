import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, raiseTaskBudget, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const script = (costUsd: number): Script => ({
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
  costUsd,
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

/** A task the daily budget stopped between two steps (as CHAT-1 on 12-27): nothing failed, the next step never began. */
async function world(o: { costUsd?: number; dayGone?: boolean } = {}) {
  const clock = { now: Date.UTC(2026, 11, 27, 12) };
  const store = new SqliteStateStore(':memory:', { now: () => clock.now });
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  const op = new Operator({ store, catalogue, model: new ScriptedModel(script(o.costUsd ?? 0.01)), workspace: 'acme', runner, owner: 'budget-test' });
  const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-budget-')), 'api-tokens.json'));
  const lead = tokens.add('platform-lead');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, pollMs: 20, now: () => clock.now });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${lead}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  // the day's budget ($30 in the example Policy) went on other tasks
  if (o.dayGone !== false) store.addSpend('OTHER-1', 30);
  op.intake({ key: 'PLAT-31', title: 'Resize', requester: 'dana' });
  const out = await op.run('PLAT-31');
  return { store, op, call, clock, out };
}
type Blocked = { task: string; step?: string; reason: string; retry: boolean; budget?: { stops: string | null; href: string } };

describe('Retry of a task the budget stopped', () => {
  it('the Inbox offers Retry, off while the budget is still spent; Retry goes on from the step that was cut', async () => {
    const w = await world();
    expect(w.out).toMatchObject({ state: 'Blocked', reason: 'daily budget of $30 is spent' });
    const plan = w.store.getPlan('PLAT-31')!;
    const recs = w.store.getSteps('PLAT-31', plan.version);
    // nothing failed: the budget stopped it before a step began (the first one not done is the one that was cut)
    expect(recs.some((s) => s.state === 'failed' || s.state === 'running')).toBe(false);
    const first = plan.steps.find((s) => !['done', 'skipped'].includes(recs.find((r) => r.step === s.id)?.state ?? 'pending'))!.id;

    // still spent: Retry is offered with the reason and the way to Spend, and the server refuses it with that reason
    const b1 = ((await w.call('GET', '/api/inbox')).json!.blocked as Blocked[]).find((b) => b.task === 'PLAT-31')!;
    expect(b1).toMatchObject({ retry: true, step: first, reason: 'daily budget of $30 is spent', budget: { stops: 'daily budget of $30 is spent', href: '#settings/finance/spend' } });
    const no = await w.call('POST', '/api/tasks/PLAT-31/retry', { step: first });
    expect(no.status).toBe(409);
    expect(no.json!.error).toMatch(/daily budget of \$30 is spent: raise it in Settings → Finance → Spend/);
    await expect(w.op.retry('PLAT-31', 'platform-lead')).rejects.toThrow(/budget of \$30 is spent/);
    expect(w.store.getTask('PLAT-31')!.state).toBe('Blocked');

    // the next day there is budget again: the card says so, Retry resumes from the first step not done
    w.clock.now += 86_400_000;
    const b2 = ((await w.call('GET', '/api/inbox')).json!.blocked as Blocked[]).find((b) => b.task === 'PLAT-31')!;
    expect(b2).toMatchObject({ retry: true, step: first, budget: { stops: null } });
    const ok = await w.call('POST', '/api/tasks/PLAT-31/retry', { step: first });
    expect(ok.status).toBe(202);
    await api!.idle();
    const t = w.store.getTask('PLAT-31')!;
    expect(t.state).not.toBe('Blocked');
    expect(w.store.getSteps('PLAT-31', plan.version).find((s) => s.step === first)!.state).toBe('done');
    const resumed = w.store.auditRows(0, 10_000).filter((r) => r.kind === 'task.resume');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ actor: 'platform-lead', data: { reason: 'budget', step: first, was: 'daily budget of $30 is spent' } });
    // the plan stayed the same one: nothing was planned again
    expect(w.store.getPlan('PLAT-31')!.version).toBe(plan.version);
  });

  it('a retry without a step resumes too; another block reason keeps its own rules', async () => {
    const w = await world();
    w.clock.now += 86_400_000;
    const out = await w.op.retry('PLAT-31', 'platform-lead');
    expect(out.state).not.toBe('Blocked');
    expect(w.store.auditRows(0, 10_000).filter((r) => r.kind === 'task.resume')).toHaveLength(1);
    // not blocked any more: nothing to retry
    await expect(w.op.retry('PLAT-31', 'platform-lead')).rejects.toThrow('only a blocked task');
  });

  it("its own task budget spent: Raise this task's budget, then Retry goes on (the Inbox carries the raise)", async () => {
    // triage and plan cost $3 each: the task budget of $5 (example Policy) is spent before the first step
    const w = await world({ costUsd: 3, dayGone: false });
    expect(w.out).toMatchObject({ state: 'Blocked', reason: 'task budget of $5 is spent' });
    const b1 = ((await w.call('GET', '/api/inbox')).json!.blocked as (Blocked & { budget: { usdPerTask: number; inForce: number; spent: number; raiseUsd: number } })[]).find((b) => b.task === 'PLAT-31')!;
    expect(b1.budget).toMatchObject({ stops: 'task budget of $5 is spent', usdPerTask: 5, inForce: 5, raiseUsd: 5 });
    expect(b1.budget.spent).toBeGreaterThanOrEqual(5);
    await expect(w.op.retry('PLAT-31', 'platform-lead')).rejects.toThrow(/task budget of \$5 is spent/);
    raiseTaskBudget(w.store, { task: 'PLAT-31', usd: 5, by: 'platform-lead', usdPerTask: 5, via: 'inbox' });
    const b2 = ((await w.call('GET', '/api/inbox')).json!.blocked as Blocked[]).find((b) => b.task === 'PLAT-31')!;
    expect(b2.budget!.stops).toBeNull();
    const first = b2.step!;
    const ok = await w.call('POST', '/api/tasks/PLAT-31/retry', { step: first });
    expect(ok.status).toBe(202);
    await api!.idle();
    const plan = w.store.getPlan('PLAT-31')!;
    expect(w.store.getSteps('PLAT-31', plan.version).find((s) => s.step === first)!.state).toBe('done');
    expect(w.store.auditRows(0, 10_000).filter((r) => r.kind === 'task.resume')).toHaveLength(1);
  });
});
