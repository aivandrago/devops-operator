/**
 * get_task and list_tasks for a task's agent (task-read.ts, owner 2026-12-30; repro MCP-8-r1-investigate, FIX-13):
 * read-only, this workspace only, redacted as the API redacts for tokens, a cap of its own apart from search_knowledge.
 */
import { describe, expect, it } from 'vitest';
import { memState } from '../../state/test/stores.js';
import { TASK_READ_CALLS, makeRedactor, taskReadTools } from '../src/index.js';

const SECRET = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789';

function world() {
  const store = memState();
  store.upsertTask({ key: 'MCP-8', workspace: 'acme', title: 'Fix the site build', state: 'New', playbook: 'code-change' });
  store.audit({ task: 'MCP-8', actor: 'gitea:ops', kind: 'ticket', data: { key: 'MCP-8', title: 'Fix the site build', body: `The build fails. Token for the test: ${SECRET}` } });
  const plan = store.addPlan('MCP-8', [{ id: 'read', do: 'read', tier: 'R' }, { id: 'pr', do: 'open the pr', tier: 'W0' }]);
  store.setStep({ task: 'MCP-8', step: 'read', planVersion: plan.version, tier: 'R', state: 'done', result: { text: 'read it', outcome: 'done', reason: 'the branch is main already' } });
  store.setStep({ task: 'MCP-8', step: 'pr', planVersion: plan.version, tier: 'W0', state: 'failed', result: 'no pull request was drafted (open_pull_request)' });
  store.audit({ task: 'MCP-8', actor: 'core', kind: 'step.blocked', data: { step: 'pr', by: 'core', reason: 'no pull request was drafted (open_pull_request)' } });
  store.setTaskState('MCP-8', 'Failed');
  store.audit({ task: 'MCP-8', actor: 'lee', kind: 'task.stopped', data: { from: 'Blocked', reason: 'not needed' } });
  store.upsertTask({ key: 'FIX-13', workspace: 'acme', title: 'Look into MCP-8', state: 'Executing', playbook: 'investigate' });
  store.upsertTask({ key: 'OTHER-1', workspace: 'zeta', title: 'Another profile', state: 'Done' });
  const tools = taskReadTools({ store, workspace: 'acme', task: 'FIX-13', step: 'read', redact: makeRedactor() });
  const run = (name: string, i: Record<string, string>) => tools.find((t) => t.name === name)!.run(i, new AbortController().signal);
  return { store, tools, run };
}

describe('get_task and list_tasks', () => {
  it('get_task: the ticket, the steps and how they ended, the block and the stop; secrets redacted', async () => {
    const w = world();
    expect(w.tools.map((t) => t.name)).toEqual(['get_task', 'list_tasks']);
    const r = await w.run('get_task', { key: 'MCP-8' });
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toContain(SECRET);
    const v = JSON.parse(r.text);
    expect(v).toMatchObject({ key: 'MCP-8', state: 'Failed', playbook: 'code-change', ticket: { title: 'Fix the site build' }, stopped: { by: 'lee', reason: 'not needed' } });
    expect(v.ticket.body).toContain('The build fails.');
    expect(v.plan).toEqual([
      { id: 'read', do: 'read', tier: 'R', state: 'done', result: 'the branch is main already' },
      { id: 'pr', do: 'open the pr', tier: 'W0', state: 'failed', result: 'no pull request was drafted (open_pull_request)' },
    ]);
    expect(v.blocks[0]).toMatchObject({ step: 'pr', reason: 'no pull request was drafted (open_pull_request)' });
  });
  it('this workspace only; an unknown key says so; list_tasks filters by state and words', async () => {
    const w = world();
    expect(await w.run('get_task', { key: 'OTHER-1' })).toMatchObject({ isError: true, text: 'no task OTHER-1 in this profile' });
    const all = await w.run('list_tasks', {});
    expect(all.text).toContain('MCP-8 · Failed · Fix the site build · code-change');
    expect(all.text).not.toContain('OTHER-1');
    expect((await w.run('list_tasks', { state: 'Failed' })).text.split('\n')).toHaveLength(1);
    expect((await w.run('list_tasks', { q: 'look into' })).text).toMatch(/^FIX-13 · Executing/);
    expect((await w.run('list_tasks', { state: 'Gone' })).isError).toBe(true);
  });
  it('a cap of its own (each read is a task.read row), apart from the knowledge searches', async () => {
    const w = world();
    for (let i = 0; i < TASK_READ_CALLS; i++) expect((await w.run('get_task', { key: 'MCP-8' })).isError).toBeFalsy();
    const r = await w.run('list_tasks', {});
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining(`the cap is ${TASK_READ_CALLS}`) });
    expect(w.store.auditOf(['task.read'], { task: 'FIX-13' })).toHaveLength(TASK_READ_CALLS);
    expect(w.store.auditOf(['knowledge.search'])).toEqual([]);
  });
});
