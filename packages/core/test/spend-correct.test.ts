/**
 * correctSpend (usage.ts) and POST /api/usage/correct: calls the SDK booked under list price are booked again, append
 * only (one spend.correction row per day, the model.usage rows untouched), into the spend counters of their day and
 * task, and the usage view and the spend by day count it. A second run changes nothing.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ApiServer, ApiTokens, Operator, ScriptedModel, correctSpend, recordUsage, spendByDay, usageView } from '../src/index.js';
import { memState } from '../../state/test/stores.js';

const DAY = 86_400_000;
const D1 = Date.parse('2026-12-28T10:00:00Z');
const D2 = Date.parse('2026-12-29T10:00:00Z');
const GUARD = Date.parse('2026-12-31T01:00:00Z');

/** Opus 5.6 list: $4 per million input, $20 per million output. */
function seeded() {
  const clock = { t: D1 };
  const store = memState({ now: () => clock.t });
  const at = (t: number, f: () => void) => { clock.t = t; f(); };
  // day 1: two under-booked calls (half of list) of one task, one of no task; one call of another model
  at(D1, () => recordUsage(store, { costUsd: 2, inputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'plan', 'PLAT-1'));
  at(D1 + 1000, () => recordUsage(store, { costUsd: 10, outputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'step 1', 'PLAT-1'));
  at(D1 + 2000, () => recordUsage(store, { costUsd: 2.2, inputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'slack-sort'));
  at(D1 + 3000, () => recordUsage(store, { costUsd: 1, inputTokens: 1_000_000, model: 'claude-sonnet-5-5' }, 'plan', 'PLAT-1'));
  // day 2: one under-booked, one at list already, one own model (never touched)
  at(D2, () => recordUsage(store, { costUsd: 0.5, cacheReadTokens: 5_000_000, model: 'claude-opus-5-6' }, 'chat', 'PLAT-2'));
  at(D2 + 1000, () => recordUsage(store, { costUsd: 4, inputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'chat', 'PLAT-2'));
  at(D2 + 2000, () => recordUsage(store, { costUsd: 0, inputTokens: 1_000_000, model: 'claude-opus-5-6', provider: 'own' }, 'chat', 'PLAT-2'));
  // after the guard: at list (and after `before` anyway)
  at(GUARD + 1000, () => recordUsage(store, { costUsd: 4, inputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'chat', 'PLAT-3'));
  clock.t = GUARD + 3 * 3_600_000;
  return { store, clock };
}

describe('correctSpend', () => {
  it('a dry run says what it would book and writes nothing', () => {
    const { store, clock } = seeded();
    const rows = store.auditRows(1, 1000).length;
    const before = usageView(store, { from: 0 }).total.usd;
    const r = correctSpend(store, { model: 'claude-opus-5-6', before: GUARD, now: clock.t, reason: 'test', actor: 'anna', dryRun: true });
    expect(r).toMatchObject({ dryRun: true, rows: 4, bookedUsd: 14.7, listUsd: 29, deltaUsd: 14.3, alreadyCorrected: 0, atList: 1 });
    expect(r.days.map((d) => [d.day, d.rows, d.deltaUsd])).toEqual([['2026-12-28', 3, 13.8], ['2026-12-29', 1, 0.5]]);
    expect(r.days[0]!.tasks).toEqual({ 'PLAT-1': 12, slack: 1.8 });
    expect(r.days[0]!.stages).toEqual({ plan: 2, work: 10, 'slack-sort': 1.8 });
    expect(store.auditRows(1, 1000).length).toBe(rows);
    expect(usageView(store, { from: 0 }).total.usd).toBe(before);
  });

  it('books the difference once: one row per day, the day and task counters, the usage view and the spend by day', () => {
    const { store, clock } = seeded();
    const kept = store.auditRows(1, 1000).map((r) => r.hash);
    const view0 = usageView(store, { from: 0 });
    const task0 = store.spent('PLAT-1').task;
    const r = correctSpend(store, { model: 'claude-opus-5-6', before: GUARD, now: clock.t, reason: 'under-booked before the guard', actor: 'anna' });
    expect(r.deltaUsd).toBe(14.3);
    const all = store.auditRows(1, 1000);
    // append only: every row before is as it was, the chain still checks
    expect(all.slice(0, kept.length).map((x) => x.hash)).toEqual(kept);
    expect(store.verifyAudit().ok).toBe(true);
    const fixes = all.filter((x) => x.kind === 'spend.correction');
    expect(fixes.map((x) => [x.actor, (x.data as { day: string }).day, (x.data as { reason: string }).reason])).toEqual([
      ['anna', '2026-12-28', 'under-booked before the guard'], ['anna', '2026-12-29', 'under-booked before the guard'],
    ]);
    expect(store.spent('PLAT-1').task).toBeCloseTo(task0 + 12, 8);
    expect(store.spent().day).toBeCloseTo(4, 8); // today's counter only has today's call
    const view = usageView(store, { from: 0 });
    expect(view.total.usd).toBeCloseTo(view0.total.usd + 14.3, 8);
    expect(view.total.calls).toBe(view0.total.calls);
    const opus = view.models.find((m) => m.model === 'claude-opus-5-6')!;
    expect(opus.usd).toBeCloseTo(29 + 4 + 4, 8); // list of the corrected, the one at list, the guard-era call; the own call is $0
    expect(view.stages.find((s) => s.stage === 'work')!.usd).toBeCloseTo(20, 8);
    expect(view.tasks.find((t) => t.task === 'PLAT-1')!.usd).toBeCloseTo(2 + 10 + 1 + 12, 8);
    expect(usageView(store, { from: 0, task: 'PLAT-2' }).total.usd).toBeCloseTo(0.5 + 4 + 0.5, 8);
    // a window that ends before the corrected calls leaves them out
    expect(usageView(store, { from: D2 + DAY }).total.usd).toBe(4);
    const days = spendByDay(store, { now: clock.t, days: 5 });
    expect(days).toEqual([0, 29, 5, 0, 4]);
    // a second run (also with a later time) books nothing more
    const again = correctSpend(store, { model: 'claude-opus-5-6', before: clock.t, now: clock.t, reason: 'again', actor: 'anna' });
    expect(again).toMatchObject({ rows: 0, deltaUsd: 0, days: [], alreadyCorrected: 4, atList: 2 });
    expect(store.auditRows(1, 1000).length).toBe(all.length);
    expect(usageView(store, { from: 0 }).total.usd).toBeCloseTo(view.total.usd, 8);
  });

  it('a new under-booked call of a corrected day is corrected by a later run, the rest is left', () => {
    const { store, clock } = seeded();
    correctSpend(store, { model: 'claude-opus-5-6', before: GUARD, now: clock.t, reason: 'x', actor: 'anna' });
    clock.t = GUARD + 4 * 3_600_000;
    recordUsage(store, { costUsd: 1, inputTokens: 1_000_000, model: 'claude-opus-5-6' }, 'chat');
    const r = correctSpend(store, { model: 'claude-opus-5-6', before: clock.t + 1, now: clock.t + 1, reason: 'x', actor: 'anna' });
    expect(r.days.map((d) => [d.day, d.rows, d.deltaUsd])).toEqual([['2026-12-31', 1, 3]]);
    expect(store.spent().day).toBeCloseTo(4 + 1 + 3, 8);
  });

  it('refuses a time in the future', () => {
    const { store, clock } = seeded();
    expect(() => correctSpend(store, { model: 'claude-opus-5-6', before: clock.t + 1, now: clock.t, reason: 'x', actor: 'a' })).toThrow(/past/);
  });
});

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('POST /api/usage/correct', () => {
  it('a dry run unless dryRun is false; once; a bad body is 400; a seat may not', async () => {
    const { store, clock } = seeded();
    const dir = mkdtempSync(join(tmpdir(), 'dop-spendfix-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const cat = loadCatalogue(dir);
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const token = tokens.add('coordinator');
    const seat = tokens.add('bot', ['hyperhands:seat-1']);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollMs: 20, now: () => clock.t } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const post = async (body: unknown, t = token) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/usage/correct`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    const before = '2026-12-31T01:00:00Z';
    const dry = await post({ model: 'claude-opus-5-6', before });
    expect(dry.status).toBe(200);
    expect(dry.json).toMatchObject({ dryRun: true, rows: 4, deltaUsd: 14.3 });
    expect(store.auditOf(['spend.correction']).length).toBe(0);
    const real = await post({ model: 'claude-opus-5-6', before, dryRun: false, reason: 'owner approved' });
    expect(real.json).toMatchObject({ dryRun: false, rows: 4, deltaUsd: 14.3 });
    expect(store.auditOf(['spend.correction']).map((r) => [r.actor, (r.data as { reason: string }).reason])).toEqual([['coordinator', 'owner approved'], ['coordinator', 'owner approved']]);
    expect((await post({ model: 'claude-opus-5-6', before, dryRun: false })).json).toMatchObject({ rows: 0, deltaUsd: 0 });
    expect((await post({ model: '', before })).status).toBe(400);
    expect((await post({ model: 'claude-opus-5-6', before: '2027-06-01T00:00:00Z' })).status).toBe(400);
    expect((await post({ model: 'claude-opus-5-6', before, dryRun: 'no' })).status).toBe(400);
    expect((await post({ model: 'claude-opus-5-6', before }, seat)).status).toBe(403);
  });
});
