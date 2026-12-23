import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Daemon, Operator, Pollers, ScriptedModel, TOKEN_ESTIMATES, Watcher, recentOf, savedTokens,
  type Probe, type Runner, type Script, type Tracker,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const T0 = Date.UTC(2026, 11, 18, 9);

const script: Script = {
  structured: {
    triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'done', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

function world() {
  const clock = { t: T0 };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const pollers = new Pollers({ store, now: () => clock.t });
  return { clock, store, pollers };
}

describe('pollers registry', () => {
  it('adds runs up per day, estimates the saving and shows the last run', () => {
    const { clock, store, pollers } = world();
    pollers.register({ id: 'intake:jira:x', name: 'Jira intake x', service: 'Jira', kind: 'intake', unit: 'ticket', everyMs: 60_000, perRun: 'look', perItem: 'ticket', link: { href: '#config/Intake/x', label: 'Intake x' } });
    pollers.register({ id: 'scan:flow', name: 'Flow scan', service: 'state store', kind: 'scan', unit: 'ticket', perRun: 'look', perItem: 'task', state: () => ({ on: false, why: 'switched off' }) });
    pollers.report('intake:jira:x', { ok: true, read: 5, byCode: 4, byModel: 1 });
    pollers.report('intake:jira:x', { ok: true, read: 5, byCode: 5 });
    clock.t += 1000;
    pollers.report('intake:jira:x', { ok: false, error: 'Jira answered 401 for token=abcdefghijklmnop' });
    const v = pollers.view();
    expect(v.day).toBe('2026-12-18');
    const jira = v.components.find((c) => c.id === 'intake:jira:x')!;
    expect(jira.today).toEqual({ runs: 3, errors: 1, read: 10, byCode: 9, byModel: 1, tokens: 0, saved: 3 * TOKEN_ESTIMATES.look + 9 * TOKEN_ESTIMATES.ticket });
    expect(jira.last).toEqual({ at: T0 + 1000, ok: false, read: 0, error: expect.stringContaining('[REDACTED') });
    expect(jira.last!.error).not.toContain('abcdefghijklmnop');
    expect(jira).toMatchObject({ on: true, everyMs: 60_000, link: { href: '#config/Intake/x' }, estimate: { perRun: TOKEN_ESTIMATES.look, perItem: TOKEN_ESTIMATES.ticket } });
    const scan = v.components.find((c) => c.id === 'scan:flow')!;
    expect(scan).toMatchObject({ on: false, why: 'switched off', last: null, today: { runs: 0, saved: 0 } });
    // the intake comes first, then the scan
    expect(v.components.map((c) => c.kind)).toEqual(['intake', 'scan']);
    expect(v.total).toEqual({ byCode: 9, byModel: 1, tokens: 0, saved: jira.today.saved });
    // the next day: zeros, the last run stays
    clock.t += 86_400_000;
    const next = pollers.view().components.find((c) => c.id === 'intake:jira:x')!;
    expect(next.today).toMatchObject({ runs: 0, read: 0, saved: 0 });
    expect(next.last?.ok).toBe(false);
  });

  it('the median run time and the last failure come from the ring of runs', () => {
    const { clock, pollers } = world();
    pollers.register({ id: 'intake:jira:x', name: 'Jira intake x', service: 'Jira', kind: 'intake', unit: 'ticket', everyMs: 60_000, perRun: 'look', perItem: 'ticket' });
    pollers.register({ id: 'scan:flow', name: 'Flow scan', service: 'state store', kind: 'scan', unit: 'ticket', perRun: 'look', perItem: 'task' });
    for (const ms of [400, 100, 300, 200]) { clock.t += 1000; pollers.report('intake:jira:x', { ok: true, read: 1, ms }); }
    clock.t += 1000;
    pollers.report('intake:jira:x', { ok: false, error: 'HTTP 502', ms: 900 });
    const failedAt = clock.t;
    clock.t += 1000;
    pollers.report('intake:jira:x', { ok: true, read: 2, count: false, ms: 5 }); // pushed between looks: not a timed run
    pollers.report('scan:flow', { ok: true, read: 3 });
    const v = pollers.view('24h');
    expect(v.components.find((c) => c.id === 'intake:jira:x')!.recent).toEqual({ medianMs: 300, timed: 5, lastErrorAt: failedAt });
    expect(v.components.find((c) => c.id === 'scan:flow')!.recent).toEqual({ medianMs: null, timed: 0, lastErrorAt: null });
    expect(recentOf([{ at: 1, ms: 10, ok: true }, { at: 2, ms: 20, ok: true }])).toEqual({ medianMs: 15, timed: 2, lastErrorAt: null });
  });

  it('model tokens of a shared kind of call are split by what each component handed on', () => {
    const { store, pollers } = world();
    for (const n of ['a', 'b']) pollers.register({ id: `slack:${n}`, name: n, service: 'Slack', kind: 'filter', unit: 'message', perItem: 'message', usage: 'slack-sort' });
    pollers.report('slack:a', { ok: true, read: 10, byCode: 7, byModel: 3 });
    pollers.report('slack:b', { ok: true, read: 4, byCode: 3, byModel: 1 });
    store.audit({ actor: 'core', kind: 'model.usage', data: { what: 'slack-sort', costUsd: 0.001, inputTokens: 700, outputTokens: 100 } });
    store.audit({ actor: 'core', kind: 'model.usage', data: { what: 'triage', costUsd: 0.01, inputTokens: 5000 } });
    const v = pollers.view();
    expect(v.components.map((c) => [c.id, c.today.tokens, c.today.saved])).toEqual([['slack:a', 600, 7 * TOKEN_ESTIMATES.message], ['slack:b', 200, 3 * TOKEN_ESTIMATES.message]]);
    expect(v.total).toMatchObject({ byCode: 10, byModel: 4, tokens: 800 });
  });

  it('a group is replaced as a whole; pushed items add without a run', () => {
    const { pollers } = world();
    pollers.replaceGroup('sources', [{ id: 'source:a', name: 'a', service: 'Kubernetes API', kind: 'operator-read', unit: 'object', perItem: 'object' }, { id: 'source:b', name: 'b', service: 'Kubernetes API', kind: 'operator-read', unit: 'object', perItem: 'object' }]);
    pollers.replaceGroup('sources', [{ id: 'source:b', name: 'b', service: 'Kubernetes API', kind: 'operator-read', unit: 'object', perItem: 'object' }]);
    expect(pollers.view().components.map((c) => c.id)).toEqual(['source:b']);
    pollers.report('source:b', { ok: true, read: 2, byCode: 2, count: false });
    expect(pollers.view().components[0]!.today).toMatchObject({ runs: 0, read: 2, byCode: 2 });
    expect(savedTokens({ perRun: 'look', perItem: 'none' }, { runs: 2, byCode: 9 })).toBe(2 * TOKEN_ESTIMATES.look);
  });
});

describe('pollers history and detail', () => {
  it('hours for 24 h, UTC days for 14 and 30 days, per component and in total, with the saving', () => {
    const { clock, pollers } = world();
    pollers.register({ id: 'intake:jira:x', name: 'Jira intake x', service: 'Jira', kind: 'intake', unit: 'ticket', perRun: 'look', perItem: 'ticket' });
    pollers.register({ id: 'watch:http', name: 'Watch: HTTP answer', service: 'HTTP', kind: 'watch', unit: 'look', perItem: 'check' });
    // three days ago, two hours ago, and now (T0 is 09:00 UTC)
    clock.t = T0 - 3 * 86_400_000;
    pollers.report('intake:jira:x', { ok: true, read: 5, byCode: 5 });
    clock.t = T0 - 2 * 3_600_000;
    pollers.report('intake:jira:x', { ok: false, error: 'Jira answered 503' });
    pollers.report('gone:one', { ok: true, read: 1, byCode: 1 });
    clock.t = T0 + 60_000;
    pollers.report('intake:jira:x', { ok: true, read: 4, byCode: 3, byModel: 1, ms: 250 });
    pollers.report('watch:http', { ok: true, read: 1, byCode: 1 });

    const h = pollers.history('24h');
    expect(h.step).toBe('hour');
    expect(h.at).toHaveLength(24);
    expect(h.at[23]).toBe(T0);
    expect(h.at[0]).toBe(T0 - 23 * 3_600_000);
    // the look three days ago is not in the last 24 hours
    expect(h.total.runs.reduce((a, b) => a + b, 0)).toBe(4);
    expect(h.components['intake:jira:x']!.errors[21]).toBe(1);
    expect(h.components['intake:jira:x']!.byModel[23]).toBe(1);
    expect(h.total.saved[23]).toBe(TOKEN_ESTIMATES.look + 3 * TOKEN_ESTIMATES.ticket + TOKEN_ESTIMATES.check);
    // a component that is gone counts, but saves nothing: its estimates are not known any more
    expect(h.components['gone:one']!.runs[21]).toBe(1);
    expect(h.components['gone:one']!.saved[21]).toBe(0);

    const d = pollers.history('14d');
    expect(d.step).toBe('day');
    expect(d.at).toHaveLength(14);
    expect(new Date(d.at[13]!).toISOString()).toBe('2026-12-18T00:00:00.000Z');
    expect(d.components['intake:jira:x']!.runs.slice(-4)).toEqual([1, 0, 0, 2]);
    expect(d.total.byCode.slice(-4)).toEqual([5, 0, 0, 5]);
    expect(pollers.history('30d').at).toHaveLength(30);
    // the overview carries the 14 days by default
    expect(pollers.view().history.range).toBe('14d');
    expect(pollers.view('24h').history.step).toBe('hour');
  });

  it('a component\'s page: what it does and calls, its history, the last runs; unknown ones are undefined', () => {
    const { clock, pollers } = world();
    pollers.register({
      id: 'intake:gitea:x', name: 'Gitea intake x', service: 'Gitea', kind: 'intake', unit: 'ticket', perRun: 'look', perItem: 'ticket',
      does: 'Asks Gitea for issues.', saves: 'No agent loop.', calls: [{ method: 'GET', path: '/api/v1/repos/{owner}/{repo}/issues?labels={labels}' }],
    });
    for (let i = 0; i < 55; i++) { clock.t += 1000; pollers.report('intake:gitea:x', { ok: i !== 54, read: i, byCode: i, ms: 10 + i, ...(i === 54 ? { error: 'Gitea answered 502' } : {}) }); }
    const d = pollers.detail('intake:gitea:x', '24h')!;
    expect(d.component).toMatchObject({ id: 'intake:gitea:x', does: 'Asks Gitea for issues.', saves: 'No agent loop.', calls: [{ method: 'GET' }], group: null });
    expect(d.runs).toHaveLength(50);
    expect(d.runs[0]).toMatchObject({ ok: false, error: 'Gitea answered 502', ms: 64, run: true });
    expect(d.runs[49]!.read).toBe(5);
    expect(d.history.total.runs[23]).toBe(55);
    expect(d.waits).toBeUndefined();
    expect(pollers.detail('nope')).toBeUndefined();
  });

  it('a watch component lists the waits now and the last ones that ended, with how they ended', async () => {
    const { clock, store, pollers } = world();
    let state: 'pending' | 'ok' = 'pending';
    const probe: Probe<{ t: string }> = { kind: 'http', parse: (t) => ({ t }), describe: (s) => `${s.t} answers 2xx`, check: async () => ({ state, summary: state === 'ok' ? 'answered 200' : 'answered 503' }), does: 'Asks an endpoint.', calls: [{ method: 'GET', path: '{url}' }] };
    const w = new Watcher({ store, deps: { fetch: async () => new Response('{}') }, notify: () => undefined, probes: [probe], now: () => clock.t, pollers });
    store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing' });
    store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 't', state: 'Executing' });
    w.add('PLAT-1', 'up', 'http', 'https://a.example/health', '1h', clock.t);
    await w.tick();
    state = 'ok';
    w.add('PLAT-2', undefined, 'http', 'https://b.example/health', '1h', clock.t + 1000);
    clock.t += 1000;
    let d = pollers.detail('watch:http')!;
    expect(d.component.calls).toEqual([{ method: 'GET', path: '{url}' }]);
    expect(d.component.does).toContain('Asks an endpoint.');
    expect(d.component.saves).toContain('one model turn on every look');
    expect(d.waits!.active.map((x) => [x.task, x.what, x.attempts, x.summary])).toEqual([['PLAT-1', 'https://a.example/health answers 2xx', 1, 'answered 503'], ['PLAT-2', 'https://b.example/health answers 2xx', 0, null]]);
    expect(pollers.view().waits.map((x) => [x.task, x.component])).toEqual([['PLAT-2', 'watch:http'], ['PLAT-1', 'watch:http']]);
    clock.t += 60_000;
    await w.tick();
    d = pollers.detail('watch:http')!;
    expect(d.waits!.active).toEqual([]);
    expect(d.waits!.ended.map((x) => [x.task, x.status, x.summary])).toEqual(expect.arrayContaining([['PLAT-1', 'fired', 'answered 200'], ['PLAT-2', 'fired', 'answered 200']]));
    // the last runs: two looks that ended the waits, each with its pushed ending, then the first look
    expect(d.runs.map((r) => r.run)).toEqual([false, true, false, true, true]);
    expect(d.runs[4]).toMatchObject({ ok: true, read: 1, byCode: 1 });
  });
});

describe('the loop reports to the registry', () => {
  it('a tracker: tickets new to the model, known ones settled by code, comments, errors and off', async () => {
    const { clock, store, pollers } = world();
    const catalogue = loadCatalogue(EXAMPLES);
    const operator = new Operator({ store, catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'pollers-test' });
    let fail = false;
    let off: string | undefined;
    const comments = [{ key: 'PLAT-1', id: 'c1', author: 'dana', text: 'use m7i', at: T0 }];
    const t: Tracker = {
      source: 'jira:platform-jira', name: 'Jira', settings: '#config/Intake/platform-jira/shared', everyMs: 60_000,
      enabled: () => !off, off: () => off,
      poll: async () => { if (fail) throw new Error('Jira answered 503'); return [{ key: 'PLAT-1', title: 'one' }, { key: 'PLAT-2', title: 'two' }]; },
      comment: async () => 'posted', transition: async () => 'moved',
      comments: async () => comments,
    };
    const d = new Daemon({ operator, store, trackers: [t], pollers, now: () => clock.t, settleMs: 0 });
    await d.tick();
    clock.t += 61_000;
    await d.tick();
    let v = pollers.view();
    const intake = v.components.find((c) => c.id === 'intake:jira:platform-jira')!;
    expect(intake).toMatchObject({ name: 'Jira intake platform-jira', kind: 'intake', on: true, everyMs: 60_000, link: { href: '#config/Intake/platform-jira/shared' } });
    expect(intake.today).toMatchObject({ runs: 2, read: 4, byModel: 2, byCode: 2 });
    // the comment is passed on once; read again on the next look, it is settled by code
    expect(v.components.find((x) => x.id === 'comments:jira:platform-jira')!.today).toMatchObject({ runs: 2, read: 2, byModel: 1, byCode: 1 });
    fail = true;
    clock.t += 61_000;
    await d.tick();
    v = pollers.view();
    expect(v.components.find((x) => x.id === 'intake:jira:platform-jira')!.last).toMatchObject({ ok: false, error: 'Jira answered 503' });
    // a failed poll does not stop the comments
    expect(v.components.find((x) => x.id === 'comments:jira:platform-jira')!.today).toMatchObject({ runs: 3, read: 3, byModel: 1, byCode: 2 });
    off = 'switched off in Settings';
    expect(pollers.view().components.find((x) => x.id === 'intake:jira:platform-jira')).toMatchObject({ on: false, why: 'switched off in Settings' });
    await d.runs.idle();
  });

  it('a watch: a look that keeps waiting is settled by code, its ending goes to the agent', async () => {
    const { clock, store, pollers } = world();
    let state: 'pending' | 'ok' = 'pending';
    const probe: Probe<{ t: string }> = { kind: 'github-checks', parse: (t) => ({ t }), describe: () => 'CI', check: async () => ({ state, summary: state }) };
    const w = new Watcher({ store, deps: { fetch: async () => new Response('{}') }, notify: () => undefined, probes: [probe], now: () => clock.t, pollers });
    expect(pollers.view().components.map((c) => [c.id, c.name, c.service])).toEqual([['watch:github-checks', 'Watch: CI checks', 'GitHub']]);
    store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing' });
    w.add('PLAT-1', 'ci', 'github-checks', 'acme/infra#1', '1h', clock.t);
    await w.tick();
    expect(pollers.view().components[0]).toMatchObject({ why: '1 waiting', today: { runs: 1, read: 1, byCode: 1, byModel: 0, saved: TOKEN_ESTIMATES.check } });
    state = 'ok';
    clock.t += 60_000;
    await w.tick();
    expect(pollers.view().components[0]).toMatchObject({ why: 'nothing waits', today: { runs: 2, read: 2, byCode: 1, byModel: 1 } });
  });
});

describe('GET /api/pollers', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('needs a token and lists the registered components with their numbers', async () => {
    const { store, pollers } = world();
    const catalogue = loadCatalogue(EXAMPLES);
    const op = new Operator({ store, catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'pollers-test' });
    const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-pol-')), 'api-tokens.json'));
    const lead = tokens.add('platform-lead');
    pollers.register({ id: 'intake:jira:platform-jira', name: 'Jira intake platform-jira', service: 'Jira', kind: 'intake', unit: 'ticket', perRun: 'look', perItem: 'ticket' });
    pollers.report('intake:jira:platform-jira', { ok: true, read: 3, byCode: 2, byModel: 1 });
    api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, pollers });
    const { port } = await api.listen(0);
    expect((await fetch(`http://127.0.0.1:${port}/api/pollers`)).status).toBe(401);
    const r = await fetch(`http://127.0.0.1:${port}/api/pollers`, { headers: { Authorization: `Bearer ${lead}` } });
    expect(r.status).toBe(200);
    const v = await r.json() as { total: Record<string, number>; components: { id: string; today: Record<string, number> }[]; estimates: Record<string, number> };
    expect(v.components).toHaveLength(1);
    expect(v.components[0]).toMatchObject({ id: 'intake:jira:platform-jira', today: { read: 3, byCode: 2, byModel: 1 } });
    expect(v.total).toEqual({ byCode: 2, byModel: 1, tokens: 0, saved: TOKEN_ESTIMATES.look + 2 * TOKEN_ESTIMATES.ticket });
    expect(v.estimates.ticket).toBe(TOKEN_ESTIMATES.ticket);
    expect((v as unknown as { history: { range: string; at: number[] } }).history).toMatchObject({ range: '14d' });
    expect((v as unknown as { history: { at: number[] } }).history.at).toHaveLength(14);
    const auth = { headers: { Authorization: `Bearer ${lead}` } };
    expect((await fetch(`http://127.0.0.1:${port}/api/pollers?range=7d`, auth)).status).toBe(400);
    // one component with its history and its last runs
    const one = await fetch(`http://127.0.0.1:${port}/api/pollers/${encodeURIComponent('intake:jira:platform-jira')}?range=24h`, auth);
    expect(one.status).toBe(200);
    const dv = await one.json() as { component: { id: string; calls: unknown[] }; history: { step: string; at: number[]; total: { runs: number[] } }; runs: { read: number; ok: boolean }[] };
    expect(dv.component).toMatchObject({ id: 'intake:jira:platform-jira', calls: [] });
    expect(dv.history.step).toBe('hour');
    expect(dv.history.total.runs[23]).toBe(1);
    expect(dv.runs).toEqual([expect.objectContaining({ ok: true, read: 3, byCode: 2, byModel: 1, run: true })]);
    expect((await fetch(`http://127.0.0.1:${port}/api/pollers/nope`, auth)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/pollers/intake:jira:platform-jira`)).status).toBe(401);
  });
});
