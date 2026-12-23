/**
 * Recurring work (SPEC §5.11): theme tags at triage, the daily flow scan as a watch, and "Create ticket" for a
 * proposal in Jira, Linear or Gitea (W0, audited, dry-run shows what it would file).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Daemon, DEFAULT_THEMES, GiteaIssues, JiraClient, LinearClient, Operator, ScriptedModel,
  flowScan, giteaTracker, jiraTracker, jqlProject, linearTracker, sortTags, themesOf, ticketTracker, triageSchema,
  type FetchLike, type Runner, type Script, type Tracker,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 1, 8, 0);

const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });

/** The example catalogue, with the acme Workspace's own theme vocabulary when given. */
function catalogue(themes?: string[]): Catalogue {
  if (!themes) return loadCatalogue(EXAMPLES);
  const ws = loadCatalogue(EXAMPLES).find('Workspace', 'acme')!.resource! as unknown as { spec: Record<string, unknown> };
  return loadCatalogue(EXAMPLES, { overrides: [{ kind: 'Workspace', name: 'acme', doc: { ...ws, spec: { ...ws.spec, themes } }, label: 'test' }] });
}

const res = (body: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

describe('theme tags at triage', () => {
  it('the vocabulary: the workspace list, else the default; tags outside it are proposed, not stored', async () => {
    expect(themesOf(catalogue(), 'acme')).toEqual([...DEFAULT_THEMES]);
    expect(themesOf(catalogue(['vpn issues', 'red ci', 'other']), 'acme')).toEqual(['vpn issues', 'red ci', 'other']);
    expect(sortTags(['VPN Issue', 'kubernetes weirdness', 'vpn issues', 'Red  CI', 'dns', 'other'], ['vpn issues', 'red ci', 'dns', 'other']))
      .toEqual({ tags: ['vpn issues', 'red ci', 'dns'], proposed: ['kubernetes weirdness'] });
    const schema = triageSchema(['p1'], ['dev'], ['vpn issues', 'other']) as { properties: { tags: { items: { enum: string[] }; maxItems: number } } };
    expect(schema.properties.tags).toMatchObject({ items: { enum: ['vpn issues', 'other'] }, maxItems: 3 });

    const store = new SqliteStateStore(':memory:');
    let seen: { enum?: string[]; prompt?: string } = {};
    const script: Script = {
      structured: {
        triage: (req) => {
          seen = { enum: (req.schema as typeof schema).properties.tags.items.enum, prompt: req.prompt };
          return { summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: ['VPN issue', 'printer jam'] };
        },
        plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: () => ({ calls: [], text: 'ok' }),
    };
    const op = new Operator({ store, catalogue: catalogue(['vpn issues', 'red ci', 'other']), model: new ScriptedModel(script), workspace: 'acme', runner, owner: 't' });
    op.intake({ key: 'PLAT-1', title: 'VPN drops every hour' });
    await op.triage('PLAT-1');
    expect(seen.enum).toEqual(['vpn issues', 'red ci', 'other']);
    expect(seen.prompt).toContain('Themes (tag the ticket with 1 to 3 of these): vpn issues; red ci; other');
    expect(store.taskTags().map((x) => [x.task, x.tag, x.source])).toEqual([['PLAT-1', 'vpn issues', 'triage']]);
    expect(store.auditOf(['theme.proposed'])[0]).toMatchObject({ task: 'PLAT-1', actor: 'coordinator', data: { tags: ['printer jam'] } });
  });
});

describe('flow scan as a daily watch', () => {
  /** n tickets tagged `tag`, one a day from `from`, each run by `playbook`. */
  function tickets(store: SqliteStateStore, at: (t: number) => void, from: number, n: number, tag: string, prefix: string, playbook?: string) {
    for (let i = 0; i < n; i++) {
      at(from + i * DAY);
      store.upsertTask({ key: `${prefix}-${i + 1}`, workspace: 'acme', title: `${tag} ${i}`, state: 'Done', ...(playbook ? { playbook } : {}) });
      store.tagTask(`${prefix}-${i + 1}`, tag, 'triage');
    }
  }

  it('recurring themes with a fixed clock: N tickets in 30 days, hours from manualMinutes, closed when gone', () => {
    let now = T0;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const at = (t: number) => { now = t; };
    // before the window: 5 "access request" tickets, so it is not rising; in the window 6 again: recurring
    tickets(store, at, T0, 5, 'access request', 'OLD', 'p1-access');
    tickets(store, at, T0 + 31 * DAY, 6, 'access request', 'ACC', 'p1-access');
    // 2 "dns" tickets: below every threshold; "other" never makes a finding
    tickets(store, at, T0 + 31 * DAY, 2, 'dns', 'DNS');
    tickets(store, at, T0 + 31 * DAY, 7, 'other', 'OTH');
    // a ticket of another workspace with the same tag does not count
    store.upsertTask({ key: 'GLX-1', workspace: 'globex', title: 'x', state: 'Done' });
    store.tagTask('GLX-1', 'access request', 'triage');
    at(T0 + 40 * DAY);

    const r = flowScan(store, { workspace: 'acme', now, manualMinutes: (pb) => (pb === 'p1-access' ? 20 : undefined) });
    const themes = r.findings.filter((x) => x.finding.kind === 'theme').map((x) => x.finding);
    expect(themes.map((f) => f.key)).toEqual(['theme:access request']);
    const f = themes[0]!;
    expect(f).toMatchObject({ figure: 6, hours: 2, title: 'Theme "access request" came back 6× in 30 days', data: { tag: 'access request', count: 6, previous: 5, playbook: 'p1-access' } });
    expect(f.data.tasks).toEqual(['ACC-1', 'ACC-2', 'ACC-3', 'ACC-4', 'ACC-5', 'ACC-6']);
    expect(f.proposal).toMatch(/^Automate "access request": 6 tickets ran playbook p1-access/);

    // the same day again: updated, not a second row (idempotent)
    flowScan(store, { workspace: 'acme', now });
    expect(store.listFindings({ workspace: 'acme' }).filter((x) => x.key === 'theme:access request')).toMatchObject([{ seen: 2 }]);

    // 40 days later the tickets left the window: the open finding is closed, a ticketed one stays
    const ticketed = store.upsertFinding({ workspace: 'acme', kind: 'bottleneck', key: 'rework', title: 'x', figure: 3, data: {}, proposal: 'p', hours: null }).finding;
    store.ticketFinding(ticketed.id, 'PLAT-9');
    at(now + 40 * DAY);
    expect(flowScan(store, { workspace: 'acme', now }).findings).toEqual([]);
    expect(store.listFindings({ workspace: 'acme' }).map((x) => [x.key, x.status])).toEqual([['rework', 'ticketed']]);
  });

  it('the daemon scans once a day, also across a restart, with no model', async () => {
    let now = T0;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const model = new ScriptedModel({ structured: {}, agent: () => { throw new Error('no model in a scan'); } });
    const op = new Operator({ store, catalogue: catalogue(), model, workspace: 'acme', runner, owner: 't' });
    const daemon = () => new Daemon({ operator: op, store, flowScan: { workspace: 'acme' }, now: () => now, log: () => undefined });
    const scans = () => store.auditOf(['flow.scan']).length;
    let d = daemon();
    await d.tick();
    expect(scans()).toBe(1);
    expect(store.auditOf(['flow.scan'])[0]).toMatchObject({ actor: 'core', data: { workspace: 'acme' } });
    now += 6 * H;
    await d.tick();
    expect(scans()).toBe(1);
    // a restart 12 h after the scan: the audit says when the last one was
    now += 6 * H;
    d = daemon();
    await d.tick();
    expect(scans()).toBe(1);
    now += 12 * H;
    await d.tick();
    expect(scans()).toBe(2);
    expect(model.log).toEqual([]);
  });
});

describe('trackers file a proposal', () => {
  it('Jira: the project of the JQL, the issue type, ADF; Linear: the team; Gitea: no labels', async () => {
    expect(jqlProject('project = PLAT AND assignee = "x"')).toBe('PLAT');
    expect(jqlProject('project in ("OPS") AND labels = devops')).toBe('OPS');
    expect(jqlProject('project = A OR project = B')).toBeUndefined();
    expect(jqlProject('labels = devops')).toBeUndefined();

    const sent: { url: string; method: string; body?: unknown }[] = [];
    const jf: FetchLike = async (url, init) => { sent.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined }); return res({ id: '10', key: 'PLAT-12' }, 201); };
    const once = { markPosted: () => true };
    const jira = jiraTracker(new JiraClient({ site: 'https://acme.atlassian.example', auth: async () => 'a@b:t', fetch: jf }), { source: 'jira:platform-jira', jql: 'project = PLAT AND statusCategory != Done', once });
    expect(jira.fileIn).toBe('Jira project PLAT');
    expect(await jira.create!({ summary: 'S', description: 'line 1\n\nline 2' })).toEqual({ key: 'PLAT-12', url: 'https://acme.atlassian.example/browse/PLAT-12' });
    expect(sent[0]).toMatchObject({ url: 'https://acme.atlassian.example/rest/api/3/issue', method: 'POST', body: { fields: { project: { key: 'PLAT' }, issuetype: { name: 'Task' }, summary: 'S', description: { type: 'doc' } } } });
    const other = jiraTracker(new JiraClient({ site: 'https://acme.atlassian.example', auth: async () => 'a@b:t', fetch: jf }), { source: 'jira:x', jql: 'labels = devops', once, project: 'OPS', issueType: 'Improvement' });
    await other.create!({ summary: 'S', description: 'd' });
    expect(sent[1]!.body).toMatchObject({ fields: { project: { key: 'OPS' }, issuetype: { name: 'Improvement' } } });
    expect(jiraTracker(new JiraClient({ site: 'https://acme.atlassian.example', auth: async () => 'a@b:t', fetch: jf }), { source: 'jira:y', jql: 'labels = devops', once }).create).toBeUndefined();

    const lq: { query: string; variables: Record<string, unknown> }[] = [];
    const lf: FetchLike = async (_u, init) => {
      const b = JSON.parse(init.body!) as { query: string; variables: Record<string, unknown> };
      lq.push(b);
      if (b.query.startsWith('query Team')) return res({ data: { teams: { nodes: [{ id: 'team-uuid' }] } } });
      return res({ data: { issueCreate: { success: true, issue: { identifier: 'OPS-4', url: 'https://linear.example/acme/issue/OPS-4' } } } });
    };
    const lin = linearTracker(new LinearClient({ auth: async () => 'lin_api_x', fetch: lf }), { source: 'linear:ops', select: { teams: ['OPS'] }, once });
    expect(lin.fileIn).toBe('Linear team OPS');
    expect(await lin.create!({ summary: 'S', description: 'D' })).toEqual({ key: 'OPS-4', url: 'https://linear.example/acme/issue/OPS-4' });
    expect(lq[0]!.variables).toEqual({ key: 'OPS' });
    expect(lq[1]!.variables).toEqual({ input: { teamId: 'team-uuid', title: 'S', description: 'D' } });

    const gs: { url: string; method: string; body?: Record<string, unknown> }[] = [];
    const gf = async (url: string, init: { method: string; body?: string }) => { gs.push({ url, method: init.method, ...(init.body ? { body: JSON.parse(init.body) } : {}) }); return res({ number: 31, html_url: 'https://git.example.com/acme/infra/issues/31' }, 201); };
    const gt = giteaTracker(new GiteaIssues({ repository: 'acme/infra', auth: async () => JSON.stringify({ url: 'https://git.example.com', token: 't'.repeat(40) }), fetch: gf }), { source: 'gitea:infra', labels: ['devops'], once });
    expect(gt.fileIn).toBe('Gitea acme/infra');
    expect(await gt.create!({ summary: 'S', description: 'D' })).toEqual({ key: 'acme/infra#31', url: 'https://git.example.com/acme/infra/issues/31' });
    expect(gs[0]).toEqual({ url: 'https://git.example.com/api/v1/repos/acme/infra/issues', method: 'POST', body: { title: 'S', body: 'D' } });

    // Jira first, then Linear, then Gitea; one that is off is skipped
    expect(ticketTracker([gt, lin, jira])!.name).toBe('Jira');
    expect(ticketTracker([gt, lin, { ...jira, enabled: () => false }])!.name).toBe('Linear');
    expect(ticketTracker([gt])!.name).toBe('Gitea');
    expect(ticketTracker([])).toBeUndefined();
  });
});

describe('Create ticket through the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  /** A fake tracker of one kind that records what it filed. */
  function fake(name: 'Jira' | 'Linear' | 'Gitea', fileIn: string, key: string): Tracker & { filed: { summary: string; description: string }[] } {
    const filed: { summary: string; description: string }[] = [];
    return {
      filed, name, source: `${name.toLowerCase()}:t`, fileIn,
      poll: async () => [], comment: async () => 'posted', transition: async () => 'moved',
      create: async (d) => { filed.push(d); return { key, url: `https://tracker.example/${encodeURIComponent(key)}` }; },
    };
  }

  async function world(o: { trackers: Tracker[]; writes: boolean; w0?: string[] }) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rec-'));
    const store = new SqliteStateStore(':memory:');
    let cat = catalogue();
    if (o.w0) {
      const pol = cat.find('Policy', 'default', 'acme')!.resource! as unknown as { spec: { approvers: Record<string, string[]> } };
      cat = loadCatalogue(EXAMPLES, { overrides: [{ kind: 'Policy', name: 'default', doc: { ...pol, spec: { ...pol.spec, approvers: { ...pol.spec.approvers, W0: o.w0 } } }, label: 'test' }] });
    }
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) }), workspace: 'acme', runner, owner: 't' });
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const lead = tokens.add('platform-lead');
    const dana = tokens.add('dana', ['sre']);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => o.trackers, trackersWrite: () => o.writes });
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    const f = store.upsertFinding({ workspace: 'acme', kind: 'theme', key: 'theme:access request', title: 'Theme "access request" came back 6× in 30 days', figure: 6, data: { tag: 'access request', tasks: ['ACC-1', 'ACC-2'] }, proposal: 'Automate it.', hours: 2 }).finding;
    const s = store.upsertFinding({ workspace: 'acme', kind: 'source', key: 'alert:noisy:HighCPU', title: 'Alert HighCPU is noisy', figure: 40, data: { source: 'alert-prom-prod', activations: 40 }, proposal: 'Add for: 10m.', hours: null }).finding;
    return { store, lead, dana, call, f, s };
  }

  it('files in Jira first, records the key and link, audits it, and the intake never takes it as work', async () => {
    const jira = fake('Jira', 'Jira project PLAT', 'PLAT-12');
    const gitea = fake('Gitea', 'Gitea acme/infra', 'acme/infra#3');
    const w = await world({ trackers: [gitea, jira], writes: true });
    const list = await w.call('GET', '/api/findings', w.lead);
    expect(list.json).toMatchObject({ tracker: { name: 'Jira', fileIn: 'Jira project PLAT' }, dryRun: false, mayFile: true });
    expect(list.json.findings.map((x: { key: string }) => x.key)).toEqual(expect.arrayContaining(['theme:access request', 'alert:noisy:HighCPU']));
    const d = await w.call('GET', `/api/findings/${w.f.id}/draft`, w.lead);
    expect(d.json).toMatchObject({ tracker: { fileIn: 'Jira project PLAT' }, dryRun: false });
    expect(d.json.description).toContain('Tickets: ACC-1, ACC-2');

    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, {})).status).toBe(400);   // confirm first
    const r = await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'ticketed', ticket: 'PLAT-12', ticketUrl: 'https://tracker.example/PLAT-12' });
    expect(jira.filed).toHaveLength(1);
    expect(jira.filed[0]!.summary).toBe('[devops-operator] Theme "access request" came back 6× in 30 days');
    expect(gitea.filed).toHaveLength(0);
    expect(w.store.auditOf(['finding.ticket'])[0]).toMatchObject({ actor: 'platform-lead', data: { id: w.f.id, key: 'theme:access request', ticket: 'PLAT-12', tracker: 'jira:t', url: 'https://tracker.example/PLAT-12' } });
    expect(w.store.markSeen('jira:t', 'PLAT-12')).toBe(false);   // already seen: not taken as a ticket
    // filed once: a second click is refused
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true })).status).toBe(409);
    expect(jira.filed).toHaveLength(1);
    const filed = await w.call('GET', '/api/findings?status=ticketed', w.lead);
    expect(filed.json.findings).toMatchObject([{ key: 'theme:access request', ticket: 'PLAT-12' }]);

    // a Source finding (Alert Operator) the same way
    const s = await w.call('POST', `/api/findings/${w.s.id}/ticket`, w.lead, { confirm: true });
    expect(s.json).toMatchObject({ ticket: 'PLAT-12', status: 'ticketed' });
    expect(jira.filed[1]!.description).toContain('Reported by the operator connected as alert-prom-prod');
  });

  it('Linear or Gitea when there is no Jira; a key filed by hand when no tracker can', async () => {
    const lin = fake('Linear', 'Linear team OPS', 'OPS-4');
    let w = await world({ trackers: [fake('Gitea', 'Gitea acme/infra', 'acme/infra#3'), lin], writes: true });
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true })).json).toMatchObject({ ticket: 'OPS-4' });
    expect(lin.filed).toHaveLength(1);
    await api!.close();

    const gitea = fake('Gitea', 'Gitea acme/infra', 'acme/infra#3');
    w = await world({ trackers: [gitea], writes: true });
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true })).json).toMatchObject({ ticket: 'acme/infra#3' });
    await api!.close();

    w = await world({ trackers: [], writes: true });
    expect((await w.call('GET', '/api/findings', w.lead)).json.tracker).toBeNull();
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true })).status).toBe(409);
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { ticket: 'not a key' })).status).toBe(400);
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { ticket: 'acme/infra#7' })).json).toMatchObject({ status: 'ticketed', ticket: 'acme/infra#7' });
    expect(w.store.auditOf(['finding.ticket'])[0]).toMatchObject({ actor: 'platform-lead', data: { ticket: 'acme/infra#7', by: 'hand' } });
  });

  it('dry-run shows what would be filed and files nothing', async () => {
    const jira = fake('Jira', 'Jira project PLAT', 'PLAT-12');
    const w = await world({ trackers: [jira], writes: false });
    expect((await w.call('GET', '/api/findings', w.lead)).json).toMatchObject({ dryRun: true, tracker: { fileIn: 'Jira project PLAT' } });
    const r = await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true });
    expect(r.json).toMatchObject({ dryRun: true, tracker: { fileIn: 'Jira project PLAT' }, draft: { summary: '[devops-operator] Theme "access request" came back 6× in 30 days' } });
    expect(r.json.text).toMatch(/^dry-run: nothing was filed\. It would be filed in Jira project PLAT/);
    expect(jira.filed).toHaveLength(0);
    expect(w.store.getFinding(w.f.id)!.status).toBe('open');
    expect(w.store.auditOf(['finding.ticket.dry-run'])[0]).toMatchObject({ actor: 'platform-lead', data: { id: w.f.id, fileIn: 'Jira project PLAT' } });
    expect(w.store.auditOf(['finding.ticket'])).toEqual([]);
  });

  it('W0: only the Policy approvers may file; a refused tracker is audited', async () => {
    const jira = fake('Jira', 'Jira project PLAT', 'PLAT-12');
    jira.create = async () => { throw new Error('Jira POST /rest/api/3/issue: 400 issuetype is required'); };
    const w = await world({ trackers: [jira], writes: true, w0: ['sre'] });
    expect((await w.call('GET', '/api/findings', w.lead)).json.mayFile).toBe(false);
    const no = await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { confirm: true });
    expect(no.status).toBe(403);
    expect(no.json.error).toContain('may not file tickets for findings (sre may)');
    expect((await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.lead, { ticket: 'PLAT-1' })).status).toBe(403);
    // dana has the role sre
    const bad = await w.call('POST', `/api/findings/${w.f.id}/ticket`, w.dana, { confirm: true });
    expect(bad.status).toBe(502);
    expect(w.store.auditOf(['finding.ticket.failed'])[0]).toMatchObject({ actor: 'dana', data: { id: w.f.id, error: expect.stringContaining('issuetype is required') } });
    expect(w.store.getFinding(w.f.id)!.status).toBe('open');
  });
});
