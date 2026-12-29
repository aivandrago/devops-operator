import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore, TASK_TIMES_FROM, type TaskState, type TaskTimes } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Estimates, Operator, ScriptedModel, biasOf, confidenceOf, durText, estimate, estimateAccuracy, etaText, etaView, move, quantile, remainingOf, withoutOutliers, sampleOf,
} from '../src/index.js';

const MIN = 60_000;
let seq = 0;
/** A finished task: machine minutes split over the stages, people's minutes on approval. */
function run(o: { playbook?: string; service?: string; minutes: number; people?: number; outcome?: 'Done' | 'Failed'; stopped?: boolean; ended?: number; est?: number }): TaskTimes {
  const m = o.minutes * MIN;
  const ended = o.ended ?? 1_000_000_000 + ++seq * MIN;
  return {
    task: `T-${++seq}`, workspace: 'acme', ...(o.playbook ? { playbook: o.playbook } : {}), ...(o.service ? { service: o.service } : {}),
    started: ended - m - (o.people ?? 0) * MIN, state: o.outcome ?? 'Done', stateAt: ended, ended, outcome: o.outcome ?? 'Done', ...(o.stopped ? { stopped: true } : {}),
    ms: { New: m * 0.1, Triaged: m * 0.2, Executing: m * 0.6, Verifying: m * 0.1, ...(o.people ? { AwaitingApproval: o.people * MIN } : {}) },
    ...(o.est ? { estimate: { p50: o.est * MIN, p80: o.est * 1.5 * MIN, basis: 'playbook', n: 5, confidence: 'medium' as const, at: ended - m, raw: o.est * MIN } } : {}),
  };
}
const many = (n: number, f: (i: number) => Parameters<typeof run>[0]) => Array.from({ length: n }, (_, i) => run(f(i)));

describe('the estimator', () => {
  it('quantiles interpolate; p50 and p80 come from the runs', () => {
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([10, 20], 0.8)).toBeCloseTo(18);
    expect(quantile([], 0.5)).toBe(0);
    const e = estimate(many(10, (i) => ({ playbook: 'p6', minutes: 10 + i })), { playbook: 'p6' })!;
    expect(e.basis).toBe('playbook');
    expect(e.n).toBe(10);
    expect(e.p50).toBe(Math.round(14.5 * MIN));
    expect(e.p80).toBe(Math.round(17.2 * MIN));
    expect(e.basisText).toBe('from 10 runs of p6');
    expect(e.stages!.executing!.p50).toBe(Math.round(14.5 * MIN * 0.6));
  });

  it('falls back: playbook and Service → playbook → the playbook\'s estimateMinutes → every task → none', () => {
    const h = [...many(6, () => ({ playbook: 'p6', service: 'shop', minutes: 10 })), ...many(4, () => ({ playbook: 'p6', service: 'web', minutes: 40 })), ...many(3, () => ({ playbook: 'p1', minutes: 5 }))];
    expect(estimate(h, { playbook: 'p6', service: 'shop' })).toMatchObject({ basis: 'playbook+service', n: 6, p50: 10 * MIN, basisText: 'from 6 runs of p6 on shop' });
    // the web Service has 4 runs: too few for its own group, the playbook's 10 count
    expect(estimate(h, { playbook: 'p6', service: 'web' })).toMatchObject({ basis: 'playbook', n: 10 });
    expect(estimate(h, { playbook: 'p9', prior: 20 })).toMatchObject({ basis: 'prior', p50: 20 * MIN, p80: 30 * MIN, confidence: 'low', n: 0, stages: null });
    expect(estimate(h, { playbook: 'p9' })).toMatchObject({ basis: 'agent', n: 13, basisText: 'from 13 runs of all tasks' });
    expect(estimate(many(2, () => ({ minutes: 5 })), {})).toBeUndefined();
    expect(estimate([], { playbook: 'p9' })).toBeUndefined();
  });

  it('uses the newest 30 runs of the group', () => {
    const h = [...many(30, (i) => ({ playbook: 'p6', minutes: 60, ended: 1_000 + i })), ...many(30, (i) => ({ playbook: 'p6', minutes: 10, ended: 9_000_000 + i }))];
    expect(estimate(h, { playbook: 'p6' })).toMatchObject({ n: 30, p50: 10 * MIN });
  });

  it('leaves out failed and stopped runs, and runs far longer than the rest', () => {
    const h = [...many(6, () => ({ playbook: 'p6', minutes: 10 })), run({ playbook: 'p6', minutes: 500 }), run({ playbook: 'p6', minutes: 2, outcome: 'Failed' }), run({ playbook: 'p6', minutes: 3, outcome: 'Done', stopped: true })];
    expect(sampleOf(h[7]!)).toBeUndefined();
    expect(sampleOf(h[8]!)).toBeUndefined();
    const e = estimate(h, { playbook: 'p6' })!;
    expect(e.n).toBe(6);
    expect(e.p80).toBe(10 * MIN);
    // with fewer than 5 runs nothing is called an outlier
    const few = [10, 11, 200].map((m) => sampleOf(run({ minutes: m }))!);
    expect(withoutOutliers(few)).toHaveLength(3);
  });

  it('says how sure it is from the count and the spread', () => {
    expect(confidenceOf(12, { p50: 10, p80: 12 }, 'playbook')).toBe('high');
    expect(confidenceOf(12, { p50: 10, p80: 30 }, 'playbook')).toBe('low');
    expect(confidenceOf(5, { p50: 10, p80: 12 }, 'playbook')).toBe('medium');
    expect(confidenceOf(3, { p50: 10, p80: 10 }, 'agent')).toBe('low');
    expect(confidenceOf(30, { p50: 10, p80: 10 }, 'prior')).toBe('low');
  });

  it('keeps the time people take apart from machine time', () => {
    const e = estimate(many(5, (i) => ({ playbook: 'p6', minutes: 10, people: 30 + i * 10 })), { playbook: 'p6' })!;
    expect(e.p50).toBe(10 * MIN);
    expect(e.people!.p50).toBe(50 * MIN);
    expect(e.stages!.approval!.p50).toBe(50 * MIN);
  });

  it('corrects by recent accuracy: tasks that keep taking twice the estimate double the next one, within bounds', () => {
    const slow = many(5, () => ({ playbook: 'p6', minutes: 20, est: 10 }));
    expect(biasOf(slow.map((t) => sampleOf(t)!))).toBe(2);
    const e = estimate(slow, { playbook: 'p6' })!;
    expect(e.bias).toBe(2);
    expect(e.raw).toBe(20 * MIN);
    expect(e.p50).toBe(40 * MIN);
    expect(biasOf(many(5, () => ({ minutes: 100, est: 10 })).map((t) => sampleOf(t)!))).toBe(2);
    expect(biasOf(many(2, () => ({ minutes: 100, est: 10 })).map((t) => sampleOf(t)!))).toBe(1);
    expect(biasOf(many(5, () => ({ minutes: 10.5, est: 10 })).map((t) => sampleOf(t)!))).toBe(1);
  });

  it('remaining: the stages behind count nothing, the current one what is left of it, waiting holds the place', () => {
    const e = estimate(many(5, () => ({ playbook: 'p6', minutes: 10 })), { playbook: 'p6' })!;
    // triage 1, plan 2, executing 6, verifying 1 (minutes)
    const spent = { triage: 1 * MIN, plan: 2 * MIN, approval: 0, executing: 2 * MIN, verifying: 0, waiting: 0 };
    expect(remainingOf(e, spent, 'executing').p50).toBe(5 * MIN);
    expect(remainingOf(e, { ...spent, executing: 0 }, 'approval').p50).toBe(7 * MIN);
    expect(remainingOf(e, { ...spent, executing: 9 * MIN }, 'executing').p50).toBe(1 * MIN);
    const prior = estimate([], { prior: 10 })!;
    expect(remainingOf(prior, spent, 'executing')).toEqual({ p50: 5 * MIN, p80: 10 * MIN });
  });

  it('a live task: elapsed, left, running long past p80, waiting for a person; an ended one: actual and accuracy', () => {
    const e = estimate(many(5, (i) => ({ playbook: 'p6', minutes: 10 + i })), { playbook: 'p6' })!;
    const t0 = 5_000_000_000;
    const task = (state: TaskState) => ({ key: 'A-1', workspace: 'acme', title: 'x', state, playbook: 'p6', created: t0, updated: t0 });
    const times = (state: TaskState, ms: TaskTimes['ms'], stateAt: number, more: Partial<TaskTimes> = {}): TaskTimes => ({ task: 'A-1', workspace: 'acme', started: t0, state, stateAt, ms, ...more });
    const run1 = etaView(e, times('Executing', { New: MIN, Triaged: 2 * MIN }, t0 + 3 * MIN), task('Executing'), t0 + 5 * MIN)!;
    expect(run1.machineSpent).toBe(5 * MIN);
    expect(run1.remaining!.p50).toBeGreaterThan(0);
    expect(run1.runningLong).toBe(false);
    expect(etaText(run1)).toMatch(/^~\d+ min left$/);
    const long = etaView(e, times('Executing', { New: MIN, Triaged: 2 * MIN }, t0 + 3 * MIN), task('Executing'), t0 + 60 * MIN)!;
    expect(long.runningLong).toBe(true);
    expect(long.stageLong).toBe(true);
    expect(etaText(long)).toMatch(/^running long/);
    const wait = etaView(e, times('AwaitingApproval', { New: MIN, Triaged: 2 * MIN }, t0 + 3 * MIN), task('AwaitingApproval'), t0 + 43 * MIN)!;
    expect(wait.waiting).toBe(40 * MIN);
    expect(wait.peopleSpent).toBe(40 * MIN);
    expect(wait.machineSpent).toBe(3 * MIN);
    expect(wait.runningLong).toBe(false);
    expect(etaText(wait)).toMatch(/^waiting 40 min; then ~\d+ min$/);
    const rec = { p50: 10 * MIN, p80: 15 * MIN, basis: 'playbook', n: 5, confidence: 'medium' as const, at: t0 };
    const done = etaView(undefined, times('Done', { New: MIN, Triaged: 2 * MIN, AwaitingApproval: 30 * MIN, Executing: 9 * MIN }, t0 + 42 * MIN, { ended: t0 + 42 * MIN, outcome: 'Done', estimate: rec }), task('Done'), t0 + 99 * MIN)!;
    expect(done.actual).toEqual({ machine: 12 * MIN, people: 30 * MIN, total: 42 * MIN });
    expect(done.accuracy).toBe(1.2);
    expect(done.remaining).toBeNull();
    expect(etaText(done)).toBe('took ~12 min (est. 10 min)');
    expect(etaView(undefined, undefined, task('Executing'), t0)).toBeNull();
  });

  it('accuracy per playbook: median actual / estimate and the share within p80', () => {
    const h = [...many(4, (i) => ({ playbook: 'p6', minutes: 10 + i * 5, est: 10 })), ...many(2, () => ({ playbook: 'p1', minutes: 5 }))];
    const a = estimateAccuracy(h);
    expect(a.playbooks.map((r) => r.playbook)).toEqual(['p6', 'p1']);
    expect(a.playbooks[0]).toMatchObject({ runs: 4, estimated: 4, medianRatio: 1.75, withinP80: 50 });
    expect(a.playbooks[1]).toMatchObject({ runs: 2, estimated: 0, medianRatio: null, withinP80: null });
    expect(a.all.runs).toBe(6);
  });

  it('accuracy lists the failed and stopped runs too: a playbook whose runs fail says so instead of looking unused (the live page showed 1 run of 13)', () => {
    const h = [run({ playbook: 'code-change', minutes: 4 }), ...many(11, () => ({ playbook: 'code-change', minutes: 3, outcome: 'Failed' })), run({ playbook: 'code-change', minutes: 2, outcome: 'Done', stopped: true }),
      run({ playbook: 'p5', minutes: 1, outcome: 'Failed' }), run({ minutes: 1, outcome: 'Failed' })];
    const a = estimateAccuracy(h);
    expect(a.playbooks.map((r) => [r.playbook, r.runs, r.ended, r.failed, r.estimated])).toEqual([['code-change', 1, 13, 12, 0], ['(no playbook)', 0, 1, 1, 0], ['p5', 0, 1, 1, 0]]);
    expect(a.playbooks[1]).toMatchObject({ p50: null, medianRatio: null, withinP80: null });
    expect(a.all).toMatchObject({ runs: 1, ended: 15, failed: 14, estimated: 0 });
  });

  it('durations read as ~N min / ~N h', () => {
    expect(durText(20_000)).toBe('<1 min');
    expect(durText(12 * MIN)).toBe('~12 min');
    expect(durText(100 * MIN)).toBe('~1.5 h');
    expect(durText(13 * 60 * MIN)).toBe('~13 h');
  });
});

describe('time per state in the store', () => {
  it('adds up the time of each state as the task moves; Done ends it; the estimate is kept beside it', () => {
    let now = 1_000_000;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    store.upsertTask({ key: 'A-1', workspace: 'acme', title: 'x', state: 'New' });
    now += 2 * MIN; move(store, 'A-1', 'Triaged', 'core', 't');
    now += 3 * MIN; move(store, 'A-1', 'Planned', 'core', 'p');
    now += 1 * MIN; move(store, 'A-1', 'AwaitingApproval', 'core', 'a');
    now += 20 * MIN; move(store, 'A-1', 'Executing', 'core', 'e');
    store.setTaskEstimate('A-1', { p50: 9 * MIN, p80: 12 * MIN, basis: 'prior', n: 0, confidence: 'low', at: now }, 'shop');
    now += 5 * MIN; move(store, 'A-1', 'Verifying', 'core', 'v');
    now += 1 * MIN; move(store, 'A-1', 'Done', 'core', 'd');
    const t = store.getTaskTimes('A-1')!;
    expect(t.ms).toEqual({ New: 2 * MIN, Triaged: 3 * MIN, Planned: MIN, AwaitingApproval: 20 * MIN, Executing: 5 * MIN, Verifying: MIN });
    expect([t.ended, t.outcome, t.service, t.estimate!.p50]).toEqual([now, 'Done', 'shop', 9 * MIN]);
    // a move after the end changes nothing
    store.taskTimeMove('A-1', 'Done', 'Failed');
    expect(store.getTaskTimes('A-1')!.outcome).toBe('Done');
    expect(store.taskTimes({ workspace: 'acme', ended: true }).map((x) => x.task)).toEqual(['A-1']);
    expect(store.taskTimes({ workspace: 'other' })).toEqual([]);
  });

  it('fills the times of the tasks there are from the audit once, when the table comes', () => {
    let now = 1_000_000;
    const dir = mkdtempSync(join(tmpdir(), 'dop-eta-mig-'));
    const s1 = new SqliteStateStore(join(dir, 'state.db'), { now: () => now });
    s1.upsertTask({ key: 'A-1', workspace: 'acme', title: 'x', state: 'New' });
    now += 2 * MIN; move(s1, 'A-1', 'Triaged', 'core', 't');
    now += 4 * MIN; move(s1, 'A-1', 'Failed', 'core', 'stopped by lee: no');
    s1.db.exec('DROP TABLE task_times');
    s1.db.exec(`PRAGMA user_version = ${TASK_TIMES_FROM}`);
    s1.db.close();
    const s2 = new SqliteStateStore(join(dir, 'state.db'), { now: () => now });
    const t = s2.getTaskTimes('A-1')!;
    expect(t.ms).toEqual({ New: 2 * MIN, Triaged: 4 * MIN });
    expect(t.outcome).toBe('Failed');
    s2.db.close();
  });
});

describe('estimates on tasks and in the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  function cat(estimateMinutes?: number) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-eta-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    if (estimateMinutes) {
      const f = join(dir, 'playbooks/p1-access.yaml');
      const y = readFileSync(f, 'utf8');
      writeFileSync(f, y.replace(/\nspec:\n/, `\nspec:\n  estimateMinutes: ${estimateMinutes}\n`));
    }
    const c = loadCatalogue(dir);
    expect(c.invalid).toEqual([]);
    return c;
  }

  it('records the estimate when a task starts (the playbook\'s own until it has runs) and serves it on /api/tasks, /api/tasks/:id and the accuracy', async () => {
    let now = Date.parse('2026-12-22T10:00:00Z');
    const c = cat(25);
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const op = new Operator({ store, catalogue: c, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't', now: () => now } as ConstructorParameters<typeof Operator>[0]);
    // three finished tasks of another playbook: the profile's own history
    for (let i = 0; i < 3; i++) {
      store.upsertTask({ key: `OLD-${i}`, workspace: 'acme', title: 'old', state: 'New', playbook: 'p6-terraform-change' });
      now += 4 * MIN; move(store, `OLD-${i}`, 'Triaged', 'core', 't');
      now += 6 * MIN; move(store, `OLD-${i}`, 'Failed', 'core', 'x');
    }
    store.upsertTask({ key: 'A-1', workspace: 'acme', title: 'access', state: 'New', playbook: 'p1-access' });
    const e = op.estimates().record('A-1');
    expect(e).toMatchObject({ basis: 'prior', p50: 25 * MIN, confidence: 'low' });
    // a second record keeps the first: it is what the task is measured against
    expect(op.estimates().record('A-1')!.at).toBe(e!.at);
    now += 2 * MIN; move(store, 'A-1', 'Triaged', 'core', 't');
    now += 3 * MIN; move(store, 'A-1', 'Planned', 'core', 'p'); move(store, 'A-1', 'Executing', 'core', 'e');

    const dir = mkdtempSync(join(tmpdir(), 'dop-eta-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const tok = tokens.add('anna', ['platform-lead']);
    api = new ApiServer({ store, operator: op, catalogue: c, workspace: 'acme', tokens, now: () => now } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = async (p: string) => (await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${tok}`, 'X-DOP': '1' } })).json() as Promise<any>;
    now += 10 * MIN;
    const list = await get('/api/tasks');
    const a = list.find((t: any) => t.key === 'A-1');
    expect(a.eta).toMatchObject({ basis: 'prior', p50: 25 * MIN, machineSpent: 15 * MIN, remaining: { p50: 10 * MIN }, runningLong: false, stage: 'executing' });
    // failed runs never count: the old tasks give no history, so the old ones show their own (no) estimate
    expect(list.find((t: any) => t.key === 'OLD-0').eta).toBeNull();
    const page = await get('/api/tasks?limit=1');
    expect(page.tasks[0]).toHaveProperty('eta');
    const one = await get(`/api/tasks/${encodeURIComponent('A-1')}`);
    expect(one.eta.basisText).toBe("from the playbook's estimate (25 min)");
    now += 30 * MIN;
    expect((await get('/api/tasks/A-1')).eta.runningLong).toBe(true);
    move(store, 'A-1', 'Verifying', 'core', 'v');
    move(store, 'A-1', 'Done', 'core', 'd');
    const ended = (await get('/api/tasks/A-1')).eta;
    expect(ended.actual.machine).toBe(45 * MIN);
    expect(ended.accuracy).toBe(1.8);
    const acc = await get('/api/estimates/accuracy');
    expect(acc.playbooks).toEqual([expect.objectContaining({ playbook: 'p1-access', runs: 1, estimated: 1, medianRatio: 1.8, withinP80: 0, ended: 1, failed: 0 }),
      expect.objectContaining({ playbook: 'p6-terraform-change', runs: 0, ended: 3, failed: 3, p50: null })]);
    expect(acc.last).toBe(30);
    expect(await get('/api/estimates/accuracy?playbook=p1-access')).toEqual({ playbook: expect.objectContaining({ playbook: 'p1-access', runs: 1, medianRatio: 1.8 }), last: 30 });
    expect((await get('/api/estimates/accuracy?playbook=none-such')).playbook).toMatchObject({ runs: 0, medianRatio: null, ended: 0, failed: 0 });
  });

  it('a ticket at intake gets an estimate from every task, replaced by its playbook\'s once triage chose one', () => {
    let now = 1_000_000;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    for (let i = 0; i < 4; i++) {
      store.upsertTask({ key: `D-${i}`, workspace: 'acme', title: 'd', state: 'New', playbook: 'p6' });
      now += 10 * MIN; move(store, `D-${i}`, 'Triaged', 'core', 't'); move(store, `D-${i}`, 'Planned', 'core', 'p'); move(store, `D-${i}`, 'Executing', 'core', 'e'); move(store, `D-${i}`, 'Verifying', 'core', 'v'); move(store, `D-${i}`, 'Done', 'core', 'd');
    }
    const est = new Estimates({ store, workspace: 'acme', prior: (pb) => (pb === 'p1' ? 7 : undefined), now: () => now });
    store.upsertTask({ key: 'N-1', workspace: 'acme', title: 'n', state: 'New' });
    expect(est.record('N-1')).toMatchObject({ basis: 'agent', n: 4, p50: 10 * MIN });
    store.upsertTask({ key: 'N-1', workspace: 'acme', title: 'n', state: 'New', playbook: 'p1' });
    expect(est.record('N-1')).toMatchObject({ basis: 'prior', p50: 7 * MIN });
    expect(est.views([store.getTask('N-1')!]).get('N-1')).toMatchObject({ basis: 'prior' });
  });
});
