/**
 * The step journal's rules (SPEC §5.7.5), without a model: what a step that starts again finds (fresh, in doubt, a
 * recap), which call is given back instead of run (replay), the hash that makes two calls the same, the words a
 * person and the agent read, and the failure analysis of a step blocked in doubt (a person, never an automatic re-run).
 */
import { describe, expect, it } from 'vitest';
import type { JournalRow } from '@devops-operator/state';
import { callLine, callState, classifyFailure, fixVerb, inDoubtReason, journalArgs, journalEntry, journalHash, journalRecap, replayOf, replayText, type FailureRecord } from '../src/index.js';

const T = Date.parse('2026-12-31T10:00:00Z');
const row = (n: number, o: Partial<JournalRow> = {}): JournalRow => ({
  task: 'OPS-1', planVersion: 1, step: 'change', n, attempt: 0, session: 's1', tool: 'run', target: 'kube', tier: 'W0',
  argsHash: `h${n}`, args: `{"command":"kubectl apply -f m${n}.yaml","server":"kube"}`, state: 'done', intentAt: T + n, result: `exit 0\napplied ${n}`, endedAt: T + n + 1, fence: 1, ...o,
});

describe('a step that starts again: the rules matrix', () => {
  it('no rows, or rows of another attempt only: a fresh start', () => {
    expect(journalEntry([], 0)).toEqual({ kind: 'fresh' });
    // a person retried (attempt 7 now): the rows of the run before do not count, an intent among them neither
    expect(journalEntry([row(1, { attempt: 0, state: 'intent', result: undefined, endedAt: undefined })], 7)).toEqual({ kind: 'fresh' });
  });

  it('every call has its result (done or failed): a recap of all of them, oldest first', () => {
    const rows = [row(1), row(2, { state: 'error', result: 'exit 1' })];
    expect(journalEntry(rows, 0)).toEqual({ kind: 'recap', rows });
  });

  it('a call with an intent and no result: in doubt, whatever else ran; the first such call is named', () => {
    const doubt = row(2, { state: 'intent', result: undefined, endedAt: undefined });
    expect(journalEntry([row(1), doubt, row(3, { state: 'intent', result: undefined })], 0)).toEqual({ kind: 'in-doubt', row: doubt });
    // only the current attempt counts: an old intent before a retry, then calls that finished
    expect(journalEntry([row(1, { attempt: 0, state: 'intent', result: undefined }), row(2, { attempt: 5 })], 5)).toMatchObject({ kind: 'recap', rows: [{ n: 2 }] });
  });

  it('replay: an identical call (tool and hash) of an earlier session with a result is given back, once each', () => {
    const rows = [row(1, { argsHash: 'same' }), row(2, { argsHash: 'same' }), row(3, { argsHash: 'other' })];
    const given = new Set<number>();
    const a = replayOf(rows, 'run', 'same', 's2', given);
    expect(a?.n).toBe(1);
    given.add(a!.n);
    expect(replayOf(rows, 'run', 'same', 's2', given)?.n).toBe(2);
    given.add(2);
    // a third identical call: nothing recorded is left, it runs
    expect(replayOf(rows, 'run', 'same', 's2', given)).toBeUndefined();
  });

  it('replay: never the same session, never a call without its result, never another tool or other arguments', () => {
    expect(replayOf([row(1, { argsHash: 'x' })], 'run', 'x', 's1', new Set())).toBeUndefined();
    expect(replayOf([row(1, { argsHash: 'x', state: 'intent', result: undefined })], 'run', 'x', 's2', new Set())).toBeUndefined();
    expect(replayOf([row(1, { argsHash: 'x' })], 'ssh_run', 'x', 's2', new Set())).toBeUndefined();
    expect(replayOf([row(1, { argsHash: 'x' })], 'run', 'y', 's2', new Set())).toBeUndefined();
    // a call that failed is given back failed too: the agent decides, nothing runs twice by itself
    expect(replayOf([row(1, { argsHash: 'x', state: 'error', result: 'exit 1' })], 'run', 'x', 's2', new Set())).toMatchObject({ n: 1, state: 'error' });
  });
});

describe('the same call', () => {
  it('the prose fields (why, risk, estimate) do not count; JSON spacing does not count; the command and the tool do', () => {
    const a = journalHash('ssh_run', { host: 'web-1', argv: '["systemctl","restart","nginx"]', why: 'nginx answers 502' });
    expect(journalHash('ssh_run', { host: 'web-1', argv: '[ "systemctl", "restart", "nginx" ]', why: 'restart it again', risk: 'low', estimate: '5 s' })).toBe(a);
    expect(journalHash('ssh_run', { host: 'web-2', argv: '["systemctl","restart","nginx"]', why: 'x' })).not.toBe(a);
    expect(journalHash('ssh_run', { host: 'web-1', argv: '["systemctl","reload","nginx"]', why: 'x' })).not.toBe(a);
    expect(journalHash('run', { host: 'web-1', argv: '["systemctl","restart","nginx"]' })).not.toBe(a);
    expect(journalHash('mcp__gh__create_issue', { arguments: '{"title":"a","body":"b"}' })).toBe(journalHash('mcp__gh__create_issue', { arguments: '{ "body": "b", "title": "a" }' }));
    expect(journalArgs({ server: 'kube', command: 'kubectl apply -f a.yaml', dir: '', why: 'w' })).toEqual({ server: 'kube', command: 'kubectl apply -f a.yaml' });
  });
});

describe('the state a command depends on', () => {
  it('git: a push depends on HEAD and the remote refs, any other git write on this worker and its status', () => {
    expect(callState(['git', 'push', 'origin', 'fix-1'])).toEqual({ git: { kind: 'push' }, files: [] });
    expect(callState(['git', '-C', 'repo', 'push', '-u', 'origin', 'fix-1'])).toEqual({ git: { kind: 'push', dir: 'repo' }, files: [] });
    expect(callState(['git', 'commit', '-m', 'x'])).toEqual({ git: { kind: 'local' }, files: [] });
    expect(callState(['git', '-c', 'core.x=y', 'checkout', '-b', 'b'])).toEqual({ git: { kind: 'local' }, files: [] });
  });

  it('the files a change reads: kubectl -f, helm -f/--values, the terraform plan file; others none', () => {
    expect(callState(['kubectl', 'apply', '-f', 'a.yaml', '--filename=b.yaml', '-n', 'web'])).toEqual({ files: ['a.yaml', 'b.yaml'] });
    expect(callState(['helm', 'upgrade', 'web', './chart', '-f', 'values.yaml', '--values=prod.yaml'])).toEqual({ files: ['values.yaml', 'prod.yaml'] });
    expect(callState(['terraform', 'apply', '-input=false', 'tfplan'])).toEqual({ files: ['tfplan'] });
    expect(callState(['terraform', 'apply', '-var', 'x=1'])).toEqual({ files: [] });
    expect(callState(['kubectl', 'rollout', 'restart', 'deploy/web'])).toEqual({ files: [] });
    expect(callState(['aws', 's3', 'cp', 'a', 's3://b/a'])).toEqual({ files: [] });
  });

  it('the state is part of the hash; rerun is not', () => {
    const i = { server: 'git', command: 'git push origin fix-1' };
    expect(journalHash('run', i, '{"head":"a"}')).not.toBe(journalHash('run', i, '{"head":"b"}'));
    expect(journalHash('run', i, '{"head":"a"}')).toBe(journalHash('run', { ...i, rerun: 'the branch moved' }, '{"head":"a"}'));
    expect(journalHash('run', i)).not.toBe(journalHash('run', i, '{"head":"a"}'));
  });
});

describe('the words', () => {
  it('the call in one line: the command, the argv, or the MCP arguments, with where it went', () => {
    expect(callLine(row(1))).toBe('run on kube: kubectl apply -f m1.yaml');
    expect(callLine({ tool: 'ssh_run', target: 'web-1', args: '{"argv":["systemctl","restart","nginx"],"host":"web-1"}' })).toBe('ssh_run on web-1: ["systemctl","restart","nginx"]');
    expect(callLine({ tool: 'mcp__gh__create_issue', target: 'gh', args: '{"arguments":{"title":"a"}}' })).toBe('mcp__gh__create_issue on gh: {"title":"a"}');
  });

  it('the recap lists what ran with its result, and says an identical call is given back', () => {
    const r = journalRecap([row(1), row(2, { state: 'error', result: 'exit 1\nerror: forbidden' })]);
    expect(r).toContain('cut off (core stopped or restarted)');
    expect(r).toContain('1. run on kube: kubectl apply -f m1.yaml → done at 2026-12-31T10:00:00.002Z: exit 0 applied 1');
    expect(r).toContain('2. run on kube: kubectl apply -f m2.yaml → failed at');
    expect(r).toContain('error: forbidden');
    expect(r).toMatch(/identical to one above is not run again/);
    expect(journalRecap([row(1)], true)).toContain('This step ran before it waited.');
    expect(journalRecap([])).toBe('');
  });

  it('a replayed call says so before its recorded result', () => {
    expect(replayText(row(4))).toMatch(/^\[not run again: this exact call already ran in this step \(journal call 4, 2026-12-31T10:00:00\.005Z\); its recorded result follows\. If it must run again, call it with "rerun" and one sentence why\]\nexit 0\napplied 4$/);
  });

  it('in doubt: the reason names the call and when it started, and asks a person to look first', () => {
    const r = inDoubtReason(row(3, { tool: 'ssh_run', target: 'web-1', args: '{"argv":["docker","builder","prune","-f"],"host":"web-1"}', state: 'intent' }));
    expect(r).toBe('core stopped during a changing call of this step, so it may have run, or half ran, and the result is not known: ssh_run on web-1: ["docker","builder","prune","-f"] (started 2026-12-31T10:00:00.003Z). Nothing runs again by itself: look at the target, then retry the step');
  });

  it('the failure analysis: a person checks the target (category human), so autofix never re-runs it', () => {
    const reason = inDoubtReason(row(1, { state: 'intent' }));
    const rec: FailureRecord = {
      task: { key: 'OPS-1', state: 'Blocked', updated: 2000 }, steps: [{ step: 'change', state: 'failed', result: { outcome: 'blocked', reason, by: 'core' } }],
      audit: [
        { seq: 1, at: 1000, actor: 'core', kind: 'step.blocked', data: { step: 'change', outcome: 'blocked', reason, by: 'core' } },
        { seq: 2, at: 1001, actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Blocked', reason: `step change blocked: ${reason}` } },
      ],
    };
    const f = classifyFailure(rec)!;
    expect(f).toMatchObject({ category: 'human', code: 'in-doubt', confidence: 'high', fix: { href: '#task/OPS-1' } });
    expect(f.why).toContain('kubectl apply -f m1.yaml');
    expect(fixVerb('in-doubt')).toBe('Check the target, then retry');
  });
});
