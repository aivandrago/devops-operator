/**
 * The contract of a component (SPEC §5.22.7): every registered component answers every row, the evidence it names is
 * in the code, every route and token role of the internal API belongs to a registered component, and Health shows each
 * one. A new component that skips a row, or a new internal route nobody registered, fails here.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import {
  ApiServer, ApiTokens, COMPONENTS, CONTRACT_ROWS, Operator, POLLER_GROUPS, PollerHub, ScriptedModel, WebhookReceiver,
} from '@devops-operator/core';
import { memState } from '../../state/test/stores.js';
import { GROUP_TOKENS } from '../src/serve.js';
import { nodeVersion, poller, receiver } from '../src/pollers.js';

const ROOT = join(import.meta.dirname, '../../..');
const API = readFileSync(join(ROOT, 'packages/core/src/api.ts'), 'utf8');

const closers: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c.close(); });

describe('the contract of a component: what is registered', () => {
  it('every component answers every row; a gap has its size; ids are unique', () => {
    expect(new Set(COMPONENTS.map((c) => c.id)).size).toBe(COMPONENTS.length);
    for (const c of COMPONENTS) {
      expect(c.section, c.id).toMatch(/^§5\.22/);
      expect(Object.keys(c.rows).sort(), c.id).toEqual([...CONTRACT_ROWS].sort());
      for (const row of CONTRACT_ROWS) {
        const a = c.rows[row];
        const at = `${c.id} / ${row}`;
        expect(['meets', 'gap', 'n/a'], at).toContain(a.status);
        expect(a.how.length, at).toBeGreaterThan(20);
        if (a.status !== 'n/a') expect(a.where.length, `${at}: evidence`).toBeGreaterThan(0);
        if (a.status === 'gap') expect(['S', 'M', 'L'], `${at}: a gap has a size`).toContain(a.size);
      }
    }
  });

  it('the evidence of every row is in the file it names', () => {
    const miss: string[] = [];
    for (const c of COMPONENTS) for (const row of CONTRACT_ROWS) for (const w of c.rows[row].where) {
      const i = w.indexOf(': ');
      const file = w.slice(0, i), text = w.slice(i + 2);
      expect(i, w).toBeGreaterThan(0);
      if (!existsSync(join(ROOT, file)) || !readFileSync(join(ROOT, file), 'utf8').includes(text)) miss.push(`${c.id} / ${row}: ${w}`);
    }
    expect(miss).toEqual([]);
  });

  it('each poller group is a registered component, and the core, the receiver, the workers, the cluster agent and the store are too', () => {
    const ids = COMPONENTS.map((c) => c.id);
    for (const g of POLLER_GROUPS) expect(ids).toContain(`pollers-${g}`);
    for (const id of ['core', 'receiver', 'workers', 'remote-pool', 'cluster-agent', 'store']) expect(ids).toContain(id);
  });

  it('every route of the internal API and every token role it checks belongs to a registered component', () => {
    // the literal routes and the receiver's pattern, as api.ts has them
    const routes = new Set([...API.matchAll(/'(\/api\/internal\/[a-z/]+)'/g)].map((m) => m[1]!));
    // the routes matched by a pattern: a name part is <name>, (a|b) is each of them
    for (const m of API.matchAll(/\/\^(\\\/api\\\/internal\\\/[^$]+)\$\//g)) {
      const path = m[1]!.replace(/\\\//g, '/').replace(/\(\[a-z0-9\][^)]*\)/g, '<name>');
      const alt = /\(([a-z|]+)\)/.exec(path);
      for (const x of alt ? alt[1]!.split('|').map((a) => path.replace(alt[0], a)) : [path]) routes.add(x);
    }
    expect([...routes]).toContain('/api/internal/receiver/sources/<name>/alertmanager');
    const declared = new Set(COMPONENTS.flatMap((c) => c.internal));
    for (const r of routes) if (r !== '/api/internal/') expect(declared, `${r} is served but no component declares it`).toContain(r);
    // the roles the internal API checks (t.roles.includes('…')), and the per-group roles
    const body = API.slice(API.indexOf('private async internal('), API.indexOf('private sourceTokenList('));
    const checked = new Set([...body.matchAll(/t\.roles\.includes\('([a-z:]+)'\)/g)].map((m) => m[1]!));
    expect(checked.size).toBeGreaterThan(0);
    const roles = new Set(COMPONENTS.flatMap((c) => c.roles));
    for (const r of checked) expect(roles, `the internal API checks the role ${r}: register the component that has it`).toContain(r);
    for (const g of POLLER_GROUPS) expect(roles).toContain(`group:${g}`);
  });

  it('a token of its own for each part (DOP_POLLER_TOKENS_DIR): exactly the roles its component declares', () => {
    for (const [file, r] of Object.entries(GROUP_TOKENS)) {
      const c = COMPONENTS.find((x) => x.id === file || x.id === `pollers-${file}`);
      expect(c, `token file ${file}`).toBeDefined();
      expect([...r].sort()).toEqual([...c!.roles].sort());
    }
    for (const c of COMPONENTS.filter((x) => x.roles.length)) expect(Object.keys(GROUP_TOKENS).some((f) => c.id === f || c.id === `pollers-${f}`), c.id).toBe(true);
  });
});

/** A core in external mode with a token per part, as serve makes them from DOP_POLLER_TOKENS_DIR. */
async function core() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-contract-'));
  cpSync(join(ROOT, 'examples/agents'), dir, { recursive: true });
  const cat = loadCatalogue(dir);
  let clock = Date.now();
  const now = () => clock;
  const store = memState({ now });
  const operator = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) } as never), workspace: 'acme' });
  const hub = new PollerHub({ mode: 'external', store, workspace: 'acme', now, graceMs: 0, heartbeatMs: 1000, missed: 3 });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const person = tokens.add('anna', ['platform-lead']);
  const pollerTokens = new ApiTokens(join(dir, 'poller-tokens.json'));
  const own: Record<string, string> = {};
  for (const [file, roles] of Object.entries(GROUP_TOKENS)) own[file] = pollerTokens.forThisRun(`pollers-${file}`, roles);
  const api = new ApiServer({ store, operator, catalogue: cat, workspace: 'acme', tokens, pollerHub: hub, pollerTokens, internalApart: true, now });
  const outer = `http://127.0.0.1:${(await api.listen(0)).port}`;
  closers.push(api);
  const inner = `http://127.0.0.1:${(await api.listenInternal(0)).port}`;
  return { api, store, hub, person, own, inner, outer, later: (ms: number) => { clock += ms; } };
}

const post = async (url: string, token: string, body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
};

describe('the contract of a component: what is built', () => {
  it('identity: a person\'s token opens no internal route; each part\'s token opens only its own', async () => {
    const c = await core();
    const paths = { pollers: '/api/internal/pollers/beat', receiver: '/api/internal/receiver/beat' };
    for (const p of [...Object.values(paths), '/api/internal/pollers/push', '/api/internal/receiver/sources/pushed/alertmanager']) {
      expect((await post(`${c.inner}${p}`, c.person, { pod: 'p1', groups: ['intakes'] })).status, p).toBe(401);
    }
    // the receiver's token runs no pollers; a poller group's token cannot say it is a receiver, nor run another group
    expect((await post(`${c.inner}${paths.pollers}`, c.own.receiver!, { pod: 'p1', groups: ['intakes'] })).status).toBe(403);
    expect((await post(`${c.inner}${paths.receiver}`, c.own.intakes!, { pod: 'p1' })).status).toBe(403);
    expect((await post(`${c.inner}${paths.pollers}`, c.own.intakes!, { pod: 'p1', groups: ['sources'] })).status).toBe(403);
    expect((await post(`${c.inner}${paths.pollers}`, c.own.intakes!, { pod: 'p1', groups: ['intakes'] })).status).toBe(200);
    expect((await post(`${c.inner}${paths.receiver}`, c.own.receiver!, { pod: 'rcv-0' })).status).toBe(200);
    // the knowledge worker's token opens only its own routes, and no other part's token opens those
    expect((await post(`${c.inner}${paths.pollers}`, c.own['knowledge-worker']!, { pod: 'p1', groups: ['intakes'] })).status).toBe(403);
    expect((await post(`${c.inner}${paths.receiver}`, c.own['knowledge-worker']!, { pod: 'p1' })).status).toBe(403);
    expect((await post(`${c.inner}/api/internal/knowledge/beat`, c.own.intakes!, { pod: 'p1' })).status).toBe(403);
    expect((await post(`${c.inner}/api/internal/knowledge/beat`, c.person, { pod: 'p1' })).status).toBe(401);
    // and the dashboard's port does not serve the internal routes at all
    expect((await post(`${c.outer}${paths.receiver}`, c.own.receiver!, { pod: 'rcv-0' })).status).toBe(404);
  });

  it('health: GET /api/health shows every registered component, the heartbeats of pods and receivers, and the kill switch', async () => {
    const c = await core();
    await post(`${c.inner}/api/internal/pollers/beat`, c.own.sources!, { pod: 'sources-0', groups: ['sources'] });
    await post(`${c.inner}/api/internal/receiver/beat`, c.own.receiver!, { pod: 'rcv-0' });
    const health = async () => (await (await fetch(`${c.outer}/api/health`, { headers: { Authorization: `Bearer ${c.person}` } })).json()) as { components: { id: string; state: string; line: string; parts?: { pod: string; silent: boolean }[] }[]; killSwitch: unknown };
    const h = await health();
    expect(h.components.map((x) => x.id).sort()).toEqual(COMPONENTS.map((x) => x.id).sort());
    const by = (id: string, x = h) => x.components.find((y) => y.id === id)!;
    expect(by('pollers-sources')).toMatchObject({ state: 'live', line: expect.stringContaining('sources-0') });
    expect(by('pollers-intakes').state).not.toBe('live');
    expect(by('receiver')).toMatchObject({ state: 'live', parts: [expect.objectContaining({ pod: 'rcv-0', silent: false })] });
    expect(by('workers')).toMatchObject({ state: 'off' });
    expect(h.killSwitch).toBeNull();
    // silent for 3 heartbeats: shown silent, never dropped quietly
    c.later(60_000);
    const later = await health();
    expect(by('receiver', later)).toMatchObject({ state: 'silent', line: expect.stringContaining('silent') });
    expect(by('pollers-sources', later)).toMatchObject({ state: 'silent', line: expect.stringContaining('silent') });
  });

  it('health: the Node poller and the receiver send their version in the heartbeat (node-<version>), as the Go pollers send go-<version>', async () => {
    const c = await core();
    const tmp = mkdtempSync(join(tmpdir(), 'dop-contract-tok-'));
    writeFileSync(join(tmp, 'sources'), c.own.sources!, { mode: 0o600 });
    writeFileSync(join(tmp, 'receiver'), c.own.receiver!, { mode: 0o600 });
    const io = { out: () => {}, err: () => {} };
    const ac = new AbortController();
    const listening = new Promise<void>((ok) => { void receiver(['--core', c.inner, '--token-file', join(tmp, 'receiver'), '--listen', '127.0.0.1:0', '--pod', 'rcv-v'], io, { signal: ac.signal, onListen: () => ok() }); });
    const ran = poller(['--core', c.inner, '--token-file', join(tmp, 'sources'), '--group', 'sources', '--pod', 'sources-v'], io, { signal: ac.signal });
    try {
      await listening;
      const want = nodeVersion((await import('@devops-operator/core')).buildInfo().version);
      expect(want).toMatch(/^node-\d+\.\d+\.\d+/);
      let parts: Record<string, { pod: string; version?: string }[] | undefined> = {};
      for (let i = 0; i < 100; i++) {
        const h = (await (await fetch(`${c.outer}/api/health`, { headers: { Authorization: `Bearer ${c.person}` } })).json()) as { components: { id: string; parts?: { pod: string; version?: string }[] }[] };
        parts = Object.fromEntries(h.components.map((x) => [x.id, x.parts]));
        if (parts.receiver?.length && parts['pollers-sources']?.length) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(parts.receiver).toEqual([expect.objectContaining({ pod: 'rcv-v', version: want })]);
      expect(parts['pollers-sources']).toEqual([expect.objectContaining({ pod: 'sources-v', version: want })]);
    } finally {
      ac.abort();
      expect(await ran).toBe(0);
    }
  });

  it('fail safe: the receiver ends when core refuses its own token, and stops looking ready', async () => {
    const c = await core();
    let why: string | undefined;
    const rcv = new WebhookReceiver({ core: c.inner, token: c.own.intakes!, pod: 'rcv-1', heartbeatMs: 60_000, onRefused: (w) => { why = w; } });
    const at = await rcv.listen(0);
    closers.push(rcv);
    await rcv.beat();
    expect(why).toMatch(/refused the receiver token: HTTP 403/);
    expect((await fetch(`http://127.0.0.1:${at.port}/healthz`)).status).toBe(503);
    // the sender is told only that core is not reachable
    const r = await post(`http://127.0.0.1:${at.port}/api/sources/pushed/alertmanager`, 'dopam_x', { alerts: [] });
    expect(r).toMatchObject({ status: 502, body: { error: 'core is not reachable' } });
  });

  it('a core that knows no receiver heartbeat (an older one) is left alone: the receiver forwards as before', async () => {
    const calls: string[] = [];
    const rcv = new WebhookReceiver({ core: 'http://core:8771', token: 't'.repeat(40), pod: 'rcv-2', heartbeatMs: 60_000,
      fetch: async (url) => { calls.push(url); return url.endsWith('/beat') ? { status: 404, text: async () => '{"error":"not found"}' } : { status: 200, text: async () => '{"ok":true}' }; } });
    const at = await rcv.listen(0);
    closers.push(rcv);
    await rcv.beat();
    expect(rcv.beating).toBe(false);
    expect(rcv.refused).toBeUndefined();
    expect((await post(`http://127.0.0.1:${at.port}/api/sources/a/alertmanager`, 'dopam_x', { alerts: [] })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${at.port}/healthz`)).status).toBe(200);
  });

  it('a sender\'s bad token or signature never ends a receiver: only core\'s own words about the receiver token do', async () => {
    let answer = { status: 401, text: '{"error":"the signature does not verify"}' };
    const rcv = new WebhookReceiver({ core: 'http://core:8771', token: 't'.repeat(40), fetch: async () => ({ status: answer.status, text: async () => answer.text }) });
    const at = await rcv.listen(0);
    closers.push(rcv);
    const send = () => post(`http://127.0.0.1:${at.port}/api/sources/a/alertmanager`, 'dopam_x', { alerts: [] });
    expect((await send()).status).toBe(502);
    answer = { status: 403, text: '{"error":"source a: token refused"}' };
    expect((await send()).status).toBe(403);
    expect(rcv.refused).toBeUndefined();
    answer = { status: 401, text: '{"error":"a poller token is needed (dop admin api token add-poller <name>)"}' };
    expect((await send()).status).toBe(502);
    expect(rcv.refused).toMatch(/HTTP 401/);
  });
});
