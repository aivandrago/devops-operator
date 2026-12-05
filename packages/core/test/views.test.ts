import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore, type TaskState } from '@devops-operator/state';
import { dayView, fleetView, improveView } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const M = 60_000;

function world() {
  let now = Date.UTC(2026, 11, 5, 8, 0);
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const cat = loadCatalogue(EXAMPLES);
  const at = (t: number) => { now = t; };
  const move = (key: string, from: TaskState | undefined, to: TaskState, reason?: string) =>
    store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from, to, ...(reason ? { reason } : {}) } });
  return { store, cat, at, move, get now() { return now; } };
}

describe('overview pages', () => {
  it('Day: lanes per task from the audit, a watch cut out of working time, your decisions', () => {
    const w = world();
    const t0 = w.now;
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'Resize', state: 'New', playbook: 'p6-terraform-change' });
    w.move('PLAT-1', undefined, 'New');
    w.at(t0 + 5 * M); w.move('PLAT-1', 'New', 'Executing');
    w.at(t0 + 10 * M); w.store.addWatch({ task: 'PLAT-1', kind: 'github-checks', spec: {}, deadline: t0 + 60 * M });
    w.at(t0 + 20 * M); w.store.updateWatch(1, { status: 'done' });
    w.at(t0 + 25 * M); w.move('PLAT-1', 'Executing', 'AwaitingApproval');
    w.at(t0 + 30 * M);
    w.store.audit({ task: 'PLAT-1', actor: 'anna', kind: 'approval.approved', data: { step: 'apply' } });
    w.move('PLAT-1', 'AwaitingApproval', 'Executing');
    w.at(t0 + 40 * M); w.move('PLAT-1', 'Executing', 'Done');
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'Old', state: 'Done' });
    w.at(t0 + 45 * M);

    const d = dayView(w.store, { workspace: 'acme', cat: w.cat, rangeMs: 8 * 60 * M, me: 'anna', now: w.now });
    const lane = d.groups[0]!.lanes;
    expect(lane.map((l) => l.key)).toEqual(['PLAT-1']);
    expect(lane[0]!.agent).toBe('terraform-specialist');
    expect(lane[0]!.done).toBe(t0 + 40 * M);
    const watch = w.store.getWatch(1)!;
    expect(lane[0]!.segments.map((s) => [s.kind, (s.from - t0) / M, s.to === null ? null : (s.to - t0) / M])).toEqual([
      ['queued', 0, 5], ['work', 5, (watch.created - t0) / M], ['watch', (watch.created - t0) / M, (watch.ended! - t0) / M],
      ['work', (watch.ended! - t0) / M, 25], ['you', 25, 30], ['work', 30, 40],
    ]);
    expect(lane[0]!.segments.find((s) => s.kind === 'watch')!.note).toBe('github-checks · 0 tokens');
    expect(d.yours).toEqual([{ at: t0 + 30 * M, task: 'PLAT-1', text: 'approved apply' }]);
    expect(d.log[0]!.text).toBe('Executing → Done');

    // 15 minutes: only the end of the task, clipped to the window
    const q = dayView(w.store, { workspace: 'acme', cat: w.cat, rangeMs: 15 * M, me: 'anna', now: w.now });
    expect(q.groups[0]!.lanes[0]!.segments.map((s) => [s.kind, (s.from - t0) / M])).toEqual([['work', 30]]);
  });

  it('Fleet: operators, waiting watches, who works on what', () => {
    const w = world();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'Resize', state: 'Executing', playbook: 'p6-terraform-change' });
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'Ask', state: 'AwaitingApproval' });
    w.store.addWatch({ task: 'PLAT-1', kind: 'github-checks', spec: {}, deadline: w.now + 60 * M });
    const f = fleetView(w.store, { workspace: 'acme', cat: w.cat, operators: [{ kind: 'Source', name: 'skt-staging', type: 'skt', enabled: true, shared: false, waiting: [] }] });
    expect(f.operators[0]!.name).toBe('skt-staging');
    expect(f.watches.map((x) => [x.task, x.kind])).toEqual([['PLAT-1', 'github-checks']]);
    expect(f.workers).toEqual([{ task: 'PLAT-1', title: 'Resize', state: 'Executing', agent: 'terraform-specialist', since: w.now }]);
    expect(f.counts).toEqual({ Executing: 1, AwaitingApproval: 1 });
    expect(f.agents.find((a) => a.name === 'terraform-specialist')!.working).toBe(1);
  });

  it('Improve: what keeps coming back, biggest people\'s hours first', () => {
    const w = world();
    for (let i = 0; i < 6; i++) {
      w.store.upsertTask({ key: `PLAT-${i}`, workspace: 'acme', title: 'Resize', state: i === 5 ? 'Failed' : 'Done', playbook: 'p6-terraform-change' });
      w.store.tagTask(`PLAT-${i}`, 'node-pool');
    }
    w.store.upsertTask({ key: 'PLAT-9', workspace: 'acme', title: 'Once', state: 'Done' });
    w.store.tagTask('PLAT-9', 'one-off');
    const r = improveView(w.store, { workspace: 'acme', cat: w.cat, days: 30, now: w.now });
    expect(r.rows).toEqual([
      { what: 'p6-terraform-change', kind: 'playbook', tasks: 6, perMonth: 6, hoursPerMonth: 9, done: 5, failed: 1 },
      { what: 'node-pool', kind: 'tag', tasks: 6, perMonth: 6, hoursPerMonth: null, done: 0, failed: 0 },
    ]);
    expect(improveView(w.store, { workspace: 'acme', cat: w.cat, days: 90, now: w.now }).rows[0]!.perMonth).toBe(2);
  });
});
