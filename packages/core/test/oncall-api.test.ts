import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, Settings, Templates, isDutyAsk } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
// Wednesday 13 January 2027, 23:00 in Amsterdam
const NIGHT = Date.parse('2027-01-13T22:00:00Z');
const SCHEDULE = {
  timezone: 'Europe/Amsterdam',
  watch: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '19:00', to: '09:00' }, { days: ['mon'], from: '00:00', to: '09:00' }, { days: ['sat', 'sun'], from: '00:00', to: '24:00' }],
  holidays: { calendars: ['NL'], allDay: true },
  escalate: [{ person: 'anna', channels: ['bell'] }],
};

const servers: ApiServer[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function world(o: { people?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-oncall-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const t = NIGHT;
  const store = memState({ now: () => t });
  const config = memConfig();
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) } as never), workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 't.json'));
  const anna = tokens.add('anna', o.people ? ['platform-lead'] : []);
  let users: ApiUsers | undefined;
  if (o.people) { users = new ApiUsers(join(dir, 'u.json')); users.add('anna', ['platform-lead']); users.add('bob', ['dev']); }
  const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, ...(users ? { users } : {}), now: () => t });
  servers.push(api);
  const { port } = await api.listen(0, '127.0.0.1');
  // a person signed in to the dashboard (a session cookie): acknowledging and proposing are a person's
  const s = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: anna }) });
  const cookie = s.headers.get('set-cookie')!.split(';')[0]!;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { cookie, 'x-dop': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  /** Signs in with a new token of that name and roles, or calls with it as a bearer token. */
  const as = async (name: string, roles: string[], bearer = false) => {
    const tok = tokens.add(name, roles);
    let h: Record<string, string> = { authorization: `Bearer ${tok}` };
    if (!bearer) {
      const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: tok }) });
      h = { cookie: r.headers.get('set-cookie')!.split(';')[0]!, 'x-dop': '1' };
    }
    return async (path: string) => (await (await fetch(`http://127.0.0.1:${port}${path}`, { headers: h })).json()) as Record<string, any>;
  };
  return { api, store, settings, config, call, as, templates: new Templates({ settings: () => settings }) };
}

describe('on call through the API', () => {
  it('GET /api/oncall: the people the escalation editor suggests, names only, as the People page shows them', async () => {
    const { call, as } = await world({ people: true });
    // anna approves W1 (platform-lead): she sees everyone, and only their names
    expect((await call('GET', '/api/oncall')).body.people).toEqual([{ name: 'anna' }, { name: 'bob' }]);
    // bob does not approve: himself only, like GET /api/people
    expect((await (await as('bob', ['dev']))('/api/oncall')).people).toEqual([{ name: 'bob' }]);
    // an API token of someone who is not a person of the profile: nobody
    expect((await (await as('ci', ['platform-lead'], true))('/api/oncall')).people).toEqual([]);
    // without People (sign-in by token only): an empty list, never undefined
    expect((await (await world()).call('GET', '/api/oncall')).body.people).toEqual([]);
  });
  it('the SRE on call template: in the gallery, found by its words, installs as a proposal with its schedule', async () => {
    const { call, config } = await world();
    const list = (await call('GET', '/api/templates')).body as { templates: { id: string; title: string; tags: string[]; keywords: string[]; kind: string; exists: boolean }[] };
    const t = list.templates.find((x) => x.id === 'agent-sre-oncall')!;
    expect(t).toMatchObject({ title: 'SRE on call', kind: 'Agent', tags: ['incident', 'kubernetes', 'read-only', 'on-call'] });
    // the gallery's search: every word in the title, description, kind, tags or keywords
    const hits = (q: string) => list.templates.filter((x) => q.toLowerCase().split(/\s+/).every((w) => `${x.title} ${(x as { description?: string }).description} ${x.kind} ${x.tags.join(' ')} ${x.keywords.join(' ')}`.toLowerCase().includes(w))).map((x) => x.id);
    for (const q of ['sre', 'on call', 'дежурный', 'oncall']) expect(hits(q), q).toContain('agent-sre-oncall');
    // the form gets the schedule as an object, with the night-and-weekend default
    const one = (await call('GET', '/api/templates/agent-sre-oncall')).body;
    expect(one).toMatchObject({ kind: 'Agent', name: 'sre-oncall', problems: {} });
    expect(String(one.yaml)).toContain('schedule:');
    expect(String(one.yaml)).toContain('timezone: UTC');
    // given a schedule of your own (the form sends it as JSON in the query)
    const own = (await call('GET', `/api/templates/agent-sre-oncall?schedule=${encodeURIComponent(JSON.stringify(SCHEDULE))}`)).body;
    expect(own.problems).toEqual({});
    expect(String(own.yaml)).toContain('timezone: Europe/Amsterdam');
    expect(String(own.yaml)).toContain('- NL');
    const bad = (await call('GET', `/api/templates/agent-sre-oncall?schedule=${encodeURIComponent(JSON.stringify({ ...SCHEDULE, timezone: 'Mars/Olympus' }))}`)).body;
    expect(JSON.stringify(bad.problems)).toContain('Mars/Olympus');
    // an agent with tools is W1: a proposal, never in force by itself; read-only cluster tools, no write
    const done = await call('POST', '/api/templates/apply', { template: 'agent-sre-oncall', inputs: { schedule: SCHEDULE } });
    expect(done.status).toBe(202);
    const p = config.pending().find((x) => x.name === 'sre-oncall')!;
    expect(p.kind).toBe('Agent');
    const doc = p.doc as { spec: { schedule: unknown; tools: { server: string; allow: string[] }[] } };
    expect(doc.spec.schedule).toEqual(SCHEDULE);
    expect(doc.spec.tools[0]).toEqual({ server: 'cluster', allow: ['list', 'get', 'logs', 'events'] });
  });

  it('an agent schedule: save at once, status, Health line, test page, acknowledge, the waiting list, who is on duty', async () => {
    const { call, api, store } = await world();
    // nothing scheduled yet
    expect((await call('GET', '/api/oncall')).body.agents).toEqual([]);
    expect(api.oncall.whoWords()).toContain('No agent has a schedule');
    // a schedule changes when the agent works, not what it may do: saved at once
    const saved = await call('POST', '/api/agents/ci-fixer/schedule', { schedule: SCHEDULE });
    expect(saved.status).toBe(200);
    expect(saved.body.status).toBe('running');
    const v = (await call('GET', '/api/agents/ci-fixer/schedule')).body;
    expect(v.schedule).toEqual(SCHEDULE);
    expect(v.status).toMatchObject({ agent: 'ci-fixer', line: 'on duty until Thu 09:00', timezone: 'Europe/Amsterdam' });
    expect(v.problems).toEqual([]);
    expect(v.calendars.map((c: { code: string }) => c.code)).toEqual(expect.arrayContaining(['NL', 'RU']));
    expect(v.nightActions).toEqual([]);
    const health = (await call('GET', '/api/health')).body;
    expect(health.oncall).toEqual([{ agent: 'ci-fixer', title: expect.any(String), on: true, line: 'on duty until Thu 09:00' }]);
    // a bad schedule is refused
    expect((await call('POST', '/api/agents/ci-fixer/schedule', { schedule: { ...SCHEDULE, timezone: 'Mars/Olympus' } })).status).toBe(422);
    expect((await call('POST', '/api/agents/nobody/schedule', { schedule: SCHEDULE })).status).toBe(404);
    // test page now, then acknowledge it
    const test = await call('POST', '/api/agents/ci-fixer/schedule/test', {});
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({ severity: 'test', status: 'open', sent: [expect.objectContaining({ people: ['anna'], channels: { bell: 'ok' } })] });
    const prod = (await call('GET', '/api/prod')).body;
    expect(prod.pages.map((p: { id: string }) => p.id)).toEqual([test.body.id]);
    const ack = await call('POST', `/api/oncall/pages/${test.body.id}/ack`, {});
    expect(ack.body).toMatchObject({ status: 'acked', ackedBy: 'anna' });
    expect((await call('POST', `/api/oncall/pages/${test.body.id}/ack`, {})).status).toBe(409);
    expect(store.auditOf(['oncall.page.ack'])).toHaveLength(1);
    // a real page waits in whats_waiting until acknowledged; the night report is in the brief
    const a = api.oncall.status()[0]!;
    expect(a.duty.on).toBe(true);
    await api.oncall.page({ name: 'ci-fixer', title: 'k8s', schedule: SCHEDULE as never }, { severity: 'critical', title: 'api is down' });
    const voice = (api as unknown as { mcpVoice(): { waiting(a: unknown): Promise<unknown> | unknown; brief(): Promise<unknown> | unknown } }).mcpVoice();
    const waiting = await voice.waiting({ name: 'anna', scopes: [] }) as { items: { kind: string; say: string }[] };
    expect(waiting.items.find((i) => i.kind === 'page')!.say).toContain('critical page from ci-fixer, not acknowledged: api is down');
    const brief = await voice.brief() as { say: string; nightReport: { agent: string; running: boolean }[] };
    expect(brief.nightReport).toEqual([expect.objectContaining({ agent: 'ci-fixer', running: true })]);
    expect(brief.say).toContain('Night report:');
    // the chat's answer
    expect(api.oncall.whoWords(true)).toContain('дежурит сейчас до Thu 09:00; будит: anna.');
    expect(isDutyAsk('кто сегодня дежурит?')).toBe(true);
    expect(isDutyAsk("Who's on call tonight?")).toBe(true);
    expect(isDutyAsk('restart the api pod')).toBe(false);
    // taking it away
    expect((await call('POST', '/api/agents/ci-fixer/schedule', { schedule: null })).body.status).toBe('running');
    expect((await call('GET', '/api/oncall')).body.agents).toEqual([]);
  });

  it('pre-approved night actions are a Policy change: always a proposal, audited', async () => {
    const { call, config, store } = await world();
    const add = { id: 'restart-web', agent: 'ci-fixer', playbook: 'ops-pod-crashloop', step: 'restart', change: { action: 'rollout-restart', kind: 'deployment', namespace: 'shop', name: 'web' }, why: 'web crash-loops after a node drain' };
    const r = await call('POST', '/api/policy/night-actions', { add });
    expect(r.status).toBe(202);
    expect(r.body.status).toBe('proposed');
    const p = config.pending().find((x) => x.kind === 'Policy')!;
    expect((p.doc as { spec: { nightActions: unknown[] } }).spec.nightActions).toEqual([add]);
    // not in force until approved
    expect((await call('GET', '/api/agents/ci-fixer/schedule')).body.nightActions).toEqual([]);
    expect(store.auditOf(['oncall.night-actions.changed'])[0]!.data).toMatchObject({ policy: 'default', status: 'proposed' });
    // a night action with both a change and commands is refused by the Policy's check
    expect((await call('POST', '/api/policy/night-actions', { add: { ...add, id: 'both', commands: ['true'] } })).status).toBeGreaterThanOrEqual(400);
    expect((await call('POST', '/api/policy/night-actions', { remove: 'nope' })).status).toBe(404);
  });
});
