import { describe, expect, it } from 'vitest';
import { AgentSdkModel, ProcessSlots, modelProcessesFromEnv, type AgentTool } from '../src/index.js';

/** A promise with its resolve outside: a model call that ends when the test says so. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('ProcessSlots', () => {
  it('runs at most `size` calls at once and the rest in arrival order', async () => {
    const s = new ProcessSlots(2);
    const gates = [gate(), gate(), gate(), gate()];
    const started: number[] = [];
    const runs = gates.map((g, i) => s.run(async () => { started.push(i); await g.p; return i; }));
    await tick();
    expect(started).toEqual([0, 1]);
    expect([s.running, s.queued]).toEqual([2, 2]);
    gates[1]!.open();
    await runs[1];
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[0]!.open(); gates[2]!.open();
    await tick(); await tick();
    expect(started).toEqual([0, 1, 2, 3]);
    gates[3]!.open();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
    expect([s.running, s.queued]).toEqual([0, 0]);
  });

  it('gives the slot back when a call throws', async () => {
    const s = new ProcessSlots(1);
    await expect(s.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await s.run(async () => 'next')).toBe('next');
    expect(s.running).toBe(0);
  });

  it('never makes a call from inside a running one wait (it would wait for its own parent)', async () => {
    const s = new ProcessSlots(1);
    const out = await s.run(async () => `outer+${await s.run(async () => 'inner')}`);
    expect(out).toBe('outer+inner');
  });

  it('a wait that is aborted ends with onAbort and never runs the call; the queue goes on', async () => {
    const s = new ProcessSlots(1);
    const first = gate();
    const a = s.run(async () => { await first.p; return 'a'; });
    const ac = new AbortController();
    let ranB = false;
    const b = s.run(async () => { ranB = true; return 'b'; }, { signal: ac.signal, onAbort: () => 'b aborted' });
    const c = s.run(async () => 'c');
    await tick();
    expect(s.queued).toBe(2);
    ac.abort();
    expect(await b).toBe('b aborted');
    expect(s.queued).toBe(1);
    first.open();
    expect(await a).toBe('a');
    expect(await c).toBe('c');
    expect(ranB).toBe(false);
    expect(s.running).toBe(0);
  });

  it('size 0 is no limit', async () => {
    const s = new ProcessSlots(0);
    const g = gate();
    let n = 0;
    const runs = [1, 2, 3].map(() => s.run(async () => { n++; await g.p; }));
    await tick();
    expect(n).toBe(3);
    g.open();
    await Promise.all(runs);
  });

  it('reads DOP_MODEL_PROCESSES: 4 by default, 0 for no limit, a bad value falls back to 4', () => {
    expect(modelProcessesFromEnv({})).toBe(4);
    expect(modelProcessesFromEnv({ DOP_MODEL_PROCESSES: '2' })).toBe(2);
    expect(modelProcessesFromEnv({ DOP_MODEL_PROCESSES: '0' })).toBe(0);
    expect(modelProcessesFromEnv({ DOP_MODEL_PROCESSES: 'many' })).toBe(4);
    expect(modelProcessesFromEnv({ DOP_MODEL_PROCESSES: '-1' })).toBe(4);
  });
});

describe('AgentSdkModel with a process limit', () => {
  /** A fake SDK whose every call (one Claude Code process) stays open until the test opens its gate. */
  function slowSdk(open: Promise<void>, live: { now: number; max: number }) {
    return {
      tool: (name: string) => ({ name }),
      createSdkMcpServer: (o: unknown) => o,
      query: () => (async function* () {
        live.now++; live.max = Math.max(live.max, live.now);
        try { await open; } finally { live.now--; }
        yield { type: 'result', subtype: 'success', result: 'done', structured_output: { ok: true }, total_cost_usd: 0 };
      })(),
    };
  }
  const tools: AgentTool[] = [];

  it('structured and agent calls share the limit: never more processes than slots', async () => {
    const g = gate();
    const live = { now: 0, max: 0 };
    const m = new AgentSdkModel({ sdk: slowSdk(g.p, live) as never, slots: new ProcessSlots(2) });
    const calls = [
      m.structured({ role: 'triage', model: 'm', system: '', prompt: 'p', schema: {} }),
      m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools, gate: () => ({ verdict: 'allow', reason: 'ok', server: 'x' }) }),
      m.structured({ role: 'triage', model: 'm', system: '', prompt: 'p', schema: {} }),
      m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools, gate: () => ({ verdict: 'allow', reason: 'ok', server: 'x' }) }),
    ];
    await tick(); await tick();
    expect(live.now).toBe(2);
    g.open();
    await Promise.all(calls);
    expect(live.max).toBe(2);
  });

  it('an agent step stopped while it waits for a slot ends as aborted without starting Claude Code', async () => {
    const g = gate();
    const live = { now: 0, max: 0 };
    const m = new AgentSdkModel({ sdk: slowSdk(g.p, live) as never, slots: new ProcessSlots(1) });
    const first = m.structured({ role: 'triage', model: 'm', system: '', prompt: 'p', schema: {} });
    const ac = new AbortController();
    const step = m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools, gate: () => ({ verdict: 'allow', reason: 'ok', server: 'x' }), signal: ac.signal });
    await tick();
    ac.abort();
    const r = await step;
    expect(r).toMatchObject({ ok: false, error: 'aborted', denied: [] });
    expect(live.max).toBe(1);
    g.open();
    await first;
  });
});
