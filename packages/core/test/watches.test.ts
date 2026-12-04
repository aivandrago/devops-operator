import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  BACKOFF_MS, Operator, ScriptedModel, Watcher, dnsRecord, githubChecks, httpStatus, jiraStatus, parseDuration,
  type ProbeDeps, type Runner, type WatchEvent,
} from '../src/index.js';

const T0 = Date.UTC(2026, 11, 4, 9);

/** A fake service: routes by URL substring to a JSON body or status. */
function fakeFetch(routes: Record<string, () => { status?: number; body?: unknown }>) {
  const calls: string[] = [];
  const fetch: ProbeDeps['fetch'] = async (_svc, url) => {
    calls.push(url);
    const k = Object.keys(routes).find((r) => url.includes(r));
    if (!k) throw new Error(`unexpected ${url}`);
    const r = routes[k]!();
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  };
  return { fetch, calls };
}

const runs = (...xs: [string, string, string | null][]) => ({ body: { check_runs: xs.map(([name, status, conclusion]) => ({ name, status, conclusion })) } });

describe('probes', () => {
  it('github-checks: pending, green and red', async () => {
    let state = runs(['test (22)', 'in_progress', null], ['lint', 'completed', 'success']);
    const { fetch } = fakeFetch({ '/pulls/812': () => ({ body: { head: { sha: 'abc1234' } } }), '/check-runs': () => state });
    const spec = githubChecks.parse('acme/infra#812');
    expect(spec).toEqual({ repo: 'acme/infra', pr: '812' });
    expect(await githubChecks.check(spec, { fetch })).toMatchObject({ state: 'pending', summary: '1/2 checks finished' });
    state = runs(['test (22)', 'completed', 'success'], ['lint', 'completed', 'success']);
    expect(await githubChecks.check(spec, { fetch })).toMatchObject({ state: 'ok', summary: 'CI green, 2/2 checks' });
    state = runs(['test (22)', 'completed', 'failure'], ['lint', 'in_progress', null]);
    expect(await githubChecks.check(spec, { fetch })).toMatchObject({ state: 'failed', summary: 'red CI: test (22)' });
    expect(() => githubChecks.parse('infra 812')).toThrow(/owner\/repo/);
  });

  it('jira-status: reached, still open, closed another way', async () => {
    let st = { name: 'In Progress', statusCategory: { key: 'indeterminate' } };
    const { fetch } = fakeFetch({ '/issue/PLAT-101': () => ({ body: { fields: { status: st } } }) });
    const spec = jiraStatus.parse('PLAT-101 = Done');
    const deps = { fetch, jiraBase: 'https://acme.atlassian.net' };
    expect((await jiraStatus.check(spec, deps)).state).toBe('pending');
    st = { name: "Won't do", statusCategory: { key: 'done' } };
    expect(await jiraStatus.check(spec, deps)).toMatchObject({ state: 'failed', summary: "PLAT-101 ended as Won't do, not Done" });
    st = { name: 'Done', statusCategory: { key: 'done' } };
    expect((await jiraStatus.check(spec, deps)).state).toBe('ok');
  });

  it('http and dns', async () => {
    let code = 503;
    const { fetch } = fakeFetch({ 'status.acme.io': () => ({ status: code }) });
    const h = httpStatus.parse('https://status.acme.io/health');
    expect((await httpStatus.check(h, { fetch })).state).toBe('pending');
    code = 200;
    expect((await httpStatus.check(h, { fetch })).state).toBe('ok');
    expect(() => httpStatus.parse('http://plain')).toThrow();

    let answer = ['old.acme.net.'];
    const resolve = async () => answer;
    const d = dnsRecord.parse('status.acme.io CNAME edge.acme.net');
    expect((await dnsRecord.check(d, { fetch, resolve })).summary).toBe('status.acme.io resolves to old.acme.net.');
    answer = ['Edge.acme.net.'];
    expect((await dnsRecord.check(d, { fetch, resolve })).state).toBe('ok');
  });

  it('durations', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('2h')).toBe(7_200_000);
    expect(parseDuration('99h')).toBe(24 * 3_600_000);
    expect(parseDuration(undefined)).toBe(3_600_000);
    expect(() => parseDuration('soon')).toThrow();
  });
});

function world(routes: Parameters<typeof fakeFetch>[0], extra: { allow?: () => string | undefined } = {}) {
  const clock = { t: T0 };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing' });
  const events: WatchEvent[] = [];
  const { fetch, calls } = fakeFetch(routes);
  const w = new Watcher({ store, deps: { fetch, jiraBase: 'https://acme.atlassian.net' }, notify: (e) => { events.push(e); }, now: () => clock.t, ...extra });
  return { clock, store, events, w, calls };
}

describe('watcher', () => {
  it('polls with backoff and reports success once', async () => {
    let green = false;
    const { clock, store, events, w, calls } = world({
      '/pulls/812': () => ({ body: { head: { sha: 'abc1234' } } }),
      '/check-runs': () => (green ? runs(['t', 'completed', 'success']) : runs(['t', 'queued', null])),
    });
    const watch = w.add('PLAT-1', 'pr', 'github-checks', 'acme/infra#812', '30m');
    const gaps: number[] = [];
    for (let i = 0; i < 4; i++) {
      await w.tick();
      const next = store.getWatch(watch.id)!.nextAt;
      gaps.push(next - clock.t);
      clock.t = next;
    }
    expect(gaps).toEqual(BACKOFF_MS);
    clock.t -= 1;
    expect(await w.tick()).toEqual([]); // not due yet: a tick between polls makes no call
    expect(calls.length).toBe(8);
    clock.t += 1;
    green = true;
    const ended = await w.tick();
    expect(ended).toMatchObject([{ outcome: 'fired', summary: 'CI green, 1/1 checks', what: 'CI on acme/infra PR 812', step: 'pr' }]);
    expect(events.length).toBe(1);
    expect(await w.tick()).toEqual([]);
    expect(store.auditRows().map((r) => r.kind)).toEqual(expect.arrayContaining(['watch.added', 'watch.probe', 'watch.fired']));
  });

  it('reports failure, timeout and probe errors too', async () => {
    const { clock, events, w } = world({
      '/pulls/1': () => ({ body: { head: { sha: 'abc1234' } } }),
      '/check-runs': () => runs(['test (22)', 'completed', 'failure']),
      '/issue/PLAT-2': () => ({ body: { fields: { status: { name: 'Open', statusCategory: { key: 'new' } } } } }),
      '/issue/PLAT-3': () => ({ status: 403 }),
    });
    w.add('PLAT-1', undefined, 'github-checks', 'acme/infra#1');
    w.add('PLAT-1', undefined, 'jira-status', 'PLAT-2=Done', '90s');
    w.add('PLAT-1', undefined, 'jira-status', 'PLAT-3=Done', '2h');
    for (let i = 0; i < 8; i++) { await w.tick(); clock.t += 5 * 60_000; }
    const by = Object.fromEntries(events.map((e) => [e.what, e]));
    expect(by['CI on acme/infra PR 1']).toMatchObject({ outcome: 'failed', summary: 'red CI: test (22)' });
    expect(by['PLAT-2 to Done']).toMatchObject({ outcome: 'timeout', summary: expect.stringContaining('last seen: PLAT-2 is Open') });
    expect(by['PLAT-3 to Done']).toMatchObject({ outcome: 'error', summary: expect.stringContaining('HTTP 403') });
    expect(events.length).toBe(3);
  });

  it('the kill switch ends a watch as an error, fire and cancel end it once, and bad input is refused', async () => {
    let stop: string | undefined;
    const { events, w, store } = world({ '/issue/': () => ({ body: { fields: { status: { name: 'Open', statusCategory: { key: 'new' } } } } }) }, { allow: () => stop });
    const a = w.add('PLAT-1', undefined, 'jira-status', 'PLAT-5=Done');
    const b = w.add('PLAT-1', undefined, 'jira-status', 'PLAT-6=Done');
    const c = w.add('PLAT-1', undefined, 'jira-status', 'PLAT-7=Done');
    await w.fire(a.id, 'Jira webhook: Done', 'jira');
    await w.cancel(b.id, 'dana');
    expect(await w.fire(b.id, 'late', 'x')).toBeUndefined();
    stop = 'workspace acme is stopped';
    await w.tick();
    expect(events.map((e) => [e.outcome, e.summary])).toEqual([
      ['fired', 'Jira webhook: Done (by jira)'], ['cancelled', 'cancelled by dana'], ['error', 'probe refused: workspace acme is stopped'],
    ]);
    expect(store.getWatch(c.id)!.status).toBe('error');
    expect(() => w.add('PLAT-1', undefined, 'k8s-rollout', 'x')).toThrow(/unknown watch kind/);
    expect(() => w.add('PLAT-1', undefined, 'jira-status', 'nope')).toThrow(/KEY-123/);
  });
});

describe('operator with watches', () => {
  it('a step waits on CI with no model calls while waiting, then resumes with only the short event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    const p = join(dir, 'policy.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
    const clock = { t: T0 };
    const store = new SqliteStateStore(':memory:', { now: () => clock.t });
    let green = false;
    const { fetch } = fakeFetch({
      '/pulls/812': () => ({ body: { head: { sha: 'abc1234' } } }),
      '/check-runs': () => (green ? runs(['test (22)', 'completed', 'success']) : runs(['test (22)', 'in_progress', null])),
    });
    const events: WatchEvent[] = [];
    const watcher = new Watcher({ store, deps: { fetch }, notify: (e) => { events.push(e); }, now: () => clock.t });
    const model = new ScriptedModel({
      structured: {
        triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: (req) => (req.prompt.includes('Plan step pr') && !req.prompt.includes('Outcome:')
        ? { calls: [{ tool: 'wait_for', input: { kind: 'github-checks', target: 'acme/infra#812', timeout: '1h' } }], text: 'opened PR 812, waiting for CI' }
        : { calls: [], text: 'ok' }),
    });
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const op = new Operator({ store, catalogue: loadCatalogue(dir), model, workspace: 'acme', runner, owner: 'core-1', watcher });
    op.intake({ key: 'PLAT-20', title: 'resize', requester: 'dana' });

    expect(await op.run('PLAT-20')).toMatchObject({ state: 'Waiting', step: 'pr', what: 'github-checks' });
    expect(store.getSteps('PLAT-20').find((s) => s.step === 'pr')!.state).toBe('waiting');
    const before = model.log.length;

    for (let i = 0; i < 5; i++) { clock.t += 5 * 60_000; await watcher.tick(); }
    expect(await op.run('PLAT-20')).toMatchObject({ state: 'Waiting' }); // still waiting: run() itself makes no model call
    expect(model.log.length).toBe(before);

    green = true;
    clock.t += 5 * 60_000;
    expect(await watcher.tick()).toMatchObject([{ outcome: 'fired', task: 'PLAT-20' }]);
    expect(await op.run('PLAT-20')).toMatchObject({ state: 'AwaitingApproval', step: 'apply' });
    const woke = model.log.filter((l) => l.kind === 'agent' && l.prompt.includes('Plan step pr'));
    expect(woke.length).toBe(2);
    expect(woke[1]!.prompt).toContain('Outcome: fired: CI green, 1/1 checks');
    expect(woke[1]!.prompt).toContain('opened PR 812, waiting for CI');
    expect(woke[1]!.prompt).not.toContain('in_progress');
    expect(store.getSteps('PLAT-20').find((s) => s.step === 'pr')!.state).toBe('done');
  });
});
