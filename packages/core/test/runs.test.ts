import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { Daemon, TaskRuns, type Operator, type Outcome } from '../src/index.js';

/** An operator whose runs take as long as the test says: who runs, and how many at once. */
function slowOperator() {
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  let now = 0;
  let peak = 0;
  const op = {
    run: (key: string) => {
      started.push(key);
      now++;
      peak = Math.max(peak, now);
      return new Promise<Outcome>((r) => gates.set(key, () => { now--; r({ state: 'Done' } as Outcome); }));
    },
    resumeAll: async () => undefined,
  };
  const finish = async (key: string) => { gates.get(key)!(); gates.delete(key); await new Promise((r) => setTimeout(r, 0)); };
  return { op: op as unknown as Operator, started, finish, get peak() { return peak; } };
}

describe('tickets run side by side', () => {
  it('up to the WIP limit, one run per ticket, the loop never waits on a slow ticket', async () => {
    const store = new SqliteStateStore(':memory:');
    for (const k of ['A-1', 'A-2', 'A-3']) store.upsertTask({ key: k, workspace: 'acme', title: k, state: 'Executing' });
    const s = slowOperator();
    const runs = new TaskRuns((k) => s.op.run(k), { wip: 2 });
    const daemon = new Daemon({ operator: s.op, store, runs, settleMs: 10 });

    await daemon.tick();
    expect(s.started).toEqual(['A-1', 'A-2']);           // two at once, the third waits for a slot
    expect(runs.running()).toEqual(['A-1', 'A-2']);

    await daemon.tick();                                   // nothing new: both still at work, none started twice
    expect(s.started).toEqual(['A-1', 'A-2']);

    store.upsertTask({ key: 'A-1', workspace: 'acme', title: 'A-1', state: 'Done' });
    await s.finish('A-1');
    await daemon.tick();
    expect(s.started).toEqual(['A-1', 'A-2', 'A-3']);     // the free slot goes to the waiting ticket
    expect(s.peak).toBe(2);

    // an approval from the API while the loop runs the same ticket: it waits for that run, it does not race it
    const again = runs.kick('A-2');
    expect(s.started.filter((k) => k === 'A-2')).toHaveLength(1);
    await s.finish('A-2');
    expect(s.started.filter((k) => k === 'A-2')).toHaveLength(2);
    await s.finish('A-2');
    await again;
    await s.finish('A-3');
    await runs.idle();
    expect(runs.size).toBe(0);
  });

  it('a failing run is logged, not thrown, and frees its slot', async () => {
    const lines: string[] = [];
    const runs = new TaskRuns(async () => { throw new Error('boom'); }, { wip: 1, log: (l) => lines.push(l) });
    expect(await runs.kick('B-1')).toBeUndefined();
    expect(lines).toEqual(['run B-1: boom']);
    expect(runs.size).toBe(0);
  });
});
