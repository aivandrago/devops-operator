/**
 * Quick actions on findings (SPEC §5.11.6): Not current (resolved now, reopened by the same condition), Expected (its own
 * key muted for good, with a reason), Not needed (its rule muted on its target or everywhere, listed in Muted), each
 * with Undo and an audit row; bulk; Suggest (by the state and the knowledge, else the small model, capped; never
 * applied); only a person. Sample data only.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, FindingMutes, FindingSuggester, Operator, ScriptedModel, fixHint, findingScope, parseScope, probeTarget, scopeKey, scopeText,
  type ModelPort, type Runner,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const HOUR = 3_600_000;

const probe = (store: RecordStateStore, host: string, fp: string) => store.upsertFinding({
  workspace: 'acme', kind: 'alert', key: `alert:mon:${fp}`, title: `ProbeFailed on https://${host}/health`, figure: 4, hours: null,
  data: { source: 'mon', alert: 'ProbeFailed', severity: 'warning', state: 'firing', fingerprint: fp, labels: { alertname: 'ProbeFailed', job: 'blackbox', instance: `https://${host}/health` } },
  proposal: `https://${host}/health does not answer.`,
}).finding;
const disk = (store: RecordStateStore, host: string, fp: string) => store.upsertFinding({
  workspace: 'acme', kind: 'alert', key: `alert:mon:${fp}`, title: `DiskSpaceHigh on ${host}`, figure: 5, hours: null,
  data: { source: 'mon', alert: 'DiskSpaceHigh', severity: 'warning', host, state: 'firing', fingerprint: fp, labels: { host, instance: host } },
  proposal: `${host}: disk 91% full.`,
}).finding;

describe('scopes and hints', () => {
  it('a finding\'s rule and target; a rule mute key reads back; the text people see', () => {
    const store = memState();
    const p = probe(store, 'crm.example.com', 'a1');
    expect(findingScope(p)).toEqual({ rule: 'am:ProbeFailed', label: 'ProbeFailed', target: 'https://crm.example.com/health' });
    expect(parseScope(scopeKey('am:ProbeFailed', 'web-1'))).toEqual({ rule: 'am:ProbeFailed', target: 'web-1' });
    expect(parseScope(scopeKey('am:ProbeFailed'))).toEqual({ rule: 'am:ProbeFailed', target: null });
    expect(parseScope('alert:mon:a1')).toBeUndefined();
    expect(scopeText(scopeKey('am:DiskSpaceHigh', 'web-1'))).toBe('alert DiskSpaceHigh on web-1');
    expect(scopeText(scopeKey('ward:WL-001'), 'Privileged container')).toBe('Ward check Privileged container everywhere');
  });

  it('a probe alert says the fix is in the monitoring configuration, with the file the knowledge names', () => {
    const store = memState();
    const p = probe(store, 'crm.example.com', 'a1');
    expect(probeTarget(p)).toEqual({ url: 'https://crm.example.com/health', job: 'blackbox' });
    expect(probeTarget(disk(store, 'web-1', 'b1'))).toBeUndefined();
    const search = () => [
      { kind: 'chunk' as const, ref: 'D1', text: 'Readme: the CRM moved', repo: 'acme/ops', path: 'README.md' },
      { kind: 'chunk' as const, ref: 'D2', text: '- targets: [https://crm.example.com/health]', repo: 'acme/ops', path: 'monitoring/scrape.yml' },
    ];
    expect(fixHint(p, search)).toMatchObject({ repo: 'acme/ops', path: 'monitoring/scrape.yml', ticket: true, text: expect.stringContaining('remove the probe in acme/ops: monitoring/scrape.yml') });
    expect(fixHint(p)).toMatchObject({ text: expect.stringContaining('the monitoring configuration (job blackbox)') });
    expect(fixHint(disk(store, 'web-1', 'b1'))).toBeUndefined();
  });

  it('a rule mute holds every finding of its rule on its target, or everywhere; the auto-filing check sees it too', () => {
    const store = memState();
    const a = disk(store, 'web-1', 'd1'), b = disk(store, 'web-2', 'd2'), c = probe(store, 'x.example.com', 'p1');
    const mutes = new FindingMutes({ store, workspace: 'acme', now: Date.now });
    store.muteFinding({ workspace: 'acme', key: scopeKey('am:DiskSpaceHigh', 'web-1'), reason: 'Not needed', by: 'ann', at: Date.now(), until: null, mode: 'forever', fp: 'quick:not-needed' });
    expect([!!mutes.active(a), !!mutes.active(b), !!mutes.active(c)]).toEqual([true, false, false]);
    store.muteFinding({ workspace: 'acme', key: scopeKey('am:DiskSpaceHigh'), reason: 'Not needed', by: 'ann', at: Date.now(), until: null, mode: 'forever', fp: 'quick:not-needed' });
    expect([!!mutes.active(a), !!mutes.active(b), !!mutes.active(c)]).toEqual([true, true, false]);
  });
});

describe('Suggest', () => {
  it('by the state and the knowledge first ($0); the model only when neither says, capped; nothing is applied', async () => {
    let now = Date.parse('2026-12-30T12:00:00Z');
    const store = memState({ now: () => now });
    const stale = disk(store, 'old-1', 's1');
    now += 72 * HOUR;
    const fresh = disk(store, 'web-1', 'f1');
    const gone = disk(store, 'crm-1', 'g1');
    const exp = disk(store, 'lab-1', 'e1');
    const other = disk(store, 'web-2', 'o1');
    const search = (text: string) => [
      { kind: 'fact' as const, ref: 'F3', text: 'crm-1 was decommissioned on 2026-12-20; the CRM moved to the new panel.' },
      { kind: 'fact' as const, ref: 'F4', text: 'lab-1 runs full disks on purpose: it is the load test box.' },
    ].filter((f) => text.split(' ').some((w) => f.text.includes(w)));
    const calls: { maxBudgetUsd?: number; prompt: string }[] = [];
    const model: ModelPort = {
      structured: async (req) => { calls.push({ ...(req.maxBudgetUsd !== undefined ? { maxBudgetUsd: req.maxBudgetUsd } : {}), prompt: req.prompt }); return { value: { pick: 'none', why: 'disk really fills up' } as never, usage: { costUsd: 0.004 } }; },
      agent: async () => { throw new Error('no agent'); },
    };
    const sg = new FindingSuggester({ store, workspace: 'acme', search, model, modelId: () => 'claude-haiku-5', now: () => now, limits: { usd: 0.01 } });
    const r = await sg.suggest('ann', [stale, fresh, gone, exp, other].map((f) => store.getFinding(f.id)!));
    expect(r.items.map((x) => [x.pick, x.by])).toEqual([['not-current', 'rule'], [null, 'model'], ['not-needed', 'rule'], ['expected', 'rule'], [null, 'model']]);
    expect(r.items[0]!.why).toMatch(/has not reported it for 72 h/);
    expect(r.items[2]).toMatchObject({ refs: ['F3'], why: expect.stringContaining('decommissioned') });
    expect(calls.map((c) => c.maxBudgetUsd)).toEqual([0.01, 0.01]);
    expect(r.costUsd).toBe(0.008);
    // cached: a second press costs nothing
    const again = await sg.suggest('ann', [store.getFinding(fresh.id)!]);
    expect(again.items[0]).toMatchObject({ cached: true });
    expect(calls).toHaveLength(2);
    // nothing was applied
    expect(store.listMutes('acme')).toEqual([]);
    expect(store.getFinding(stale.id)!.status).toBe('open');
    expect(store.auditOf(['finding.suggested']).length).toBe(2);
  });

  it('without a model: by code only, says so; a resolved alert is Not current', async () => {
    const store = memState();
    const f = disk(store, 'web-1', 'r1');
    store.resolveFinding(f.id, { ...f.data, state: 'resolved' });
    const g = disk(store, 'web-2', 'r2');
    const sg = new FindingSuggester({ store, workspace: 'acme' });
    const r = await sg.suggest('ann', [store.getFinding(f.id)!, g]);
    expect(r.items.map((x) => x.pick)).toEqual(['not-current', null]);
    expect(r.model.on).toBe(false);
    expect(r.items[1]!.why).toMatch(/no model asked/);
  });
});

// ------------------------------------------------------------------ the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fq-'));
  cpSync(EXAMPLES, join(dir, 'cat'), { recursive: true });
  const cat = loadCatalogue(join(dir, 'cat'));
  const store = memState();
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'fq-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const ann = tokens.add('ann', ['platform-lead']);
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ann }) })).headers.get('set-cookie')!.split(';')[0]!;
  const quick = (body: Record<string, unknown>) => call('POST', '/api/findings/quick', { cookie, body });
  const undo = (body: Record<string, unknown>) => call('POST', '/api/findings/quick/undo', { cookie, body: { undo: true, ...body } });
  const open = async () => ((await call('GET', '/api/findings', { cookie })).json.findings as { id: number }[]).map((x) => x.id).sort((a, b) => a - b);
  return { store, ann, cookie, call, quick, undo, open };
}

describe('the API: /api/findings/quick', () => {
  it('only a person: an API token gets 403 for the three actions, Undo and Suggest', async () => {
    const w = await world();
    const f = disk(w.store, 'web-1', 'd1');
    for (const [path, body] of [['/api/findings/quick', { action: 'not-current', ids: [f.id] }], ['/api/findings/quick', { action: 'expected', ids: [f.id], reason: 'x' }],
      ['/api/findings/quick', { action: 'not-needed', ids: [f.id] }], ['/api/findings/quick/undo', { keys: ['x'] }], ['/api/findings/suggest', { ids: [f.id] }]] as const) {
      expect((await w.call('POST', path, { token: w.ann, body })).status).toBe(403);
    }
    expect(w.store.getFinding(f.id)!.status).toBe('open');
    expect((await w.quick({ action: 'shout', ids: [f.id] })).status).toBe(400);
    expect((await w.quick({ action: 'not-current', ids: [] })).status).toBe(400);
    expect((await w.quick({ action: 'not-needed', ids: [f.id], scope: 'galaxy' })).status).toBe(400);
  });

  it('Not current: resolved now with who; the same condition reopens it as the same finding; Undo reopens it as it was', async () => {
    const w = await world();
    const f = disk(w.store, 'web-1', 'd1');
    const r = await w.quick({ action: 'not-current', ids: [f.id] });
    expect(r).toMatchObject({ status: 200, json: { undo: { ids: [f.id], keys: [] }, results: [{ id: f.id, ok: true }] } });
    expect(w.store.getFinding(f.id)).toMatchObject({ status: 'resolved', data: { state: 'resolved', quick: { action: 'not-current', by: 'ann' } } });
    expect(await w.open()).toEqual([]);
    expect(w.store.auditOf(['finding.not-current'])[0]).toMatchObject({ actor: 'ann', data: { ids: [f.id] } });
    // Undo: open again, its data as before
    expect((await w.undo({ ids: [f.id] })).json).toMatchObject({ reopened: 1 });
    expect(w.store.getFinding(f.id)).toMatchObject({ status: 'open', data: { state: 'firing' } });
    expect(w.store.getFinding(f.id)!.data.quick).toBeUndefined();
    // resolved again, then the source reports it again: the same finding, open
    await w.quick({ action: 'not-current', ids: [f.id] });
    const again = disk(w.store, 'web-1', 'd1');
    expect(again.id).toBe(f.id);
    expect(again.status).toBe('open');
    // a finding that is not open is refused
    w.store.dismissFinding(f.id, 'ann');
    expect((await w.quick({ action: 'not-current', ids: [f.id] })).json.results[0]).toMatchObject({ ok: false, status: 409 });
  });

  it('Expected: a reason is required; its own key muted for good, listed in Muted with the reason; Undo unmutes', async () => {
    const w = await world();
    const f = disk(w.store, 'lab-1', 'e1');
    const g = disk(w.store, 'lab-2', 'e2');
    expect((await w.quick({ action: 'expected', ids: [f.id] })).status).toBe(400);
    const r = await w.quick({ action: 'expected', ids: [f.id], reason: 'the load test box fills its disk on purpose' });
    expect(r.json.undo).toEqual({ ids: [], keys: [f.key] });
    expect(w.store.getMute('acme', f.key)).toMatchObject({ mode: 'forever', until: null, fp: 'quick:expected', by: 'ann', reason: 'the load test box fills its disk on purpose' });
    expect(await w.open()).toEqual([g.id]);
    const list = (await w.call('GET', '/api/findings', { cookie: w.cookie })).json;
    expect(list.muted).toEqual([expect.objectContaining({ key: f.key, muted: expect.objectContaining({ quick: 'expected', reason: 'the load test box fills its disk on purpose', forText: 'for good' }) })]);
    expect(w.store.auditOf(['finding.expected'])[0]).toMatchObject({ actor: 'ann', data: { ids: [f.id], reason: 'the load test box fills its disk on purpose' } });
    expect((await w.undo({ keys: [f.key] })).json).toMatchObject({ unmuted: 1 });
    expect(await w.open()).toEqual([f.id, g.id]);
  });

  it('Not needed: its rule on its target, or everywhere; one row in Muted with how many it holds, Unmute; bulk; the probe hint', async () => {
    const w = await world();
    const a = disk(w.store, 'web-1', 'd1'), b = disk(w.store, 'web-2', 'd2'), p = probe(w.store, 'crm.example.com', 'p1');
    const v = (await w.call('GET', `/api/findings/${a.id}/quick`, { cookie: w.cookie })).json;
    expect(v).toMatchObject({ rule: 'am:DiskSpaceHigh', target: 'web-1', scopes: { target: { open: 1, text: 'alert DiskSpaceHigh on web-1' }, everywhere: { open: 2, text: 'alert DiskSpaceHigh everywhere' } } });
    expect(v.hint).toBeUndefined();
    const r = await w.quick({ action: 'not-needed', ids: [a.id] });
    expect(r.json.undo.keys).toEqual([scopeKey('am:DiskSpaceHigh', 'web-1')]);
    expect(await w.open()).toEqual([b.id, p.id]);
    // a new finding of the same rule on the same target stays muted; another target does not
    const a2 = w.store.upsertFinding({ ...a, key: 'alert:mon:d1b', data: { ...a.data, fingerprint: 'd1b' } }).finding;
    expect(await w.open()).toEqual([b.id, p.id]);
    // everywhere
    const e = await w.quick({ action: 'not-needed', ids: [b.id], scope: 'everywhere', reason: 'we watch disks in the cloud console' });
    expect(e.json.undo.keys).toEqual([scopeKey('am:DiskSpaceHigh')]);
    expect(await w.open()).toEqual([p.id]);
    const muted = (await w.call('GET', '/api/findings', { cookie: w.cookie })).json.muted as { key: string; rule?: boolean; held?: number; title: string; muted: { reason: string; quick?: string } }[];
    expect(muted.filter((m) => m.rule).map((m) => [m.title, m.held, m.muted.quick]).sort()).toEqual([['alert DiskSpaceHigh everywhere', 1, 'not-needed'], ['alert DiskSpaceHigh on web-1', 2, 'not-needed']]);
    expect(w.store.auditOf(['finding.not-needed']).map((x) => (x.data as { scope: string }).scope)).toEqual(['target', 'everywhere']);
    // Unmute the rule from Muted
    expect((await w.call('POST', '/api/findings/quick/undo', { cookie: w.cookie, body: { keys: [scopeKey('am:DiskSpaceHigh')] } })).json).toMatchObject({ unmuted: 1 });
    expect(await w.open()).toEqual([b.id, p.id]);
    expect(a2.id).toBeGreaterThan(0);
    // a probe: the answer says where the real fix is
    const h = await w.quick({ action: 'not-needed', ids: [p.id] });
    expect(h.json.hint).toMatchObject({ ticket: true, text: expect.stringContaining('remove the probe') });
    // bulk Not current over several, one Undo
    const c1 = disk(w.store, 'db-1', 'c1'), c2 = disk(w.store, 'db-2', 'c2');
    const bulk = await w.quick({ action: 'not-current', ids: [c1.id, c2.id, b.id] });
    expect(bulk.json.results.every((x: { ok: boolean }) => x.ok)).toBe(true);
    expect(w.store.auditOf(['finding.not-current']).at(-1)).toMatchObject({ data: { bulk: true, ids: [c1.id, c2.id, b.id] } });
    expect((await w.undo({ ids: bulk.json.undo.ids })).json.reopened).toBe(3);
  });

  it('Suggest through the API: one item per finding, nothing applied', async () => {
    const w = await world();
    const f = disk(w.store, 'web-1', 'd1');
    w.store.resolveFinding(f.id, { ...f.data, state: 'resolved' });
    const r = await w.call('POST', '/api/findings/suggest', { cookie: w.cookie, body: { ids: [f.id] } });
    expect(r.json.items).toEqual([expect.objectContaining({ id: f.id, pick: 'not-current', by: 'rule' })]);
    expect(w.store.getFinding(f.id)!.data.quick).toBeUndefined();
  });
});
