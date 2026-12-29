/**
 * Finding actions (SPEC §5.11.5): Mute (reason, how long, until it changes, in the cluster too), Ticket (an issue in the
 * repository of the finding's service, with its intake's label, once), Fix (a dop task now), one finding or several, and
 * only for a person. Also FinOps' recommendations and the cheapest place for new work. Sample data only.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore, type Finding } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, FindingMutes, KnowledgeTree, Operator, ScriptedModel, costsOf, findingFingerprint, findingService, finopsPlacement, isOpsPlaybook, offerFor, repoOptions,
  type Runner, type Tracker,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const YAML = [
  `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
  `${H('Service', 'billing')}spec: { title: Billing API, repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing }] }`,
  `${H('Service', 'ledger')}spec: { title: Ledger, repos: [{ host: gitea, credential: gitea-docs, repo: acme/ledger }] }`,
  `${H('Source', 'sec')}spec: { type: ward, inCluster: true }`,
].join('\n---\n');

function catalogue(extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fa-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'fa.yaml'), [YAML, ...extra].join('\n---\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return cat;
}

const wardFinding = (store: SqliteStateStore, name: string, o: { sig?: string; level?: string; ns?: string } = {}) => store.upsertFinding({
  workspace: 'acme', kind: 'source', key: `source:sec:sec:${name}`, title: `High: Privileged container · Deployment ${o.ns ?? 'billing'}/api`, figure: 70, hours: null,
  data: { source: 'sec', ward: name, sig: o.sig ?? 'WL-001|high|node|runs privileged', level: o.level ?? 'high', severity: 'high', checkID: 'WL-001', subject: `Deployment ${o.ns ?? 'billing'}/api`,
    message: 'container api runs privileged', evidence: [{ path: 'spec.template.spec.containers[0].securityContext.privileged', value: 'true' }], changedAt: Date.now() },
  proposal: 'Drop privileged.',
}).finding;
const diskAlert = (store: SqliteStateStore, fp = '0d9e01f7') => store.upsertFinding({
  workspace: 'acme', kind: 'alert', key: `alert:infra-alerts:${fp}`, title: 'DiskSpaceHigh on web-1: web-1: disk 91% full', figure: 5, hours: null,
  data: { source: 'infra-alerts', alert: 'DiskSpaceHigh', severity: 'warning', host: 'web-1', state: 'firing', fingerprint: fp,
    labels: { alertgroup: 'nodes', device: '/dev/vda2', host: 'web-1', instance: 'web-1', mountpoint: '/' }, annotations: { summary: 'web-1: disk 91% full' } },
  proposal: 'web-1: disk 91% full.',
}).finding;
const theme = (store: SqliteStateStore, key = 'theme:certs') => store.upsertFinding({ workspace: 'acme', kind: 'theme', key, title: 'Certificates keep expiring', figure: 6, hours: 4, data: { tag: 'certs' }, proposal: 'Automate the renewal.' }).finding;

describe('mutes', () => {
  it('end when their time is up, or when the finding changes (until it changes); each end is audited', () => {
    let now = 1_000_000;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const m = new FindingMutes({ store, workspace: 'acme', now: () => now });
    const f = wardFinding(store, 'a');
    m.mute(f, 'accepted for the agent', '1d', 'ann');
    expect(m.active(f)).toMatchObject({ reason: 'accepted for the agent', by: 'ann', mode: '1d', until: now + 86_400_000 });
    now += 86_400_000;
    expect(m.active(f)).toBeUndefined();
    expect(store.getMute('acme', f.key)).toBeUndefined();
    m.mute(f, 'known', 'changed', 'ann');
    expect(store.getMute('acme', f.key)!.fp).toBe(findingFingerprint(f));
    expect(m.active(f)).toBeDefined();
    const changed = wardFinding(store, 'a', { sig: 'WL-001|critical|internet|runs privileged', level: 'critical' });
    expect(m.active(changed)).toBeUndefined();
    m.mute(f, 'forever', 'forever', 'bob');
    now += 400 * 86_400_000;
    expect(m.active(f)).toMatchObject({ until: null, mode: 'forever' });
    expect(store.auditOf(['finding.unmuted']).map((r) => (r.data as { why: string }).why)).toEqual(['its time is up', 'the finding changed']);
    // a severity without Ward's signature: the flow scan's and FinOps' findings
    expect(findingFingerprint({ kind: 'source', key: 'source:c:monthly:idle', figure: 60, hours: null, data: { severity: 'high' } })).toBe('high');
  });

  it('survive their finding closing and coming back (kept by key)', () => {
    const store = new SqliteStateStore(':memory:');
    const m = new FindingMutes({ store, workspace: 'acme', now: Date.now });
    const f = wardFinding(store, 'b');
    m.mute(f, 'fine here', '30d', 'ann');
    store.closeFinding(f.id);
    expect(store.getFinding(f.id)).toBeUndefined();
    const again = wardFinding(store, 'b');
    expect(m.active(again)?.reason).toBe('fine here');
  });

  it('a view over many findings reads the mutes once, and sees the same as one by one (ends included)', () => {
    let now = 1_000_000;
    const store = new SqliteStateStore(':memory:');
    const m = new FindingMutes({ store, workspace: 'acme', now: () => now });
    const fs = ['a', 'b', 'c', 'd'].map((n) => wardFinding(store, n));
    m.mute(fs[0]!, 'one day', '1d', 'ann');
    m.mute(fs[1]!, 'for good', 'forever', 'ann');
    const one = fs.map((f) => m.active(f)?.reason ?? null);
    let gets = 0;
    const get = store.getMute.bind(store);
    store.getMute = (ws, key) => { gets++; return get(ws, key); };
    expect(m.within(() => fs.map((f) => m.active(f)?.reason ?? null))).toEqual(one);
    expect(gets).toBe(0);
    now += 2 * 86_400_000; // the 1-day mute ends inside the view: it is gone there and in the store
    expect(m.within(() => [m.active(fs[0]!)?.reason ?? null, m.active(fs[0]!)?.reason ?? null, m.list().length])).toEqual([null, null, 1]);
    expect(store.listMutes('acme').map((x) => x.reason)).toEqual(['for good']);
    expect(store.auditOf(['finding.unmuted']).length).toBe(1);
  });
});

describe('findingService, made once per tree', () => {
  it('the same answer on a second call with the same tree', () => {
    const tree = new KnowledgeTree(catalogue(), 'acme');
    const f = { title: 'disk full on billing', proposal: '', data: {} };
    const a = findingService(tree, f);
    expect(a.service).toBe('billing');
    expect(findingService(tree, f)).toEqual(a);
    expect(findingService(tree, { title: 'billing and ledger both slow', proposal: '', data: {} }).service).toBeUndefined();
  });
});

describe('where a ticket goes', () => {
  it('the service the finding names, its repositories first among the Gitea intakes', () => {
    const tree = new KnowledgeTree(catalogue(), 'acme');
    const store = new SqliteStateStore(':memory:');
    const s = findingService(tree, wardFinding(store, 'c'));
    expect(s).toMatchObject({ service: 'billing', repos: ['acme/billing'] });
    expect(findingService(tree, wardFinding(store, 'd', { ns: 'tuning' }))).toMatchObject({ repos: [] });
    const t = (repo: string, on = true): Tracker => ({ source: `gitea:${repo}`, name: 'Gitea', repository: repo, labels: ['dop'], poll: async () => [], comment: async () => 'posted', transition: async () => 'moved', filer: () => ({ fileIn: repo, create: async () => ({ key: `${repo}#1` }) }), enabled: () => on });
    expect(repoOptions([t('acme/infra'), t('acme/billing'), t('acme/off', false)], s.repos).map((o) => [o.repo, o.suggested, o.labels])).toEqual([['acme/billing', true, ['dop']], ['acme/infra', false, ['dop']]]);
  });
});

describe('FinOps: the cheapest place for new work', () => {
  const cost = (total: string, idle: string, nodes: number) => costsOf({ costreports: [{ metadata: { name: 'monthly' }, status: {
    currency: 'EUR', lastSample: '2026-12-20T14:38:30Z', samples: 3, rate: { compute: total, storage: '0', loadBalancer: '0', idle, total },
    coverage: { nodes, pricedBundled: 0, pricedPriceBook: nodes, unpriced: 0 }, namespaces: [], nodes: [], savings: [] } }] as never })[0]!;
  it('the priced cluster with the lowest cost a node; none with fewer than two', () => {
    const f = finopsPlacement([{ cluster: 'dop', cost: cost('9.64', '8.55', 1) }, { cluster: 'pool', cost: cost('20.14', '6.00', 2) }])!;
    expect(f.title).toBe('Cheapest place for new work: cluster dop (9.64 EUR a node a month, 8.55 EUR idle)');
    expect(f.data).toMatchObject({ derived: 'dop', cluster: '(all)', severity: 'low' });
    expect(finopsPlacement([{ cluster: 'dop', cost: cost('9.64', '8.55', 1) }])).toBeUndefined();
  });
});

// ------------------------------------------------------------------ the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world(o: { trackers?: boolean; writes?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fa-api-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const cat = catalogue();
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'fa-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const ann = tokens.add('ann', ['platform-lead']);
  const filed: { repo: string; labels?: string[]; summary: string; description: string }[] = [];
  let n = 40;
  let state: 'open' | 'pr' | 'merged' | 'closed' = 'open';
  const gitea = (repo: string): Tracker => ({
    source: `gitea:${repo.split('/')[1]}`, name: 'Gitea', repository: repo, labels: ['dop'], fileIn: `Gitea ${repo}`,
    poll: async () => [], comment: async () => 'posted', transition: async () => 'moved',
    filer: (fo) => ({ fileIn: `Gitea ${repo}`, create: async (d) => { filed.push({ repo, ...(fo.labels ? { labels: fo.labels } : {}), ...d }); n++; return { key: `${repo}#${n}`, url: `https://git.example/${repo}/issues/${n}` }; } }),
    ticketState: async () => state,
  });
  const trackers = o.trackers === false ? [] : [gitea('acme/infra'), gitea('acme/billing')];
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => trackers, trackersWrite: () => o.writes ?? true, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ann }) })).headers.get('set-cookie')!.split(';')[0]!;
  const act = (body: Record<string, unknown>) => call('POST', '/api/findings/act', { cookie, body });
  return { store, ann, cookie, call, act, filed, setState: (s: typeof state) => { state = s; } };
}

describe('the API: /api/findings/act', () => {
  it('only a person acts: an API token is refused; a mute needs a reason and a known length', async () => {
    const w = await world();
    const f = theme(w.store);
    expect((await w.call('POST', '/api/findings/act', { token: w.ann, body: { action: 'mute', ids: [f.id], reason: 'x' } }))).toMatchObject({ status: 403, json: { error: expect.stringMatching(/only a person signed in/) } });
    expect((await w.act({ action: 'mute', ids: [f.id] })).status).toBe(400);
    expect((await w.act({ action: 'mute', ids: [f.id], reason: 'later', for: '2y' })).status).toBe(400);
    expect((await w.act({ action: 'shout', ids: [f.id] })).status).toBe(400);
    expect((await w.act({ action: 'mute', ids: [] })).status).toBe(400);
    expect((await w.act({ action: 'mute', ids: [99999], reason: 'x' })).status).toBe(404);
    expect((await w.call('GET', '/api/findings', { token: w.ann })).json.person).toBe(false);
    expect((await w.call('GET', '/api/findings', { cookie: w.cookie })).json.person).toBe(true);
  });

  it('Select all in Security (owner 2026-12-29): Mark seen for several Ward findings at once, and its Undo (unseen); a finding not of Ward is refused', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    const b = wardFinding(w.store, 'b');
    const c = theme(w.store);
    const sec = async () => ((await w.call('GET', '/api/inbox', { cookie: w.cookie })).json.security as { id: number }[]).map((x) => x.id).sort();
    expect(await sec()).toEqual([a.id, b.id].sort());
    const r = await w.act({ action: 'seen', ids: [a.id, b.id, c.id] });
    expect(r.status).toBe(200);
    expect(r.json.results.map((x: { id: number; ok: boolean }) => [x.id, x.ok])).toEqual([[a.id, true], [b.id, true], [c.id, false]]);
    expect(await sec()).toEqual([]);
    expect(w.store.auditOf(['finding.seen']).length).toBe(2);
    // Undo: unseen again, back in Security
    expect((await w.act({ action: 'unseen', ids: [a.id, b.id] })).json.results.every((x: { ok: boolean }) => x.ok)).toBe(true);
    expect(await sec()).toEqual([a.id, b.id].sort());
    expect(w.store.auditOf(['finding.unseen']).length).toBe(2);
    // a token never marks them
    expect((await w.call('POST', '/api/findings/act', { token: w.ann, body: { action: 'seen', ids: [a.id] } })).status).toBe(403);
  });

  it('Mute takes it out of the list and the Inbox; Muted shows who, why, until when; Unmute brings it back; bulk', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    const b = theme(w.store);
    expect(((await w.call('GET', '/api/inbox', { cookie: w.cookie })).json.security as unknown[]).length).toBe(1);
    const r = await w.act({ action: 'mute', ids: [a.id, b.id], reason: 'agent needs it', for: '30d' });
    expect(r.status).toBe(200);
    expect(r.json.results.map((x: { ok: boolean }) => x.ok)).toEqual([true, true]);
    const list = (await w.call('GET', '/api/findings', { cookie: w.cookie })).json;
    expect(list.findings).toEqual([]);
    expect(list.muted.map((x: Finding & { muted: { by: string; reason: string; forText: string } }) => [x.key, x.muted.by, x.muted.reason, x.muted.forText])).toEqual(expect.arrayContaining([[a.key, 'ann', 'agent needs it', '30 days'], [b.key, 'ann', 'agent needs it', '30 days']]));
    const ib = (await w.call('GET', '/api/inbox', { cookie: w.cookie })).json;
    expect(ib.security).toEqual([]);
    expect(ib.securityMuted.map((x: Finding) => x.key)).toEqual([a.key]);
    expect((await w.call('GET', '/api/findings?muted=include', { cookie: w.cookie })).json.findings.length).toBe(2);
    expect((await w.act({ action: 'unmute', ids: [b.id] })).status).toBe(200);
    expect((await w.act({ action: 'unmute', ids: [b.id] })).status).toBe(409);
    expect((await w.call('GET', '/api/findings', { cookie: w.cookie })).json.findings.map((x: Finding) => x.key)).toEqual([b.key]);
    expect(w.store.auditOf(['finding.muted']).length).toBe(2);
    expect(w.store.auditOf(['finding.unmuted']).at(-1)).toMatchObject({ actor: 'ann', data: { why: 'a person unmuted it' } });
  });

  it('Mute in the cluster too: a task proposes Ward\'s ignore annotation as a pull request; not for other findings', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    const r = await w.act({ action: 'mute', ids: [a.id], reason: 'the agent tunes the kernel; needs it', for: 'forever', cluster: true });
    expect(r.json.results[0]).toMatchObject({ ok: true, clusterTask: 'MUTE-1' });
    const ticket = w.store.auditOf(['ticket'], { task: 'MUTE-1' })[0]!.data as { body: string };
    expect(ticket.body).toContain('ward.hypersurgery.dev/ignore: "WL-001; the agent tunes the kernel, needs it"');
    expect(ticket.body).toContain('Do not apply anything to the cluster');
    const t = theme(w.store);
    expect((await w.act({ action: 'mute', ids: [t.id], reason: 'x', cluster: true }))).toMatchObject({ status: 409 });
    expect(w.store.getMute('acme', t.key)).toBeUndefined();   // refused before the mute
  });

  it('Ticket: an issue in the repository of its service with the intake\'s label, once; its state is read back', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    const o = (await w.call('GET', `/api/findings/${a.id}/ticket-options`, { cookie: w.cookie })).json;
    expect(o).toMatchObject({ service: 'billing', repos: [{ repo: 'acme/billing', suggested: true, labels: ['dop'] }, { repo: 'acme/infra', suggested: false }], dryRun: false });
    expect(o.draft.description).toContain('Subject: Deployment billing/api');
    const r = await w.act({ action: 'ticket', ids: [a.id] });
    expect(r.json.results[0]).toMatchObject({ ok: true, ticket: 'acme/billing#41', link: { ticket: 'acme/billing#41', repo: 'acme/billing', state: 'open', ticketUrl: 'https://git.example/acme/billing/issues/41' } });
    expect(w.filed).toHaveLength(1);
    expect(w.filed[0]).toMatchObject({ repo: 'acme/billing', labels: ['dop'] });
    expect(w.filed[0]!.description).toContain('spec.template.spec.containers[0].securityContext.privileged');
    // the intake takes it as work: not marked as seen by core
    expect(w.store.markSeen('gitea:billing', 'acme/billing#41')).toBe(true);
    // the same finding never gets a second ticket
    const again = await w.act({ action: 'ticket', ids: [a.id], repo: 'acme/infra' });
    expect(again.json.results[0]).toMatchObject({ ok: true, already: true, link: { ticket: 'acme/billing#41' } });
    expect(w.filed).toHaveLength(1);
    // its state, read from Gitea in the background (at most every 5 minutes)
    w.setState('merged');
    w.store.setFindingLink('acme', a.key, 'ann', { stateAt: 1 });
    await w.call('GET', '/api/findings?status=ticketed', { cookie: w.cookie });
    await expect.poll(async () => (await w.call('GET', '/api/findings?status=ticketed', { cookie: w.cookie })).json.findings[0].link.state).toBe('merged');
    // a repository no intake reads is refused
    const b = wardFinding(w.store, 'b');
    expect((await w.act({ action: 'ticket', ids: [b.id], repo: 'acme/elsewhere' }))).toMatchObject({ status: 400 });
  });

  it('Ticket in dry-run files nothing and says where it would go', async () => {
    const w = await world({ writes: false });
    const a = wardFinding(w.store, 'a');
    const r = await w.act({ action: 'ticket', ids: [a.id] });
    expect(r.json.results[0]).toMatchObject({ ok: true, dryRun: true, repo: 'acme/billing', text: expect.stringMatching(/^dry-run: nothing was filed\. It would be filed in acme\/billing with the label dop/) });
    expect(w.filed).toHaveLength(0);
  });

  it('Fix: the ticket first, then its task at once (the intake\'s own); once. Without an intake: a task of its own', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    const r = await w.act({ action: 'fix', ids: [a.id] });
    expect(r.json.results[0]).toMatchObject({ ok: true, task: 'acme/billing#41', link: { ticket: 'acme/billing#41', task: 'acme/billing#41' } });
    expect(w.store.getTask('acme/billing#41')).toMatchObject({ workspace: 'acme' });
    expect(w.store.auditOf(['ticket'], { task: 'acme/billing#41' })[0]!.actor).toBe('gitea:billing');
    // the intake's next poll does not take it twice
    expect(w.store.markSeen('gitea:billing', 'acme/billing#41')).toBe(false);
    expect((await w.act({ action: 'fix', ids: [a.id] })).json.results[0]).toMatchObject({ already: true, task: 'acme/billing#41' });
    const w2 = await (async () => { await api?.close(); api = undefined; return world({ trackers: false }); })();
    const t = theme(w2.store);
    expect((await w2.act({ action: 'fix', ids: [t.id] })).json.results[0]).toMatchObject({ ok: true, task: 'FIX-1' });
    expect((w2.store.auditOf(['ticket'], { task: 'FIX-1' })[0]!.data as { body: string }).body).toContain('Propose the fix as a pull request');
    // Ticket without a Gitea intake: the older Create ticket flow
    expect((await w2.act({ action: 'ticket', ids: [theme(w2.store, 'theme:dns').id] }))).toMatchObject({ status: 409, json: { error: expect.stringMatching(/no Gitea intake/) } });
  });

  it('Fix on an alert no repository keeps (a full disk): an ops task in dop, no ticket; on the card and the bell', async () => {
    const w = await world();
    const a = diskAlert(w.store);
    expect((await w.call('GET', '/api/findings', { cookie: w.cookie })).json.findings.find((x: Finding) => x.id === a.id)).toMatchObject({ fixKind: 'ops' });
    const r = await w.act({ action: 'fix', ids: [a.id] });
    expect(r.json.results[0]).toMatchObject({ ok: true, task: 'OPS-1', kind: 'ops', link: { task: 'OPS-1' } });
    expect(w.filed).toHaveLength(0);   // nothing filed in some repository
    const t = w.store.auditOf(['ticket'], { task: 'OPS-1' })[0]!;
    expect(t.actor).toBe('ops');
    const body = (t.data as { body: string }).body;
    expect(body).toContain('Server: web-1');
    expect(body).toContain('Mount: / (/dev/vda2)');
    expect(body).toContain('not a code change: do not open a pull request');
    expect(body).toContain('journalctl --vacuum-size');
    expect(w.store.auditOf(['finding.fix']).at(-1)).toMatchObject({ task: 'OPS-1', data: { ops: true } });
    // the card shows the task
    const card = (await w.call('GET', '/api/findings', { cookie: w.cookie })).json.findings.find((x: Finding) => x.id === a.id);
    expect(card.link).toMatchObject({ task: 'OPS-1' });
    expect((await w.act({ action: 'fix', ids: [a.id] })).json.results[0]).toMatchObject({ already: true, task: 'OPS-1' });
    // no server or cluster playbook in this profile: never a code playbook; the built-in investigate is offered (SPEC §7.3)
    await expect.poll(() => w.store.auditOf(['triage.offered'], { task: 'OPS-1' }).length).toBe(1);
    expect(w.store.auditOf(['triage.offered'], { task: 'OPS-1' })[0]!.data).toMatchObject({ offered: [], fallbacks: ['investigate'], ops: true });
  });

  it('the bug of 2026-12-21: an alert filed before with Create ticket (its intake never takes it) gets an ops task on Fix, not an error', async () => {
    const w = await world();
    const a = diskAlert(w.store, 'b1');
    // filed before by a person with Create ticket in the first repository: marked seen, so the intake never works it
    w.store.ticketFinding(a.id, 'acme/infra#21', 'https://git.example/acme/infra/issues/21');
    w.store.markSeen('gitea:infra', 'acme/infra#21');
    const r = await w.act({ action: 'fix', ids: [a.id] });
    expect(r.status).toBe(200);
    expect(r.json.results[0]).toMatchObject({ ok: true, task: 'OPS-1', kind: 'ops' });
    expect((w.store.auditOf(['ticket'], { task: 'OPS-1' })[0]!.data as { body: string }).body).toContain('It was filed as acme/infra#21 before');
    // a Ward finding of a service filed the same way: a task of its own that names the ticket, not "could not become a task"
    const b = wardFinding(w.store, 'pre');
    w.store.ticketFinding(b.id, 'acme/billing#7');
    w.store.markSeen('gitea:billing', 'acme/billing#7');
    expect((await w.act({ action: 'fix', ids: [b.id] })).json.results[0]).toMatchObject({ ok: true, task: 'FIX-1', kind: 'pr' });
    expect((w.store.auditOf(['ticket'], { task: 'FIX-1' })[0]!.data as { body: string }).body).toContain('Its ticket: acme/billing#7');
  });

  it('Ticket without a choice never goes to the first repository an intake reads: an alert of no service must be told where', async () => {
    const w = await world();
    const a = diskAlert(w.store, 'c1');
    const r = await w.act({ action: 'ticket', ids: [a.id] });
    expect(r).toMatchObject({ status: 409, json: { error: expect.stringMatching(/no repository is known for it.*pick one of acme\/billing, acme\/infra, or use Fix for an ops task/), noIntake: true } });
    expect(w.filed).toHaveLength(0);
    expect((await w.act({ action: 'ticket', ids: [a.id], repo: 'acme/infra' })).json.results[0]).toMatchObject({ ok: true, ticket: 'acme/infra#41' });
  });

  it('Fix on a service whose repository no intake reads: a clear refusal naming it, then an ops task when asked', async () => {
    const w = await world();
    const f = wardFinding(w.store, 'l', { ns: 'ledger' });
    const r = await w.act({ action: 'fix', ids: [f.id] });
    expect(r).toMatchObject({ status: 409, json: { noIntake: true, repos: ['acme/ledger'], options: ['acme/billing', 'acme/infra'],
      error: 'no intake watches acme/ledger (the repository of ledger): connect a Gitea intake for it, file the ticket in another repository with Ticket, or start an ops task' } });
    expect(w.filed).toHaveLength(0);
    expect(w.store.listTasks({ workspace: 'acme' })).toEqual([]);
    expect((await w.act({ action: 'fix', ids: [f.id], ops: true })).json.results[0]).toMatchObject({ ok: true, task: 'OPS-1', kind: 'ops' });
  });

  it('an ops task is offered only server and cluster playbooks', () => {
    const extra = [
      `${H('Agent', 'node-looker')}spec: { role: task, model: sonnet-exec, instructions: agents/prompts/cluster-chat.md, tools: [{ server: cluster, allow: [list, get] }] }`,
      `${H('Playbook', 'node-check')}spec: { title: Check a node, match: { hints: [node] }, agent: node-looker, inputs: [], steps: [{ id: look, do: look, tier: R }] }`,
    ];
    const cat = catalogue(extra);
    const all = cat.entries.filter((e) => e.kind === 'Playbook' && (!e.workspace || e.workspace === 'acme')).map((e) => e.name);
    expect(all.length).toBeGreaterThan(2);
    expect(isOpsPlaybook(cat, 'acme', 'node-check')).toBe(true);
    expect(isOpsPlaybook(cat, 'acme', 'p5-red-ci')).toBe(false);
    const o = offerFor(cat, 'acme', all, undefined, { ops: true });
    expect(o.offered).toEqual(['node-check']);
    expect(o.leftOut.find((x) => x.playbook === 'p5-red-ci')).toMatchObject({ why: 'not a server or cluster playbook (an ops task)' });
    expect(offerFor(cat, 'acme', all).offered).toContain('p5-red-ci');
  });

  it('a muted finding is never filed by the auto-filing rule; operator pages carry their findings as cards', async () => {
    const w = await world();
    const a = wardFinding(w.store, 'a');
    await w.act({ action: 'mute', ids: [a.id], reason: 'ok', for: '7d' });
    const page = (await w.call('GET', '/api/operators/sec/dashboard', { cookie: w.cookie })).json;
    expect(page.cards).toEqual([]);
    expect(page.cardsMuted.map((x: Finding) => x.key)).toEqual([a.key]);
    await w.act({ action: 'unmute', ids: [a.id] });
    const p2 = (await w.call('GET', '/api/operators/sec/dashboard', { cookie: w.cookie })).json;
    expect(p2.cards.map((x: Finding & { ward: boolean }) => [x.key, x.ward])).toEqual([[a.key, true]]);
  });
});

describe('operator namespaces', () => {
  it('every operator controller lives in the home namespace (Ward and FinOps moved there; FinOps\' node agent stays apart)', async () => {
    const { OPERATORS, HOME_NAMESPACE } = await import('../src/operators.js');
    expect(HOME_NAMESPACE).toBe('hypersurgery');
    expect(Object.fromEntries(OPERATORS.map((o) => [o.type, o.namespace]))).toEqual({ alert: 'hypersurgery', skt: 'hypersurgery', subnet: 'hypersurgery', finops: 'hypersurgery', ward: 'hypersurgery' });
  });
});
