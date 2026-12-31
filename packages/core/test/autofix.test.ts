/**
 * Fixing failures by itself (SPEC §5.10.22): each kind of fix (a re-plan with the base ref the ticket names, one retry
 * after an infrastructure error, a re-plan with the verifier's notes, a config change proposed for a missing tool, a
 * suggestion for a person or a budget), the one-attempt limit, the kill switch, dry-run and the Policy switch, the
 * proposal path (approved: the task runs again), the backfill (drafts only, Re-run with fix), the model's ref within its
 * budget, the operator's re-plan and re-run, the API, the voice and the chat.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type Task } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { AUTOFIX_DEFAULTS, ApiServer, ApiTokens, AutoFixer, ChatService, FailureAnalyzer, Operator, ScriptedModel, failureNeeds, fixLine, refsIn, type AutofixConfig, type AutofixOps, type FailureItem, type FixPlan, type Script, type StructuredRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const CODE_CHANGE = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: code-change, workspace: acme }
spec:
  title: Code change from an issue
  agent: task-default
  inputs:
    - { name: repo, required: true }
    - { name: ref, required: false }
  steps:
    - { id: read, do: "read the checkout", tier: R, checkout: { host: github, credential: gh-app, repo: "{{repo}}", ref: "{{ref}}" } }
    - { id: change, do: "make the change", tier: R }
    - { id: pr, do: "open the pull request", tier: W0 }
    - { id: apply, do: "apply it", tier: W1 }
`;

function world(o: { autonomy?: string | null; autofix?: string; model?: (r: StructuredRequest) => unknown } = {}) {
  const clock = { t: Date.UTC(2026, 11, 28, 12) };
  const store = memState({ now: () => clock.t });
  const dir = mkdtempSync(join(tmpdir(), 'dop-autofix-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'playbooks', 'code-change.yaml'), CODE_CHANGE);
  const pol = join(dir, 'policy.yaml');
  const extra = [o.autonomy === null ? '' : `  autonomy: ${o.autonomy ?? 'auto'}\n`, o.autofix ? `  context: { autofix: ${o.autofix} }\n` : ''].join('');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n${extra}`));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { report: (r) => { requests.push(r); return (o.model ?? (() => ({ ref: null, why: 'none' })))(r); } }, costUsd: 0.02 });
  const fa = new FailureAnalyzer({ store, workspace: 'acme', catalogue: () => cat, now: () => clock.t });
  const calls: string[] = [];
  const ops: AutofixOps = {
    retry: async (k, by, step) => { calls.push(`retry ${k} ${by} ${step ?? '-'}`); store.setTaskState(k, 'Planned'); },
    replanWith: async (k, by, x) => { calls.push(`replan ${k} ${by} ${JSON.stringify(x.inputs ?? {})}${x.note ? ' +note' : ''}`); store.setTaskState(k, 'Triaged'); },
    rerun: (k, by) => { calls.push(`rerun ${k} ${by}`); return store.upsertTask({ key: `${k}-r1`, workspace: 'acme', title: 'again', state: 'New' }); },
    run: async (k) => { calls.push(`run ${k}`); },
  };
  const proposals = new Map<number, { doc: Record<string, unknown>; by: string; status: string }>();
  const config: AutofixConfig = {
    check: ({ doc }) => ({ ok: true, errors: [], breaks: [], unchanged: false, yaml: JSON.stringify(doc), diff: [{ op: '+', text: JSON.stringify((doc.spec as { tools?: unknown }).tools ?? (doc.spec as { permissions?: unknown }).permissions ?? '') }] }),
    proposeAs: (doc, _a, by) => { const id = proposals.size + 1; proposals.set(id, { doc, by, status: 'proposed' }); return { id }; },
    proposalStatus: (id) => proposals.get(id)?.status,
  };
  const af = new AutoFixer({ store, workspace: 'acme', catalogue: () => cat, failures: fa, ops, config, model, now: () => clock.t });
  /** A task of a playbook whose step blocked: the plan, its steps' states, the agent's words, the ticket. */
  const block = (key: string, x: { playbook?: string; reason: string; step?: string; body?: string; denied?: { tool: string; reason: string }[]; done?: string[]; checkedOut?: string; stopIt?: boolean }) => {
    const pb = x.playbook ?? 'code-change';
    store.upsertTask({ key, workspace: 'acme', title: `Task ${key}`, state: 'New', playbook: pb });
    store.audit({ task: key, actor: 'gitea:ops', kind: 'ticket', data: { key, title: `Task ${key}`, body: x.body ?? '' } });
    const mv = (from: string, to: string, why: string, actor = 'core') => { store.setTaskState(key, to as Task['state']); store.audit({ task: key, actor, kind: 'task.state', data: { from, to, reason: why } }); };
    mv('New', 'Triaged', `playbook ${pb}`, 'coordinator');
    const steps = pb === 'code-change' ? [{ id: 'read', do: 'read', tier: 'R' as const }, { id: 'change', do: 'change', tier: 'R' as const }, { id: 'pr', do: 'pr', tier: 'W0' as const, output: { kind: 'pull-request' as const } }, { id: 'apply', do: 'apply', tier: 'W1' as const }]
      : [{ id: 'change', do: 'change', tier: 'W0' as const }, { id: 'apply', do: 'apply', tier: 'W1' as const }];
    const plan = store.addPlan(key, steps);
    const step = x.step ?? steps[0]!.id;
    for (const s of steps) store.setStep({ task: key, step: s.id, planVersion: plan.version, tier: s.tier, state: s.id === step ? 'failed' : (x.done ?? []).includes(s.id) ? 'done' : 'pending', ...(s.id === step && x.denied ? { result: { outcome: 'blocked', denied: x.denied } } : {}) });
    if (x.checkedOut) store.audit({ task: key, actor: 'core', kind: 'repo.checkout', data: { step, repo: 'acme/app', ref: x.checkedOut, commit: 'abc', dir: 'repo' } });
    mv('Triaged', 'Planned', 'plan v1', 'coordinator'); mv('Planned', 'Executing', `step ${step}`);
    store.audit({ task: key, actor: 'core', kind: 'step.blocked', data: { step, by: 'agent', outcome: 'blocked', reason: x.reason } });
    mv('Executing', 'Blocked', `step ${step} blocked: ${x.reason.slice(0, 40)}`);
    if (x.stopIt) { mv('Blocked', 'Failed', 'stopped by lee: not needed', 'lee'); store.audit({ task: key, actor: 'lee', kind: 'task.stopped', data: { from: 'Blocked', reason: 'not needed' } }); }
  };
  /** The first turn only marks the start (and drafts what failed before): later failures are new. */
  const start = async () => { await fa.tick(); await af.tick(); clock.t += 60_000; };
  const turn = async () => { await fa.tick(); return af.tick(); };
  return { store, cat, fa, af, calls, proposals, requests, clock, block, start, turn };
}

describe('the refs a ticket names', () => {
  it('takes branch names, not words or folders; the newest wins; the wrong one is left out', () => {
    expect(refsIn(['Please fix the login. Base branch: feature/login-2', 'start from `release/2.1`'])).toEqual(['feature/login-2', 'release/2.1']);
    expect(refsIn(['the default branch, not master', 'the branch packages/core is missing'])).toEqual([]);
    expect(refsIn(['work on branch dev', 'https://git.example/acme/app/src/branch/feature/x'], ['dev'])).toEqual(['feature/x']);
  });
});

describe('each kind of fix', () => {
  it('wrong checkout: planned again with the base ref the ticket names, once; the same cause again stops and asks', async () => {
    const w = world();
    await w.start();
    w.block('MCP-1', { reason: 'The checkout is incomplete: no packages/ folder. I need the right branch.', body: 'Add a skin switcher. Work on branch feature/skins.', checkedOut: 'main' });
    const r = await w.turn();
    expect(r).toMatchObject({ drafted: 1, applied: 1, errors: [] });
    expect(w.calls).toEqual(['replan MCP-1 dop-autofix {"ref":"feature/skins"} +note']);
    const fx = w.af.fixOf('MCP-1')!;
    expect(fx).toMatchObject({ action: 'replan', safe: true, status: 'applied', inputs: { ref: 'feature/skins' }, attempt: 1, by: 'rules', category: 'context', code: 'wrong-checkout' });
    expect(fx.note).toContain('Start the work from feature/skins');
    expect(w.store.auditOf(['task.autofix']).map((x) => (x.data as { status: string }).status)).toEqual(['applied']);
    // it blocks again for the same cause: no second run, a person decides
    w.clock.t += 60_000;
    w.block('MCP-1', { reason: 'The checkout is incomplete again: wrong branch.', body: 'Add a skin switcher. Work on branch feature/skins.', checkedOut: 'feature/skins' });
    await w.turn();
    expect(w.calls).toHaveLength(1);
    expect(w.af.fixOf('MCP-1')).toMatchObject({ status: 'suggested', reason: 'the ticket and its comments name no branch' });
    w.clock.t += 60_000;
    w.block('MCP-1', { reason: 'The checkout is incomplete again: wrong branch.', body: 'Add a skin switcher. Work on branch feature/skins-v2.', checkedOut: 'feature/skins' });
    await w.turn();
    expect(w.calls).toHaveLength(1);
    expect(w.af.fixOf('MCP-1')).toMatchObject({ status: 'stopped', reason: expect.stringContaining('a person decides'), attempt: 1 });
    expect(fixLine(w.af.fixOf('MCP-1')!)).toMatch(/stopped: a person decides/);
  });
  it('a ref only the model can find (a link), within the per-fix cap; the answer counts only when the text names it', async () => {
    const w = world({ model: () => ({ ref: 'hotfix-12', why: 'the linked pull request is on hotfix-12' }) });
    await w.start();
    w.block('MCP-2', { reason: 'Wrong branch checked out: the code is not there.', body: 'See https://git.example/acme/app/pulls/12 (hotfix-12) for where it starts.', checkedOut: 'main' });
    await w.turn();
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]).toMatchObject({ role: 'report', use: 'autofix', model: 'claude-opus-5-6', maxBudgetUsd: 0.15 });
    expect(w.requests[0]!.prompt).toContain('LINKS: https://git.example/acme/app/pulls/12');
    expect(w.af.fixOf('MCP-2')).toMatchObject({ by: 'model', inputs: { ref: 'hotfix-12' }, status: 'applied' });
    expect(w.af.spentToday()).toBe(0.02);
    expect(AUTOFIX_DEFAULTS).toMatchObject({ usdPerDay: 3, usdPerFix: 0.15 });
    // a made-up ref never counts
    const v = world({ model: () => ({ ref: 'feature/invented', why: 'guess' }) });
    await v.start();
    v.block('MCP-3', { reason: 'Wrong branch checked out.', body: 'Fix the thing.', checkedOut: 'main' });
    await v.turn();
    expect(v.calls).toEqual([]);
    expect(v.af.fixOf('MCP-3')).toMatchObject({ action: 'suggest', status: 'suggested' });
  });
  it('infrastructure: one retry of the failed step with a fresh checkout; again: stopped', async () => {
    const w = world();
    await w.start();
    w.block('MCP-7', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
    await w.turn();
    expect(w.calls).toEqual(['retry MCP-7 dop-autofix change']);
    expect(w.af.fixOf('MCP-7')).toMatchObject({ action: 'retry', step: 'change', status: 'applied', category: 'infra', code: 'checkout-missing' });
    w.clock.t += 60_000;
    w.block('MCP-7', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
    await w.turn();
    expect(w.calls).toHaveLength(1);
    expect(w.af.fixOf('MCP-7')).toMatchObject({ status: 'stopped' });
  });
  it('a retry of a W1 step is a person\'s; a re-plan after a step wrote (a pull request) too', async () => {
    const w = world();
    await w.start();
    w.block('MCP-9', { step: 'apply', reason: 'no such file or directory: /work/repo', checkedOut: 'main', done: ['read', 'change', 'pr'] });
    await w.turn();
    expect(w.calls).toEqual([]);
    expect(w.af.fixOf('MCP-9')).toMatchObject({ action: 'retry', safe: false, status: 'drafted', reason: 'step apply is W1: a person retries it' });
    w.block('MCP-10', { step: 'change', reason: 'The checkout is incomplete. Use branch feature/a.', done: ['pr'] });
    await w.turn();
    expect(w.calls).toEqual([]);
    expect(w.af.fixOf('MCP-10')).toMatchObject({ action: 'replan', safe: false, reason: 'step pr wrote already: a person decides' });
  });
  it('a wrong plan: planned again with the verifier\'s words', async () => {
    const w = world();
    await w.start();
    w.block('MCP-5', { step: 'change', reason: 'Something odd happened and I stopped.' });
    await w.turn();
    expect(w.calls).toEqual(['replan MCP-5 dop-autofix {} +note']);
    expect(w.af.fixOf('MCP-5')).toMatchObject({ category: 'plan', action: 'replan', status: 'applied', note: expect.stringContaining('The last plan for this ticket failed') });
  });
  it('a missing tool: the Agent change is drafted and proposed (W1), never applied; approved, the task runs again', async () => {
    const w = world();
    await w.start();
    w.block('acme/infra#4', { playbook: 'p6-terraform-change', step: 'change', reason: 'I could not merge: the tool is not granted.', denied: [{ tool: 'merge_pull_request', reason: 'tool server "github-mcp" is not granted to this agent' }] });
    await w.turn();
    expect(w.calls).toEqual([]);
    const fx = w.af.fixOf('acme/infra#4')!;
    expect(fx).toMatchObject({ category: 'tool', action: 'config', safe: false, status: 'proposed', proposal: 1, config: { kind: 'Agent', name: 'terraform-specialist' } });
    const p = w.proposals.get(1)!;
    expect(p.by).toBe('dop-autofix');
    const gh = ((p.doc.spec as { tools: { server: string; allow: string[] }[] }).tools).find((t) => t.server === 'github-mcp')!;
    expect(gh.allow).toContain('merge_pull_request');
    // waiting: nothing runs; approved by a person: the loop runs it again (retry of the failed step)
    await w.turn();
    expect(w.calls).toEqual([]);
    p.status = 'running';
    const r = await w.turn();
    expect(r.rerun).toBe(1);
    expect(w.calls).toEqual(['retry acme/infra#4 dop-autofix change']);
    expect(w.af.fixOf('acme/infra#4')).toMatchObject({ status: 'approved' });
  });
  it('a rejected proposal is dismissed; a person or a budget gets a suggestion only', async () => {
    const w = world();
    await w.start();
    w.block('acme/infra#5', { playbook: 'p6-terraform-change', step: 'change', reason: 'I could not merge.', denied: [{ tool: 'merge_pull_request', reason: 'tool server "github-mcp" is not granted to this agent' }] });
    await w.turn();
    w.proposals.get(1)!.status = 'rejected';
    await w.turn();
    expect(w.af.fixOf('acme/infra#5')).toMatchObject({ status: 'dismissed', reason: 'proposal #1 was rejected' });
    w.store.upsertTask({ key: 'X-4', workspace: 'acme', title: 'budget', state: 'Blocked' });
    w.store.audit({ task: 'X-4', actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Blocked', reason: 'task budget of $2 is spent' } });
    await w.turn();
    expect(w.af.fixOf('X-4')).toMatchObject({ category: 'budget', action: 'suggest', status: 'suggested' });
    expect(w.calls).toEqual([]);
  });
});

describe('what stops it', () => {
  it('the kill switch, dry-run and retry: false stop every automatic run; the draft is written with the reason', async () => {
    for (const [o, why] of [[{ autonomy: null }, /dry-run/], [{ autofix: '{ retry: false }' }, /automatic re-runs are off/]] as const) {
      const w = world(o);
      await w.start();
      w.block('MCP-7', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
      await w.turn();
      expect(w.calls).toEqual([]);
      expect(w.af.fixOf('MCP-7')).toMatchObject({ status: 'drafted', reason: expect.stringMatching(why) });
    }
    const k = world();
    await k.start();
    k.store.addDeny('workspace:acme', 'incident');
    k.block('MCP-7', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
    await k.turn();
    expect(k.calls).toEqual([]);
    expect(k.af.fixOf('MCP-7')).toMatchObject({ status: 'drafted', reason: 'the kill switch is on' });
    await expect(k.af.rerunNow('MCP-7', 'lee')).rejects.toThrow(/kill switch/);
    // dry-run: a config fix is not even proposed by the loop; a person proposes it
    const dry = world({ autonomy: null });
    await dry.start();
    dry.block('acme/infra#6', { playbook: 'p6-terraform-change', step: 'change', reason: 'I could not merge.', denied: [{ tool: 'merge_pull_request', reason: 'tool server "github-mcp" is not granted to this agent' }] });
    await dry.turn();
    expect(dry.proposals.size).toBe(0);
    expect(dry.af.fixOf('acme/infra#6')).toMatchObject({ action: 'config', status: 'drafted', reason: expect.stringContaining('dry-run') });
    expect(dry.af.propose('acme/infra#6', 'lee')).toMatchObject({ status: 'proposed', proposal: 1, actor: 'lee' });
    expect(dry.proposals.get(1)!.by).toBe('lee');
    const off = world({ autofix: '{ on: false }' });
    off.block('MCP-7', { step: 'change', reason: 'no such file or directory: /work/repo' });
    expect(await off.turn()).toMatchObject({ drafted: 0 });
  });
});

describe('the failures from before (backfill)', () => {
  it('get a draft only on the first turn; Re-run with fix runs a failed one again as a new task', async () => {
    const w = world();
    w.block('MCP-12', { step: 'change', reason: 'The checkout is fresh and has none of the edits.', checkedOut: 'main', stopIt: true });
    w.block('MCP-8', { reason: 'Wrong branch. The ticket says: branch feature/eight.', body: 'branch: feature/eight', stopIt: true });
    await w.fa.tick();
    const r = await w.af.tick();
    expect(r).toMatchObject({ drafted: 2, applied: 0 });
    expect(w.calls).toEqual([]);
    expect(w.af.fixOf('MCP-12')).toMatchObject({ backfill: true, action: 'retry', status: 'drafted' });
    expect(w.af.fixOf('MCP-8')).toMatchObject({ backfill: true, action: 'replan', inputs: { ref: 'feature/eight' } });
    const out = await w.af.rerunNow('MCP-8', 'lee');
    expect(out).toMatchObject({ status: 'applied', actor: 'lee', rerun: 'MCP-8-r1' });
    expect(w.calls).toEqual(['rerun MCP-8 lee', 'run MCP-8-r1']);
    const list = w.af.list(30);
    // lee stopped MCP-8 before: the stop resolved it already (owner 2026-12-30), its re-run is listed with it
    expect(list.items.find((x) => x.task === 'MCP-8')).toMatchObject({ rerunState: 'New', open: false, resolved: true, stoppedBy: 'lee' });
    w.store.setTaskState('MCP-8-r1', 'Done');
    expect(w.af.list(30).items.find((x) => x.task === 'MCP-8')).toMatchObject({ resolved: true, open: false });
  });
  it('the list: open ones by cause, the old ones (a week) and the resolved apart; dismiss', async () => {
    const w = world();
    await w.start();
    w.block('MCP-20', { step: 'change', reason: 'no such file or directory: /work/repo' });
    w.store.audit({ task: 'MCP-20', actor: 'core', kind: 'task.state', data: { from: 'Blocked', to: 'Failed', reason: 'gave up' } });
    w.store.setTaskState('MCP-20', 'Failed');
    w.clock.t += 8 * 86_400_000;
    // a missing tool: proposed, never run again alone, so it stays open
    w.block('MCP-21', { playbook: 'p6-terraform-change', step: 'change', reason: 'I could not merge: the tool is not granted.', denied: [{ tool: 'merge_pull_request', reason: 'tool server "github-mcp" is not granted to this agent' }] });
    await w.turn();
    let l = w.af.list(30);
    expect(l.items.map((x) => [x.task, x.open, x.old])).toEqual([['MCP-21', true, false], ['MCP-20', false, true]]);
    expect(l.open).toBe(1);
    expect(l.groups).toEqual([{ category: 'tool', label: 'missing tool', n: 1, open: 1 }]);
    expect(l.auto).toMatchObject({ on: true, usdPerDay: 3, usdPerFix: 0.15 });
    w.af.dismiss('MCP-21', 'lee', 'not worth it');
    l = w.af.list(30);
    expect(l.open).toBe(0);
    expect(l.items.find((x) => x.task === 'MCP-21')).toMatchObject({ resolved: true, fix: { status: 'dismissed', reason: 'not worth it' } });
  });
  it('a person who stopped a task resolves it, also when it blocked on something else first (the stop is in also)', async () => {
    const w = world();
    await w.start();
    w.block('MCP-30', { step: 'change', reason: 'the tool gitea_comment is not granted to this agent', denied: [{ tool: 'gitea_comment', reason: 'tool not granted' }], stopIt: true });
    w.block('MCP-31', { playbook: 'p6-terraform-change', step: 'change', reason: 'I could not merge: the tool is not granted.', denied: [{ tool: 'merge_pull_request', reason: 'tool server "github-mcp" is not granted to this agent' }] });
    await w.turn();
    const l = w.af.list(30);
    const it30 = l.items.find((x) => x.task === 'MCP-30')!;
    expect(it30.failure!.category).not.toBe('human');
    expect(it30.failure!.also).toContainEqual({ category: 'human', code: 'stopped' });
    expect(it30).toMatchObject({ state: 'Failed', open: false, resolved: true, stoppedBy: 'lee' });
    expect(l.items.find((x) => x.task === 'MCP-31')).toMatchObject({ state: 'Blocked', open: true, resolved: false });
    expect(l.items.find((x) => x.task === 'MCP-31')!.stoppedBy).toBeUndefined();
    expect(l.open).toBe(1);
    expect(failureNeeds(l.items).needs.map((x) => x.task)).not.toContain('MCP-30');
  });
});

// ---------------------------------------------------------------- the operator's paths
describe('the operator: plan again with a correction, run a failed task again', () => {
  it('replanWith writes the corrected triage and a note the planner reads; refuses after a write; rerun takes the ticket in anew', async () => {
    const w = world();
    const script: Script = { structured: { triage: () => ({ playbook: 'none', environment: 'unknown', inputs: [], questions: [], tags: [] }), plan: () => ({ steps: [], risks: [], rollback: 'none' }) }, agent: () => ({ calls: [], text: 'ok', outcome: 'blocked', reason: 'stop here' }) };
    const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't' });
    w.block('MCP-30', { reason: 'wrong branch', done: ['pr'] });
    await expect(op.replanWith('MCP-30', 'dop-autofix', { inputs: { ref: 'feature/x' }, why: 'x' })).rejects.toThrow(/wrote already/);
    w.block('MCP-31', { reason: 'wrong branch' });
    w.store.audit({ task: 'MCP-31', actor: 'coordinator', kind: 'triage', data: { playbook: 'code-change', environment: 'dev', inputs: [{ name: 'repo', value: 'acme/app' }], questions: [], tags: [] } });
    await expect(op.replanWith('MCP-31', 'dop-autofix', { inputs: { ref: 'bad ref' }, why: 'x' })).rejects.toThrow();
    await op.replanWith('MCP-31', 'dop-autofix', { inputs: { ref: 'feature/x' }, note: 'Start from feature/x.', why: 'autofix: wrong checkout' }).catch(() => undefined);
    const tri = w.store.auditOf(['triage'], { task: 'MCP-31' }).at(-1)!.data as { inputs: { name: string; value: string }[]; corrected: unknown };
    expect(tri.inputs).toEqual([{ name: 'repo', value: 'acme/app' }, { name: 'ref', value: 'feature/x' }]);
    expect(tri.corrected).toMatchObject({ by: 'dop-autofix', inputs: { ref: 'feature/x' } });
    expect(w.store.auditOf(['task.state'], { task: 'MCP-31' }).map((r) => (r.data as { to: string }).to)).toContain('Triaged');
    expect(w.store.auditOf(['autofix.note'], { task: 'MCP-31' })).toHaveLength(1);
    // the planner was given the note
    expect((op as unknown as { said(k: string): string }).said('MCP-31')).toContain('Start from feature/x.');
    w.block('MCP-32', { reason: 'odd', stopIt: true });
    const n = op.rerun('MCP-32', 'lee', { why: 'autofix', note: 'Use ref feature/y.' });
    expect(n.key).toBe('MCP-32-r1');
    expect(w.store.auditOf(['ticket'], { task: 'MCP-32-r1' })[0]).toMatchObject({ actor: 'gitea:ops', data: { key: 'MCP-32-r1', title: 'Task MCP-32' } });
    expect(w.store.auditOf(['task.rerun'], { task: 'MCP-32' })[0]!.data).toMatchObject({ as: 'MCP-32-r1' });
    expect(op.rerun('MCP-32', 'lee', { why: 'again' }).key).toBe('MCP-32-r2');
    w.block('MCP-33', { reason: 'odd' });
    expect(() => op.rerun('MCP-33', 'lee', { why: 'x' })).toThrow(/only a failed task/);
  });
});

// ---------------------------------------------------------------- API, voice, chat
describe('the API, the voice and the chat', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/failures/inbox; the task view carries the fix; POST …/fix: a token may not; the chat\'s fix_failure', async () => {
    const w = world();
    await w.start();
    w.block('MCP-14', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
    // it ended Failed without a person's stop (a stop resolves it): it waits for a person's Re-run with fix
    w.store.audit({ task: 'MCP-14', actor: 'core', kind: 'task.state', data: { from: 'Blocked', to: 'Failed', reason: 'gave up' } });
    w.store.setTaskState('MCP-14', 'Failed');
    await w.fa.tick();
    await w.af.tick();
    const dir = mkdtempSync(join(tmpdir(), 'dop-autofix-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('lee', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, failures: w.fa, autofix: w.af, now: () => w.clock.t, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() as Record<string, any> }; };
    const l = (await call('GET', '/api/failures/inbox')).body;
    expect(l).toMatchObject({ open: 1, items: [{ task: 'MCP-14', state: 'Failed', failure: { code: 'checkout-missing' }, fix: { action: 'retry', status: 'drafted' } }] });
    // Needs you: the failed task with a draft that waits for a person is a row there (no Failures tab any more)
    const ib = (await call('GET', '/api/inbox')).body;
    expect(ib.failures).toMatchObject([{ task: 'MCP-14', need: 'draft-fix', fix: { status: 'drafted' } }]);
    expect(ib.failuresFixed).toEqual([]);
    expect((await call('GET', '/api/failures/log?days=7')).body).toEqual({ days: 7, items: [], fixed: 0, helped: 0, costUsd: 0 });
    expect((await call('GET', '/api/failures/log?days=5')).status).toBe(400);
    expect((await call('GET', '/api/failures/inbox?days=12')).status).toBe(400);
    expect((await call('GET', '/api/tasks/MCP-14')).body.autofix).toMatchObject({ action: 'retry' });
    // an API token is no person: it never re-runs, approves or dismisses
    expect((await call('POST', `/api/failures/${encodeURIComponent('MCP-14')}/fix`, { action: 'rerun' })).status).toBe(403);
    const chat = new ChatService({ store: w.store, workspace: 'acme', catalogue: () => w.cat, model: new ScriptedModel({ structured: {} }) });
    const tools = (chat as unknown as { tools(a: object): { name: string; run(i: Record<string, string>, s: AbortSignal): Promise<{ text: string; isError?: boolean }> }[] }).tools({ tools: [] });
    const fix = tools.find((x) => x.name === 'fix_failure')!;
    const out = await fix.run({ task: 'MCP-14' }, new AbortController().signal);
    expect(out.text).toContain('fix: Retry step change once with a fresh checkout');
    expect(out.text).toContain('[Why tasks fail → MCP-14](#tasks/failures/MCP-14)');
    expect((await fix.run({ task: 'NOPE-1' }, new AbortController().signal)).isError).toBe(true);
  });
});

// ---------------------------------------------------------------- Needs you rows, the autofix log, the weekly line
describe('where failures show (owner 2026-12-28: Needs you rows and Why tasks fail)', () => {
  const at = Date.UTC(2026, 11, 28, 12);
  const fx = (task: string, x: Partial<FixPlan>): FixPlan => ({ task, category: 'context', code: 'wrong-checkout', failureAt: at, action: 'replan', safe: true, text: 'Plan again.', status: 'drafted', attempt: 0, by: 'rules', actor: 'dop-autofix', at, ...x });
  const item = (task: string, x: Partial<FailureItem>, f: { code?: string; investigate?: boolean } = {}): FailureItem => ({
    task, title: `Task ${task}`, state: 'Failed', open: true, resolved: false, old: false, fix: null,
    failure: { task, state: 'Failed', category: 'context', code: f.code ?? 'wrong-checkout', title: 't', why: 'w', fix: { text: 'f', where: 'w', href: null, ...(f.investigate ? { action: 'investigate' as const } : {}) }, evidence: [], also: [], by: 'rules', confidence: 'high', playbook: null, agent: null, updated: at, at } as unknown as FailureItem['failure'],
    ...x });
  it('each kind waits for a person; what dop ran again itself is "fixed automatically"; a listed playbook choice is not twice', () => {
    const r = failureNeeds([
      item('OPS-3', { fix: fx('OPS-3', { action: 'config', safe: false, status: 'proposed', proposal: 4 }) }),
      item('FIX-2', { fix: fx('FIX-2', { status: 'stopped', reason: 'the same cause came back: a person decides' }) }),
      item('MCP-7', { state: 'Blocked', fix: fx('MCP-7', { action: 'retry', status: 'drafted', reason: 'dry-run' }) }),
      item('MCP-4', { fix: null }, { code: 'no-playbook', investigate: true }),
      item('OPS-1', { fix: fx('OPS-1', { action: 'suggest', status: 'suggested' }) }, { code: 'question-unanswered', investigate: true }),
      item('MCP-5', { state: 'Blocked', fix: null }, { code: 'no-playbook', investigate: true }),
      // dop ran these again: one still running (open), one whose re-run ended Done (resolved)
      item('MCP-8', { state: 'Executing', fix: fx('MCP-8', { status: 'applied', rerun: 'MCP-8-r1' }) }),
      item('MCP-1', { state: 'Executing', open: false, resolved: true, failure: null, fix: fx('MCP-1', { status: 'applied' }) }),
      // a person's own re-run, a dismissed one, an old draft and a plain suggestion: nothing for Needs you
      item('MCP-9', { fix: fx('MCP-9', { status: 'applied', actor: 'lee' }) }),
      item('MCP-10', { open: false, resolved: true, fix: fx('MCP-10', { status: 'dismissed', actor: 'lee' }) }),
      item('MCP-2', { open: false, old: true, fix: fx('MCP-2', { status: 'drafted', backfill: true }) }),
      item('PLAT-1', { fix: fx('PLAT-1', { action: 'suggest', status: 'suggested' }) }, { code: 'budget' }),
    ], new Set(['MCP-5']));
    expect(r.needs.map((x) => `${x.task}:${x.need}`)).toEqual(['OPS-3:fix-ready', 'FIX-2:same-cause', 'MCP-7:draft-fix', 'MCP-4:needs-playbook', 'OPS-1:investigate']);
    expect(r.fixed.map((x) => x.task)).toEqual(['MCP-8', 'MCP-1']);
  });

  it('the autofix log: what dop ran again, its model cost, whether the re-run ended Done; a person\'s own re-run is not dop\'s', async () => {
    const w = world();
    await w.start();
    w.block('MCP-1', { reason: 'The checkout is incomplete: no packages/ folder. I need the right branch.', body: 'Work on branch feature/skins.', checkedOut: 'main' });
    w.block('MCP-2', { step: 'change', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder.', checkedOut: 'main' });
    await w.turn();
    expect(w.af.fixOf('MCP-1')).toMatchObject({ status: 'applied', actor: 'dop-autofix' });
    expect(w.af.fixOf('MCP-2')).toMatchObject({ status: 'applied', action: 'retry' });
    // the model call of a fix is its cost (recordUsage writes it with the task)
    w.store.audit({ task: 'MCP-1', actor: 'core', kind: 'model.usage', data: { what: 'autofix', costUsd: 0.013, workspace: 'acme' } });
    let log = w.af.log(7);
    expect(log.items.map((x) => `${x.task}:${x.action}:${x.outcome}`).sort()).toEqual(['MCP-1:replan:running', 'MCP-2:retry:running']);
    expect(log.items.find((x) => x.task === 'MCP-1')).toMatchObject({ costUsd: 0.013, actor: 'dop-autofix', category: 'context' });
    // MCP-1 ends Done (it helped); MCP-2 blocks again (it did not)
    w.clock.t += 60_000;
    w.store.setTaskState('MCP-1', 'Done');
    w.store.setTaskState('MCP-2', 'Blocked');
    log = w.af.log(7);
    expect(Object.fromEntries(log.items.map((x) => [x.task, x.outcome]))).toEqual({ 'MCP-1': 'helped', 'MCP-2': 'not-helped' });
    expect(log).toMatchObject({ fixed: 2, helped: 1, costUsd: 0.013 });
    // older than the window: left out
    w.clock.t += 8 * 86_400_000;
    expect(w.af.log(7).items).toEqual([]);
    expect(w.af.log(30).items).toHaveLength(2);
  });

  it('the weekly line of the daily brief: on Monday by default, on the day set, never when off', async () => {
    const mk = (autofix?: string) => {
      const w = world(autofix ? { autofix } : {});
      const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
      const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-autofix-week-')), 'api-tokens.json'));
      return { w, api: new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, failures: w.fa, autofix: w.af, now: () => w.clock.t, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]) };
    };
    const { w, api: a } = mk();
    await w.start();
    w.block('MCP-1', { reason: 'The checkout is incomplete: no packages/ folder. I need the right branch.', body: 'Work on branch feature/skins.', checkedOut: 'main' });
    w.block('MCP-3', { reason: 'The checkout is incomplete: wrong branch.', body: 'no branch named here', checkedOut: 'main', stopIt: true });
    await w.turn();
    w.store.setTaskState('MCP-1', 'Done');
    // 2026-12-28 is a Monday: MCP-1 (fixed by dop, done) and MCP-3 (failed) are last week's two
    expect(a.weeklyFailures()).toEqual({ failed: 2, fixed: 1, top: 'context', label: 'missing context', link: '#tasks/failures?days=7', say: 'Last week: 2 failures, 1 fixed by dop, top cause: missing context → Why tasks fail.' });
    w.clock.t += 86_400_000;
    expect(a.weeklyFailures()).toBeNull();
    expect(mk('{ weekly: tuesday }').api.weeklyFailures()).toBeNull();
    const tue = mk('{ weekly: tuesday }');
    tue.w.clock.t += 86_400_000;
    expect(tue.api.weeklyFailures()).toMatchObject({ failed: 0, fixed: 0, top: null, say: 'Last week: 0 failures, 0 fixed by dop → Why tasks fail.' });
    expect(mk('{ weekly: off }').api.weeklyFailures()).toBeNull();
    expect(AUTOFIX_DEFAULTS.weekly).toBe('monday');
  });
});
