/**
 * Closing a failed or blocked task (task-close.ts, owner 2026-12-30): the reasons, the audit rows that are its marker,
 * Undo, bulk, Why tasks fail, and the API (a person only; a token gets 403).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type Task } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, AutoFixer, FailureAnalyzer, Operator, ScriptedModel, TaskCloser, closedLine, closedOf, closedTasks, type AutofixOps } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function world() {
  const clock = { t: Date.UTC(2026, 11, 30, 12) };
  const store = memState({ now: () => clock.t });
  const stops: string[] = [];
  const mv = (key: string, from: string, to: string, actor = 'core') => { store.setTaskState(key, to as Task['state']); store.audit({ task: key, actor, kind: 'task.state', data: { from, to, reason: to } }); };
  const task = (key: string, state: Task['state']) => {
    store.upsertTask({ key, workspace: 'acme', title: `Task ${key}`, state: 'New', playbook: 'code-change' });
    if (state === 'Blocked' || state === 'Failed') {
      mv(key, 'New', 'Triaged'); mv(key, 'Triaged', 'Planned'); mv(key, 'Planned', 'Executing');
      store.audit({ task: key, actor: 'core', kind: 'step.blocked', data: { step: 'change', by: 'agent', outcome: 'blocked', reason: 'the tool gitea_comment is not granted' } });
      mv(key, 'Executing', 'Blocked');
      if (state === 'Failed') { mv(key, 'Blocked', 'Failed', 'lee'); store.audit({ task: key, actor: 'lee', kind: 'task.stopped', data: { from: 'Blocked', reason: 'not needed' } }); }
    } else if (state !== 'New') mv(key, 'New', state);
  };
  const closer = new TaskCloser({ store, workspace: 'acme', stop: async (k, by, why) => { stops.push(`${k} ${by} ${why}`); mv(k, 'Blocked', 'Failed', by); store.audit({ task: k, actor: by, kind: 'task.stopped', data: { from: 'Blocked', reason: why } }); } });
  return { store, clock, stops, task, closer };
}

describe('closing a task', () => {
  it('a failed one with a reason: the audit row is the marker; Undo takes it away; twice is refused', async () => {
    const w = world();
    w.task('MCP-1', 'Failed');
    const c = await w.closer.close('MCP-1', 'lee', { reason: 'done-another-way', comment: 'fixed in #341' });
    expect(c).toMatchObject({ by: 'lee', reason: 'done-another-way', comment: 'fixed in #341', from: 'Failed' });
    expect(closedLine(c)).toBe('closed by lee: done another way (fixed in #341)');
    expect(w.store.auditOf(['task.closed'], { task: 'MCP-1' })).toHaveLength(1);
    expect(w.store.getTask('MCP-1')!.state).toBe('Failed');
    await expect(w.closer.close('MCP-1', 'lee', { reason: 'obsolete' })).rejects.toMatchObject({ status: 409 });
    w.closer.undo('MCP-1', 'ann');
    expect(closedOf(w.store, 'MCP-1')).toBeUndefined();
    expect(w.store.auditOf(['task.close.undone'], { task: 'MCP-1' })[0]).toMatchObject({ actor: 'ann', data: { reason: 'done-another-way', closedBy: 'lee' } });
    expect(() => w.closer.undo('MCP-1', 'ann')).toThrow(/not closed/);
    // closed again after the undo: the newest row wins
    await w.closer.close('MCP-1', 'ann', { reason: 'obsolete' });
    expect(closedTasks(w.store, 'acme').get('MCP-1')).toMatchObject({ by: 'ann', reason: 'obsolete' });
  });
  it('a blocked one is stopped first; a duplicate names a task of the profile; a running or done one is refused', async () => {
    const w = world();
    w.task('MCP-2', 'Blocked'); w.task('MCP-3', 'Failed'); w.task('MCP-4', 'Executing'); w.task('MCP-5', 'Done');
    await expect(w.closer.close('MCP-2', 'lee', { reason: 'duplicate' })).rejects.toThrow(/names the task it repeats/);
    await expect(w.closer.close('MCP-2', 'lee', { reason: 'duplicate', duplicateOf: 'NOPE-9' })).rejects.toMatchObject({ status: 404 });
    await expect(w.closer.close('MCP-2', 'lee', { reason: 'duplicate', duplicateOf: 'MCP-2' })).rejects.toThrow(/itself/);
    await expect(w.closer.close('MCP-2', 'lee', { reason: 'because' })).rejects.toMatchObject({ status: 400 });
    expect(w.stops).toEqual([]);
    const c = await w.closer.close('MCP-2', 'lee', { reason: 'duplicate', duplicateOf: 'MCP-3' });
    expect(c).toMatchObject({ reason: 'duplicate', duplicateOf: 'MCP-3', from: 'Blocked' });
    expect(w.stops).toEqual(['MCP-2 lee closed: duplicate of MCP-3']);
    expect(w.store.getTask('MCP-2')!.state).toBe('Failed');
    await expect(w.closer.close('MCP-4', 'lee', { reason: 'obsolete' })).rejects.toMatchObject({ status: 409 });
    await expect(w.closer.close('MCP-5', 'lee', { reason: 'obsolete' })).rejects.toMatchObject({ status: 409 });
    await expect(w.closer.close('NOPE-1', 'lee', { reason: 'obsolete' })).rejects.toMatchObject({ status: 404 });
  });
  it('bulk: each on its own with its own audit row; a refusal does not stop the others; one Undo for all', async () => {
    const w = world();
    w.task('MCP-6', 'Failed'); w.task('MCP-7', 'Failed'); w.task('MCP-8', 'Executing');
    const r = await w.closer.closeMany(['MCP-6', 'MCP-7', 'MCP-8', 'MCP-6'], 'lee', { reason: 'wont-do' });
    expect(r.map((x) => [x.task, x.ok])).toEqual([['MCP-6', true], ['MCP-7', true], ['MCP-8', false]]);
    expect(w.store.auditOf(['task.closed']).map((x) => [x.task, (x.data as { bulk?: boolean }).bulk])).toEqual([['MCP-6', true], ['MCP-7', true]]);
    expect([...closedTasks(w.store, 'acme').keys()]).toEqual(['MCP-6', 'MCP-7']);
    expect(w.closer.undoMany(['MCP-6', 'MCP-7'], 'lee').every((x) => x.ok)).toBe(true);
    expect(closedTasks(w.store, 'acme').size).toBe(0);
    await expect(w.closer.closeMany([], 'lee', { reason: 'wont-do' })).rejects.toMatchObject({ status: 400 });
    await expect(w.closer.closeMany(Array.from({ length: 201 }, (_, i) => `X-${i}`), 'lee', { reason: 'wont-do' })).rejects.toThrow(/at most 200/);
  });
  it('Why tasks fail: a closed task is resolved and says how it was closed; Undo makes it open again', async () => {
    const w = world();
    const cat = loadCatalogue(EXAMPLES);
    const fa = new FailureAnalyzer({ store: w.store, workspace: 'acme', catalogue: () => cat, now: () => w.clock.t });
    const ops: AutofixOps = { retry: async () => undefined, replanWith: async () => undefined, rerun: () => { throw new Error('no'); }, run: async () => undefined };
    const af = new AutoFixer({ store: w.store, workspace: 'acme', catalogue: () => cat, failures: fa, ops, now: () => w.clock.t });
    w.task('MCP-9', 'Blocked');
    await fa.tick();
    expect(af.list(30).items.find((x) => x.task === 'MCP-9')).toMatchObject({ open: true });
    await w.closer.close('MCP-9', 'lee', { reason: 'obsolete' });
    await fa.tick();
    const it9 = af.list(30).items.find((x) => x.task === 'MCP-9')!;
    expect(it9).toMatchObject({ open: false, resolved: true, closed: { by: 'lee', reason: 'obsolete', from: 'Blocked' } });
    // Undo: the stop the close made is no person's stop of its own (that would resolve it): the failure is open again
    w.clock.t += 1000;
    w.closer.undo('MCP-9', 'lee');
    await fa.tick();
    const back = af.list(30).items.find((x) => x.task === 'MCP-9')!;
    expect(back).toMatchObject({ state: 'Failed', open: true, resolved: false });
    expect(back.closed).toBeUndefined();
    expect(back.stoppedBy).toBeUndefined();
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('a person closes one or many, the lists carry `closed`, Undo; a token gets 403 and nothing is written', async () => {
    const w = world();
    w.task('MCP-10', 'Failed'); w.task('MCP-11', 'Failed'); w.task('MCP-12', 'Blocked');
    w.store.tagTask('MCP-11', 'disk full');
    const cat = loadCatalogue(EXAMPLES);
    const dir = mkdtempSync(join(tmpdir(), 'dop-close-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const lee = tokens.add('lee', []);
    const op = new Operator({ store: w.store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: cat, workspace: 'acme', tokens, now: () => w.clock.t, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: lee }) })).headers.get('set-cookie')!.split(';')[0]!;
    const call = async (method: string, path: string, body?: unknown, o: { token?: boolean } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'X-DOP': '1', ...(o.token ? { Authorization: `Bearer ${lee}` } : { Cookie: cookie }), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    // a token (an MCP client, a script, an agent) never closes, undoes or dismisses
    expect((await call('POST', '/api/tasks/MCP-10/close', { reason: 'obsolete' }, { token: true })).status).toBe(403);
    expect((await call('POST', '/api/tasks/close', { tasks: ['MCP-10'], reason: 'obsolete' }, { token: true })).status).toBe(403);
    expect((await call('POST', '/api/failures/dismiss', { tasks: ['MCP-10'] }, { token: true })).status).toBe(403);
    expect(w.store.auditOf(['task.closed', 'task.autofix'])).toEqual([]);
    // one
    expect((await call('POST', '/api/tasks/MCP-10/close', { reason: 'nope' })).status).toBe(400);
    const one = await call('POST', '/api/tasks/MCP-10/close', { reason: 'duplicate', duplicateOf: 'MCP-11' });
    expect(one).toMatchObject({ status: 200, body: { task: 'MCP-10', state: 'Failed', closed: { by: 'lee', reason: 'duplicate', duplicateOf: 'MCP-11' } } });
    expect((await call('GET', '/api/tasks/MCP-10')).body.closed).toMatchObject({ reason: 'duplicate' });
    const list = (await call('GET', '/api/tasks?view=list')).body as unknown as { key: string; closed?: unknown; themes?: string[] }[];
    expect(list.find((t) => t.key === 'MCP-10')!.closed).toMatchObject({ by: 'lee' });
    expect(list.find((t) => t.key === 'MCP-11')).toMatchObject({ themes: ['disk full'] });
    expect(list.find((t) => t.key === 'MCP-11')!.closed).toBeUndefined();
    expect((await call('POST', '/api/tasks/MCP-10/close/undo', {})).body).toEqual({ task: 'MCP-10', closed: null });
    expect((await call('GET', '/api/tasks/MCP-10')).body.closed).toBeNull();
    // many: the blocked one is stopped first
    const many = await call('POST', '/api/tasks/close', { tasks: ['MCP-10', 'MCP-11', 'MCP-12', 'NOPE-1'], reason: 'obsolete' });
    expect(many.body.results.map((x: { task: string; ok: boolean }) => [x.task, x.ok])).toEqual([['MCP-10', true], ['MCP-11', true], ['MCP-12', true], ['NOPE-1', false]]);
    expect(w.store.getTask('MCP-12')!.state).toBe('Failed');
    expect((await call('POST', '/api/tasks/close/undo', { tasks: ['MCP-10', 'MCP-11'] })).body.results.every((x: { ok: boolean }) => x.ok)).toBe(true);
    expect([...closedTasks(w.store, 'acme').keys()]).toEqual(['MCP-12']);
    // bulk dismiss: each fix dismissed as on its card, one audit row each
    const d = await call('POST', '/api/failures/dismiss', { tasks: ['MCP-10', 'MCP-11'], comment: 'cleanup' });
    expect(d.body.results.map((x: { task: string; ok: boolean }) => [x.task, x.ok])).toEqual([['MCP-10', true], ['MCP-11', true]]);
    expect(w.store.auditOf(['task.autofix']).map((r) => [r.task, (r.data as { status: string }).status])).toEqual([['MCP-10', 'dismissed'], ['MCP-11', 'dismissed']]);
    expect((await call('POST', '/api/failures/dismiss', { tasks: 'MCP-10' })).status).toBe(400);
  });
});
