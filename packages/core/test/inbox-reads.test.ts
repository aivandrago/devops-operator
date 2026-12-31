/**
 * The Inbox's first open (owner 2026-12-30: /api/tasks 490 KB, it and /api/inbox 0.6-1.9 s on a live profile, the small
 * reads waiting behind them): a task's audit rows are read in one call and kept, the stopped tasks of a list cost no
 * read of the audit per task, and the lists read the tasks without the versions each one pinned (?view=list).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type AuditRow, type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { AuditTaskIndex } from '../src/audit-scan.js';
import { ApiServer, ApiTokens, Operator, ScriptedModel, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A chain where each of 5 tasks has 40 rows, scattered between the others' and rows of no task. */
function chain() {
  const s = memState();
  for (let i = 0; i < 400; i++) s.audit(i % 2 ? { actor: 'core', kind: 'api.signin', data: { i } } : { task: `T-${(i / 2) % 5}`, actor: 'core', kind: i % 3 ? 'tool.call' : 'task.state', data: { i } });
  return s;
}
const counted = (s: RecordStateStore) => {
  const n = { rows: 0, at: 0 };
  const store = { auditRows: (f?: number, l?: number) => { n.rows++; return s.auditRows(f, l); }, auditAt: (q: readonly number[]) => { n.at++; return s.auditAt(q); } };
  return { store, n };
};

describe('the audit rows of a task', () => {
  it('auditAt: the rows of these seqs, oldest first, once each; a seq the chain does not have is left out', () => {
    const s = chain();
    expect(s.auditAt([9, 3, 3, 400, 401, 0, -2]).map((r) => r.seq)).toEqual([3, 9, 400]);
    expect(s.auditAt([])).toEqual([]);
    const all = s.auditRows(1, 1000);
    expect(s.auditAt(all.map((r) => r.seq))).toEqual(all);
  });

  it('AuditTaskIndex: a task\'s rows in one read, none when they are read again; the same as a scan', () => {
    const s = chain();
    const want = (t: string, n = Infinity) => { const r = s.auditRows(1, 10_000).filter((x) => x.task === t); return n >= r.length ? r : r.slice(-n); };
    const { store, n } = counted(s);
    // a small keep: the rows the scan passed are gone, the task's are read again in one call
    const idx = new AuditTaskIndex(store, 10);
    expect(idx.rows('T-1', 30)).toEqual(want('T-1', 30));
    expect(n.at).toBe(1);
    const big = new AuditTaskIndex(counted(s).store);
    const c = counted(s);
    const kept = new AuditTaskIndex(c.store);
    expect(kept.rows('T-2', Infinity)).toEqual(want('T-2'));
    expect(c.n.at).toBe(0); // the scan of the chain kept them
    const before = c.n.rows;
    for (let i = 0; i < 5; i++) expect(kept.rows('T-2', 80)).toEqual(want('T-2', 80));
    expect(c.n.at).toBe(0);
    // each later read only looks for new rows: two one-page reads, not one per row
    expect(c.n.rows - before).toBeLessThanOrEqual(10);
    s.audit({ task: 'T-2', actor: 'core', kind: 'late', data: {} });
    expect(kept.rows('T-2', 3).at(-1)?.kind).toBe('late');
    expect(big.rows('T-4', 5)).toEqual(want('T-4', 5));
    // a store without auditAt: row by row, as before
    const plain = new AuditTaskIndex({ auditRows: (f?: number, l?: number) => s.auditRows(f, l) }, 5);
    expect(plain.rows('T-3', 12)).toEqual(want('T-3', 12));
  });

  it('warm: the whole chain read ahead, a page per turn, then a task\'s rows cost no read', async () => {
    const s = memState();
    for (let i = 0; i < 2500; i++) s.audit({ task: `T-${i % 3}`, actor: 'core', kind: 'tool.call', data: { i } });
    const c = counted(s);
    const idx = new AuditTaskIndex(c.store);
    await idx.warm();
    expect(c.n.rows).toBeGreaterThanOrEqual(3);
    const after = c.n.rows;
    expect(idx.rows('T-1', 10)).toHaveLength(10);
    expect(c.n.rows - after).toBeLessThanOrEqual(2);
    expect(c.n.at).toBe(0);
  });
});

describe('GET /api/tasks for the lists', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('?view=list: every field but the pinned versions; Blocked tasks cost no read of the audit per task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-ib-'));
    const T = Date.parse('2026-12-30T10:00:00Z');
    const store = memState({ now: () => T });
    const cat = loadCatalogue(EXAMPLES);
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'ib-test', now: () => T } as ConstructorParameters<typeof Operator>[0]);
    const pins = Object.fromEntries(Array.from({ length: 30 }, (_, j) => [`Agent/acme/a-${j}`, 'f'.repeat(64)]));
    for (let i = 0; i < 12; i++) {
      const key = `OPS-${i}`;
      store.upsertTask({ key, workspace: 'acme', title: `task ${i}`, state: 'New', requester: 'ann', pins, ...(i % 2 ? { playbook: 'p5-red-ci' } : {}) });
      for (let j = 0; j < 20; j++) store.audit({ task: key, actor: 'core', kind: j % 2 ? 'tool.call' : 'step.started', data: { j } });
      store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Triaged', to: 'Blocked', reason: i % 3 ? 'no playbook fits' : 'source sec is off' } });
      store.setTaskState(key, i < 8 ? 'Blocked' : 'Failed');
    }
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const ann = tokens.add('ann', ['platform-lead']);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollMs: 20, now: () => T } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = async (p: string) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${ann}` } }); return { status: r.status, json: await r.json() as any }; };
    const full = await get('/api/tasks');
    const list = await get('/api/tasks?view=list');
    expect(full.json[0].pins).toEqual(pins);
    expect(list.json.map((t: any) => t.pins)).toEqual(list.json.map(() => undefined));
    expect(list.json).toEqual(full.json.map(({ pins: _p, ...t }: any) => t));
    expect(list.json.filter((t: any) => t.why).length).toBe(8);
    expect((await get('/api/tasks?view=list&limit=2')).json).toMatchObject({ total: 12, tasks: [expect.not.objectContaining({ pins: expect.anything() }), expect.anything()] });
    expect((await get('/api/tasks?view=pins')).status).toBe(400);
    // the stopped tasks' rows come from the task index and the kind cache: no read of the audit per task
    const perTask: string[] = [];
    const orig = store.auditOf.bind(store);
    store.auditOf = ((k: string[], o?: { sinceMs?: number; task?: string }): AuditRow[] => {
      if (o?.task) perTask.push(`${k.join(',')} ${(new Error().stack ?? '').split('\n').slice(2, 4).map((l) => l.trim()).join(' < ')}`);
      return orig(k, o);
    }) as typeof store.auditOf;
    await get('/api/tasks?view=list');
    await get('/api/inbox');
    expect(perTask).toEqual([]);
  });
});
