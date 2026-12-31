/**
 * Improve's findings become tickets by a rule (SPEC §5.11.3): the Policy's improve.autoFile. Matching, exactly once
 * (also against a concurrent "Create ticket" and across a restart), the day's cap, dry-run, the kill switch, and the
 * Gitea and Jira calls it makes.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue, type Override } from '@devops-operator/resources';
import { type FindingInput } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, AutoFiler, Daemon, FindingFiler, GiteaIssues, JiraClient, Operator, ScriptedModel,
  autoFileMatches, autoOutbox, findingSeverity, giteaTracker, jiraTracker,
  type FetchLike, type Runner, type Tracker, type TicketDraft,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 18, 8, 0);
const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
const res = (body: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

const GITEA_INTAKE = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Intake', metadata: { name: 'gitea-sandbox', workspace: 'acme' }, spec: { type: 'gitea', repository: 'acme/sandbox', labels: ['devops'], coordinator: 'coordinator' } };

/** The example catalogue with an auto-filing rule in the default Policy (and more overrides). */
function catalogue(autoFile?: Record<string, unknown>, more: Override[] = [], outbox?: Record<string, unknown>): Catalogue {
  const pol = loadCatalogue(EXAMPLES).find('Policy', 'default')!.resource! as unknown as { spec: Record<string, unknown> };
  return loadCatalogue(EXAMPLES, { overrides: [
    { kind: 'Intake', name: 'gitea-sandbox', workspace: 'acme', doc: GITEA_INTAKE, label: 'test' },
    ...(autoFile ? [{ kind: 'Policy', name: 'default', doc: { ...pol, spec: { ...pol.spec, improve: { autoFile }, ...(outbox ? { outbox } : {}) } }, label: 'test' }] : []),
    ...more,
  ] });
}

/** A tracker of an intake that records what it filed; `hold` keeps the answer back until released. */
function fake(name: 'Jira' | 'Gitea', intake: string, keys: string[]): Tracker & { filed: (TicketDraft & { labels?: string[] })[]; hold?: Promise<void>; on: boolean } {
  const t = {
    filed: [] as (TicketDraft & { labels?: string[] })[], on: true, hold: undefined as Promise<void> | undefined,
    name, source: `${name.toLowerCase()}:${intake}`, fileIn: `${name} ${intake}`,
    poll: async () => [], comment: async () => 'posted' as const, transition: async () => 'moved' as const,
    enabled: () => t.on,
    create: async (d: TicketDraft) => { t.filed.push(d); const k = keys[t.filed.length - 1]!; return { key: k, url: `https://tracker.example/${encodeURIComponent(k)}` }; },
    filer: (o: { labels?: string[] }) => ({ fileIn: `${name} ${intake}`, create: async (d: TicketDraft) => {
      t.filed.push({ ...d, ...(o.labels ? { labels: o.labels } : {}) });
      if (t.hold) await t.hold;
      const k = keys[t.filed.length - 1]!;
      return { key: k, url: `https://tracker.example/${encodeURIComponent(k)}` };
    } }),
  };
  return t;
}

const finding = (o: Partial<FindingInput> & { key: string }): FindingInput => ({
  workspace: 'acme', kind: 'bottleneck', title: `finding ${o.key}`, figure: 9, data: { tasks: ['PLAT-1'] }, proposal: 'Do it.', hours: null, ...o,
});

/** `drafts`: the workspace's own outbox (tickets wait for a person); otherwise one that lets them go alone, as the older tests expect. */
function world(o: { autoFile?: Record<string, unknown>; trackers: Tracker[]; writes?: boolean; cat?: Catalogue; drafts?: boolean }) {
  let now = T0;
  const store = memState({ now: () => now });
  const cat = o.cat ?? catalogue(o.autoFile);
  const filer = new FindingFiler(store);
  const logs: string[] = [];
  let writes = o.writes ?? true;
  const auto = new AutoFiler({ store, workspace: 'acme', catalogue: () => cat, trackers: () => o.trackers, writes: () => writes, filer, now: () => now, log: (s) => logs.push(s), ...(o.drafts ? {} : { outbox: autoOutbox(store) }) });
  return { store, cat, filer, auto, logs, at: (t: number) => { now = t; }, get now() { return now; }, setWrites: (w: boolean) => { writes = w; } };
}

describe('auto-filing: the rule', () => {
  it('is valid only for an intake of the workspace that can file, with labels it does not read by', () => {
    const errs = (af: Record<string, unknown>, more: Override[] = []) => { const e = catalogue(af, more).entries.find((x) => x.kind === 'Policy' && x.name === 'default')!; return [...e.errors]; };
    expect(errs({ tracker: 'gitea-sandbox', kinds: ['theme', 'source:alert'], labels: ['improve'] })).toEqual([]);
    expect(errs({ tracker: 'platform-jira', kinds: ['bottleneck'], labels: ['improve'], issueType: 'Improvement' })).toEqual([]);
    expect(errs({ tracker: 'nope', kinds: ['theme'] }).join()).toContain('Intake "nope" not found');
    expect(errs({ tracker: 'devops-slack', kinds: ['theme'] }).join()).toContain('is a slack intake');
    expect(errs({ tracker: 'gitea-sandbox', kinds: ['theme'], labels: ['DevOps'] }).join()).toContain('the ticket would come back as work');
    expect(errs({ tracker: 'gitea-sandbox', kinds: ['theme'], project: 'X', issueType: 'Bug' }).join()).toMatch(/issueType: only for a jira intake.*project: a gitea intake files in its repository/);
    const jira = loadCatalogue(EXAMPLES).find('Intake', 'platform-jira')!.resource! as unknown as { spec: Record<string, unknown> };
    const noProject: Override = { kind: 'Intake', name: 'platform-jira', doc: { ...jira, spec: { ...jira.spec, jql: 'labels = devops' } }, label: 'test' };
    expect(errs({ tracker: 'platform-jira', kinds: ['theme'] }, [noProject]).join()).toContain('names no project');
    expect(errs({ tracker: 'platform-jira', kinds: ['theme'], project: 'OPS', labels: ['devops'] }, [noProject]).join()).toContain('"devops" is in the jql of platform-jira');
    // Linear takes labels now (found or created by name); one the intake reads by is refused, as for Gitea
    const lin: Override = { kind: 'Intake', name: 'ops-linear', workspace: 'acme', doc: { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Intake', metadata: { name: 'ops-linear', workspace: 'acme' }, spec: { type: 'linear', teams: ['OPS'], labels: ['devops'], coordinator: 'coordinator' } }, label: 'test' };
    expect(errs({ tracker: 'ops-linear', kinds: ['theme'], labels: ['improve'] }, [lin])).toEqual([]);
    expect(errs({ tracker: 'ops-linear', kinds: ['theme'], labels: ['DevOps'] }, [lin]).join()).toContain('the ticket would come back as work');
    // the schema: unknown kinds and a cap over 50 are refused
    expect(catalogue({ tracker: 'gitea-sandbox', kinds: ['everything'] }).entries.find((x) => x.kind === 'Policy' && x.name === 'default')!.status).toBe('Invalid');
    expect(catalogue({ tracker: 'gitea-sandbox', kinds: ['theme'], perDay: 51 }).entries.find((x) => x.kind === 'Policy' && x.name === 'default')!.status).toBe('Invalid');
  });

  it('matches by kind (also one operator type) and severity; dismissed and filed findings never', () => {
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['bottleneck', 'source:alert'] }, trackers: [] });
    const type = (n: string) => (w.cat.find('Source', n, 'acme')?.resource as { spec: { type: string } } | undefined)?.spec.type;
    const rule = { tracker: 'gitea-sandbox', kinds: ['bottleneck', 'source:alert'] as ('bottleneck' | 'source:alert')[] };
    const wait = w.store.upsertFinding(finding({ key: 'approval-wait', figure: 9 })).finding;
    const share = w.store.upsertFinding(finding({ key: 'approver-share', figure: 0.6 })).finding;
    const theme = w.store.upsertFinding(finding({ kind: 'theme', key: 'theme:vpn', figure: 12, hours: 30 })).finding;
    const gap = w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:gap', figure: 3, data: { source: 'alert-prom-staging' } })).finding;
    const hyg = w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:hygiene', figure: 3, data: { source: 'alert-prom-staging' } })).finding;
    const net = w.store.upsertFinding(finding({ kind: 'source', key: 'source:subnet-aws-org:overlap', figure: 2, data: { source: 'subnet-aws-org' } })).finding;
    expect([wait, share, theme, gap, hyg, net].map(findingSeverity)).toEqual(['high', 'medium', 'high', 'high', 'low', 'high']);
    expect(findingSeverity({ ...hyg, data: { ...hyg.data, severity: 'high' } })).toBe('high');   // a finding's own severity counts
    const m = (f: typeof wait, r = rule) => autoFileMatches(f, r as never, type);
    expect([wait, share, theme, gap, hyg, net].map((f) => m(f))).toEqual([true, true, false, true, false, false]);
    expect(m(share, { ...rule, minSeverity: 'high' } as never)).toBe(false);
    expect(m(hyg, { ...rule, minSeverity: 'low' } as never)).toBe(true);
    expect(m(net, { ...rule, kinds: ['source'] } as never)).toBe(true);
    expect(m(w.store.dismissFinding(wait.id, 'anna')!)).toBe(false);
    expect(m(w.store.ticketFinding(gap.id, 'PLAT-1')!)).toBe(false);
  });

  it('an Alertmanager alert: only by source:alertmanager, by its severity; a resolved one never', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['acme/sandbox#1', 'acme/sandbox#2']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['source:alertmanager'], minSeverity: 'low' }, trackers: [t] });
    const alert = (key: string, figure: number) => w.store.upsertFinding(finding({ kind: 'alert', key: `alert:prom:${key}`, figure, data: { source: 'prom', alert: key, severity: figure >= 4 ? 'critical' : 'warning', state: 'firing' } })).finding;
    const disk = alert('DiskFull', 4);
    const cpu = alert('CpuHigh', 2);
    const gone = alert('NodeDown', 4);
    expect([disk, cpu].map(findingSeverity)).toEqual(['high', 'medium']);
    expect(autoFileMatches(disk, { tracker: 'gitea-sandbox', kinds: ['source'] } as never)).toBe(false);   // not by the rule for every operator
    // NodeDown stopped firing before the rule ran: kept as resolved, never filed
    const resolved = w.store.resolveFinding(gone.id, { ...gone.data, state: 'resolved' })!;
    expect(resolved.status).toBe('resolved');
    expect(autoFileMatches(resolved, { tracker: 'gitea-sandbox', kinds: ['source:alertmanager'], minSeverity: 'low' } as never)).toBe(false);
    expect((await w.auto.run()).filed).toEqual(['acme/sandbox#1', 'acme/sandbox#2']);
    expect(t.filed.map((d) => d.summary)).toEqual([`[devops-operator] ${disk.title}`, `[devops-operator] ${cpu.title}`]);
    expect(w.store.getFinding(gone.id)!.status).toBe('resolved');
    expect(w.auto.status().next).toEqual([]);
    // an alert that stops firing while its ticket is being filed keeps the ticket it got
    const late = alert('LateOne', 2);
    expect(w.store.claimFindingTicket(late.id, 'core-test')).toBe(true);
    w.store.resolveFinding(late.id, { ...late.data, state: 'resolved' });
    expect(w.store.ticketFinding(late.id, 'acme/sandbox#3')).toMatchObject({ status: 'ticketed', ticket: 'acme/sandbox#3' });
  });
});

describe('auto-filing: the engine', () => {
  it('files each matching finding once, most severe first, with labels, marks it seen and audits it as auto', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['acme/sandbox#1', 'acme/sandbox#2', 'acme/sandbox#3']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['bottleneck', 'theme'], labels: ['improve'] }, trackers: [t] });
    w.store.upsertFinding(finding({ key: 'approver-share', figure: 0.6 }));             // medium
    w.store.upsertFinding(finding({ key: 'approval-wait', figure: 9, hours: 1 }));       // high
    w.store.upsertFinding(finding({ kind: 'theme', key: 'theme:dns', figure: 3, hours: 1 }));   // low: not taken
    const r = await w.auto.run();
    expect(r.filed).toEqual(['acme/sandbox#1', 'acme/sandbox#2']);
    expect(t.filed.map((d) => d.summary)).toEqual(['[devops-operator] finding approval-wait', '[devops-operator] finding approver-share']);
    expect(t.filed[0]!.labels).toEqual(['improve']);
    expect(t.filed[0]!.description).toContain('Severity: high');
    expect(t.filed[0]!.description).toContain('Filed automatically by the rule improve.autoFile of Policy default');
    expect(t.filed[0]!.description).not.toMatch(/https?:\/\//);   // no public address is set: no link, never a made-up one
    const wait = w.store.listFindings({ workspace: 'acme', status: 'ticketed' }).find((f) => f.key === 'approval-wait')!;
    expect(wait).toMatchObject({ ticket: 'acme/sandbox#1', ticketBy: 'auto', ticketUrl: 'https://tracker.example/acme%2Fsandbox%231' });
    expect(wait.filing).toBeUndefined();
    expect(w.store.markSeen('gitea:gitea-sandbox', 'acme/sandbox#1')).toBe(false);   // the intake never takes it as work
    expect(w.store.auditOf(['finding.ticket']).map((x) => x.data)).toMatchObject([{ key: 'approval-wait', ticket: 'acme/sandbox#1', by: 'auto' }, { key: 'approver-share', by: 'auto' }]);
    expect(w.store.auditOf(['finding.ticket'])[0]!.actor).toBe('core');
    // again: nothing new
    expect((await w.auto.run()).filed).toEqual([]);
    expect(t.filed).toHaveLength(2);
    expect(w.auto.status()).toMatchObject({ on: true, today: 2, perDay: 5, tracker: { intake: 'gitea-sandbox', fileIn: 'Gitea gitea-sandbox' }, next: [] });
  });

  it('never files twice: not when two runs overlap, not against a concurrent Create ticket, not after a crash', async () => {
    const t = fake('Jira', 'platform-jira', ['PLAT-1', 'PLAT-2', 'PLAT-3']);
    let release!: () => void;
    t.hold = new Promise<void>((r) => { release = r; });
    const w = world({ autoFile: { tracker: 'platform-jira', kinds: ['bottleneck'] }, trackers: [t] });
    const f = w.store.upsertFinding(finding({ key: 'approval-wait' })).finding;
    // the API shares the filer, as serve does
    const dir = mkdtempSync(join(tmpdir(), 'dop-af-'));
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const lead = tokens.add('platform-lead');
    const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) }), workspace: 'acme', runner, owner: 't' });
    const api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, filer: w.filer, autoFiler: w.auto });
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${lead}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    try {
      const one = w.auto.run();
      const two = w.auto.run();                     // the same pass, not a second one
      expect(two).toBe(one);
      await new Promise((r) => setTimeout(r, 10));  // the tracker has the request, the answer is held
      expect(w.store.getFinding(f.id)!.filing).toMatchObject({ by: w.filer.owner });
      const click = await call('POST', `/api/findings/${f.id}/ticket`, { confirm: true });
      expect(click.status).toBe(409);
      expect((await call('POST', `/api/findings/${f.id}/dismiss`, {})).status).toBe(409);
      release();
      expect((await one).filed).toEqual(['PLAT-1']);
      expect(t.filed).toHaveLength(1);
      expect((await call('POST', `/api/findings/${f.id}/ticket`, { confirm: true })).json.error).toContain('the finding is ticketed');
      expect((await call('GET', '/api/findings?status=ticketed')).json.findings[0]).toMatchObject({ ticket: 'PLAT-1', ticketBy: 'auto', severity: 'high' });

      // a crash while filing: the finding stays taken by the process that ended
      const g = w.store.upsertFinding(finding({ key: 'rework' })).finding;
      expect(w.store.claimFindingTicket(g.id, 'core-gone')).toBe(true);
      expect((await w.auto.run()).filed).toEqual([]);
      expect(t.filed).toHaveLength(1);
      const st = (await call('GET', '/api/findings')).json;
      expect(st.findings.find((x: { key: string }) => x.key === 'rework')).toMatchObject({ interrupted: true });
      expect(st.autoFile.interrupted).toMatchObject([{ key: 'rework' }]);
      // a person: 409 first (look in the tracker), then files it anyway
      const look = await call('POST', `/api/findings/${g.id}/ticket`, { confirm: true });
      expect(look.status).toBe(409);
      expect(look.json.error).toContain('did not finish');
      expect((await call('POST', `/api/findings/${g.id}/ticket`, { confirm: true, again: true })).json).toMatchObject({ status: 'ticketed', ticket: 'PLAT-2' });
      expect(w.store.auditOf(['finding.ticket.cleared'])).toHaveLength(1);
      expect(t.filed).toHaveLength(2);
    } finally { await api.close(); }
  });

  it('a lost answer keeps the finding taken; a refusal gives it back and waits for tomorrow', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['acme/sandbox#1']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['bottleneck'] }, trackers: [t] });
    const a = w.store.upsertFinding(finding({ key: 'approval-wait' })).finding;
    const b = w.store.upsertFinding(finding({ key: 'rework' })).finding;
    let n = 0;
    t.filer = () => ({ fileIn: 'Gitea gitea-sandbox', create: async () => {
      n++;
      throw n === 1 ? Object.assign(new Error('socket hang up'), {}) : Object.assign(new Error('Gitea: no label improve'), { status: 422 });
    } });
    const r = await w.auto.run();
    expect(r.failed).toEqual(['approval-wait', 'rework']);
    expect(w.store.getFinding(a.id)!.filing).toBeDefined();     // may exist in the tracker: never again by itself
    expect(w.store.getFinding(b.id)!.filing).toBeUndefined();   // refused: nothing was filed
    expect(w.store.auditOf(['finding.ticket.failed']).map((x) => x.data)).toMatchObject([{ key: 'approval-wait', by: 'auto', held: true }, { key: 'rework', by: 'auto' }]);
    await w.auto.run();
    expect(n).toBe(2);                                           // the refused one waits for tomorrow
    w.at(T0 + DAY);
    await w.auto.run();
    expect(n).toBe(3);
  });

  it('files at most perDay a day; the rest are skipped and audited once, and go the next day', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['a/b#1', 'a/b#2', 'a/b#3', 'a/b#4']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['bottleneck'], perDay: 2 }, trackers: [t] });
    for (const k of ['approval-wait', 'rework', 'blocker:1']) w.store.upsertFinding(finding({ key: k }));
    let r = await w.auto.run();
    expect(r).toMatchObject({ filed: ['a/b#1', 'a/b#2'], skipped: ['blocker:1'] });
    expect(w.store.auditOf(['finding.autofile.skipped'])).toMatchObject([{ actor: 'core', data: { key: 'blocker:1', reason: 'over the cap: 2 ticket(s) a day', by: 'auto' } }]);
    r = await w.auto.run();
    expect(r.filed).toEqual([]);
    expect(w.store.auditOf(['finding.autofile.skipped'])).toHaveLength(1);
    // tickets by hand do not count
    expect(w.auto.status()).toMatchObject({ today: 2, perDay: 2, next: [{ key: 'blocker:1' }] });
    w.at(T0 + DAY);
    expect((await w.auto.run()).filed).toEqual(['a/b#3']);
  });

  it('dry-run, the kill switch, a tracker that is off: never writes, says what it would file, once a day', async () => {
    const t = fake('Jira', 'platform-jira', ['PLAT-1']);
    const w = world({ autoFile: { tracker: 'platform-jira', kinds: ['bottleneck'] }, trackers: [t], writes: false });
    w.store.upsertFinding(finding({ key: 'approval-wait' }));
    expect((await w.auto.run()).wouldFile).toEqual(['approval-wait']);
    await w.auto.run();
    expect(t.filed).toHaveLength(0);
    expect(w.store.auditOf(['finding.autofile.dry-run'])).toMatchObject([{ data: { key: 'approval-wait', fileIn: 'Jira platform-jira', why: expect.stringContaining('dry-run'), by: 'auto' } }]);
    expect(w.logs[0]).toContain('would file "finding approval-wait" in Jira platform-jira');
    expect(w.auto.status()).toMatchObject({ on: false, why: expect.stringContaining('dry-run'), next: [{ key: 'approval-wait', severity: 'high' }] });

    w.setWrites(true);
    w.store.addDeny('workspace:acme', 'kill switch');
    w.at(T0 + DAY);
    expect((await w.auto.run()).wouldFile).toEqual(['approval-wait']);
    expect(w.auto.status().why).toBe('the kill switch is on');
    w.store.removeDeny('workspace:acme');
    t.on = false;
    expect((await w.auto.run()).filed).toEqual([]);
    expect(w.auto.status().why).toBe('intake platform-jira is off');
    expect(t.filed).toHaveLength(0);
    expect(w.store.getFinding(1)!.status).toBe('open');
    t.on = true;
    expect((await w.auto.run()).filed).toEqual(['PLAT-1']);
  });

  it('no rule: nothing happens, and the status says so', async () => {
    const t = fake('Jira', 'platform-jira', ['PLAT-1']);
    const w = world({ trackers: [t] });
    w.store.upsertFinding(finding({ key: 'approval-wait' }));
    expect(await w.auto.run()).toEqual({ filed: [], drafted: [], wouldFile: [], skipped: [], failed: [] });
    expect(w.auto.status()).toMatchObject({ on: false, why: expect.stringContaining('no rule') });
  });

  it('names a gitea intake that lists repositories: its first repository files (SPEC §5.20)', async () => {
    const list = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Intake', metadata: { name: 'gitea', workspace: 'acme' }, spec: { type: 'gitea', labels: ['devops'], coordinator: 'coordinator', repositories: [{ repository: 'acme/ops', as: 'gitea-ops' }, { repository: 'acme/two', as: 'gitea-two' }] } };
    const cat = catalogue({ tracker: 'gitea', kinds: ['source'] }, [{ kind: 'Intake', name: 'gitea', workspace: 'acme', doc: list, label: 'test' }]);
    expect(cat.entries.find((x) => x.kind === 'Policy' && x.name === 'default')!.errors).toEqual([]);
    const two = fake('Gitea', 'gitea-two', ['acme/two#1']);
    const ops = fake('Gitea', 'gitea-ops', ['acme/ops#1']);
    two.via = 'gitea'; ops.via = 'gitea';
    const w = world({ cat, trackers: [ops, two] });
    w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:gap', data: { source: 'alert-prom-staging' } }));
    expect((await w.auto.run()).filed).toEqual(['acme/ops#1']);
    expect([ops.filed.length, two.filed.length]).toEqual([1, 0]);
    expect(w.auto.status().tracker).toMatchObject({ intake: 'gitea', fileIn: 'Gitea gitea-ops' });
  });

  it('route owner: the ticket goes to the Tickets repository of the service\'s team, the default without one; audited with why (SPEC §5.20.3)', async () => {
    const V = 'dop.hypersurgery.dev/v1alpha1';
    const list = { apiVersion: V, kind: 'Intake', metadata: { name: 'gitea', workspace: 'acme' }, spec: { type: 'gitea', labels: ['devops'], coordinator: 'coordinator', repositories: [{ repository: 'acme/ops', as: 'gitea-ops' }, { repository: 'acme/two', as: 'gitea-two', owner: 'org:platform' }] } };
    const co = { apiVersion: V, kind: 'OrgUnit', metadata: { name: 'acme-co', workspace: 'acme' }, spec: { level: 'company' } };
    const team = { apiVersion: V, kind: 'OrgUnit', metadata: { name: 'platform', workspace: 'acme' }, spec: { level: 'team', parent: 'acme-co' } };
    const svc = { apiVersion: V, kind: 'Service', metadata: { name: 'billing', workspace: 'acme' }, spec: { team: 'platform', namespaces: ['billing'] } };
    const cat = catalogue({ tracker: 'gitea-ops', kinds: ['source'], route: 'owner' }, [
      { kind: 'Intake', name: 'gitea', workspace: 'acme', doc: list, label: 'test' }, { kind: 'OrgUnit', name: 'acme-co', workspace: 'acme', doc: co, label: 'test' },
      { kind: 'OrgUnit', name: 'platform', workspace: 'acme', doc: team, label: 'test' }, { kind: 'Service', name: 'billing', workspace: 'acme', doc: svc, label: 'test' },
    ]);
    expect(cat.invalid.map((x) => `${x.kind} ${x.name}: ${x.errors.join()}`)).toEqual([]);
    const two = fake('Gitea', 'gitea-two', ['acme/two#1']);
    const ops = fake('Gitea', 'gitea-ops', ['acme/ops#1']);
    two.via = 'gitea'; ops.via = 'gitea';
    const w = world({ cat, trackers: [ops, two] });
    w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:gap', title: 'billing alerts may never fire', data: { source: 'alert-prom-staging', namespace: 'billing' } }));
    w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:noise', title: 'node-7 kernel limits', data: { source: 'alert-prom-staging' } }));
    expect(w.auto.status().next.map((n) => [n.key, n.to, n.by])).toEqual([['source:alert-prom-staging:gap', 'gitea-two', 'owner'], ['source:alert-prom-staging:noise', 'gitea-ops', 'default']]);
    expect((await w.auto.run()).filed.sort()).toEqual(['acme/ops#1', 'acme/two#1']);
    expect([ops.filed.length, two.filed.length]).toEqual([1, 1]);
    expect(two.filed[0]!.description).toContain('Where: goes to acme/two because service billing belongs to team platform.');
    const audit = w.store.auditOf(['finding.ticket']).map((a) => a.data.route);
    expect(audit).toContain('goes to acme/two because service billing belongs to team platform');
  });

  it('the loop runs it after a flow scan and after a read that adds findings', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['a/b#1', 'a/b#2']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['source'] }, trackers: [t] });
    const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) }), workspace: 'acme', runner, owner: 't' });
    let found = 0;
    const sources = { tick: async () => { if (found++ === 1) w.store.upsertFinding(finding({ kind: 'source', key: 'source:alert-prom-staging:gap', data: { source: 'alert-prom-staging' } })); return []; } };
    const d = new Daemon({ operator: op, store: w.store, sources, autoFile: w.auto, now: () => w.now });
    expect((await d.tick()).autoFiled).toEqual([]);    // first tick: the rule is new to it, nothing matches
    w.at(T0 + 60_000);
    expect((await d.tick()).autoFiled).toEqual(['a/b#1']);
    w.at(T0 + 120_000);
    expect((await d.tick()).autoFiled).toBeUndefined();   // nothing new: not run
  });
});

describe('auto-filing: the trackers', () => {
  it('Gitea: labels by name, the repository\'s then the organisation\'s; a missing one is refused before filing', async () => {
    const sent: { url: string; method: string; body?: Record<string, unknown> }[] = [];
    const gf = async (url: string, init: { method: string; body?: string }) => {
      sent.push({ url, method: init.method, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
      if (url.includes('/repos/acme/sandbox/labels')) return res([{ id: 3, name: 'Improve' }]);
      if (url.includes('/orgs/acme/labels')) return res([{ id: 9, name: 'auto' }]);
      return res({ number: 7, html_url: 'https://git.example.com/acme/sandbox/issues/7' }, 201);
    };
    const gt = giteaTracker(new GiteaIssues({ repository: 'acme/sandbox', auth: async () => JSON.stringify({ url: 'https://git.example.com', token: 't'.repeat(40) }), fetch: gf }), { source: 'gitea:gitea-sandbox', labels: ['devops'], once: { markPosted: () => true } });
    const f = gt.filer!({ labels: ['improve', 'auto'] })!;
    expect(f.fileIn).toBe('Gitea acme/sandbox');
    expect(await f.create({ summary: 'S', description: 'D' })).toEqual({ key: 'acme/sandbox#7', url: 'https://git.example.com/acme/sandbox/issues/7' });
    expect(sent.at(-1)).toMatchObject({ method: 'POST', url: 'https://git.example.com/api/v1/repos/acme/sandbox/issues', body: { title: 'S', body: 'D', labels: [3, 9] } });
    const n = sent.length;
    await expect(gt.filer!({ labels: ['nope'] })!.create({ summary: 'S', description: 'D' })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('no label nope') });
    expect(sent.slice(n).every((x) => x.method === 'GET')).toBe(true);   // nothing filed
  });

  it('Jira: the rule\'s project, issue type and labels; no project, no filer', async () => {
    const sent: { url: string; body?: Record<string, any> }[] = [];
    const jf: FetchLike = async (url, init) => { sent.push({ url, ...(init.body ? { body: JSON.parse(init.body) } : {}) }); return res({ id: '1', key: 'OPS-5' }, 201); };
    const client = new JiraClient({ site: 'https://acme.atlassian.example', auth: async () => 'a@b:t', fetch: jf });
    const jt = jiraTracker(client, { source: 'jira:platform-jira', jql: 'project = PLAT', once: { markPosted: () => true }, issueType: 'Task' });
    const f = jt.filer!({ project: 'OPS', issueType: 'Improvement', labels: ['improve', 'auto filed'] })!;
    expect(f.fileIn).toBe('Jira project OPS');
    expect(await f.create({ summary: 'S', description: 'D' })).toEqual({ key: 'OPS-5', url: 'https://acme.atlassian.example/browse/OPS-5' });
    expect(sent[0]!.body!.fields).toMatchObject({ project: { key: 'OPS' }, issuetype: { name: 'Improvement' }, labels: ['improve', 'auto-filed'] });
    expect(jt.filer!({})!.fileIn).toBe('Jira project PLAT');
    expect(jiraTracker(client, { source: 'jira:x', jql: 'labels = devops', once: { markPosted: () => true } }).filer!({})).toBeUndefined();
  });
});

describe('auto-filing through the outbox (SPEC §7.2)', () => {
  it('by default a ticket waits in To send: a person sends it (their edit is the ticket), a discarded one never comes back, drafts count against perDay', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['acme/sandbox#1', 'acme/sandbox#2']);
    const w = world({ autoFile: { tracker: 'gitea-sandbox', kinds: ['bottleneck'], perDay: 2 }, trackers: [t], drafts: true });
    for (const k of ['approval-wait', 'rework', 'blocker:1']) w.store.upsertFinding(finding({ key: k }));
    const r = await w.auto.run();
    expect(r).toMatchObject({ filed: [], drafted: ['approval-wait', 'rework'], skipped: ['blocker:1'] });
    expect(t.filed).toHaveLength(0);                          // nothing goes out without a person
    const drafts = w.auto.outbox.list({ status: 'draft' });
    expect(drafts.map((d) => [d.kind, d.where.via, d.target])).toEqual([['new-ticket', 'file-ticket', 'gitea'], ['new-ticket', 'file-ticket', 'gitea']]);
    expect(drafts[0]!.text.split('\n')[0]).toBe('[devops-operator] finding approval-wait');
    expect(drafts[0]!.text).toContain('a person of the team read it before it was filed');
    expect(drafts[0]!.text).not.toContain('nobody confirmed');
    expect((await w.auto.run()).drafted).toEqual([]);   // drafted already: no new drafts
    expect(w.store.listOutbox()).toHaveLength(2);
    expect(w.auto.status()).toMatchObject({ today: 2, perDay: 2 });
    // a person edits the title and sends it: the edit is the ticket
    const sent = await w.auto.outbox.send(drafts[0]!.id, 'anna', `Approvals wait too long\n\n${drafts[0]!.text.split('\n').slice(2).join('\n')}`);
    expect(sent).toMatchObject({ status: 'sent', sentBy: 'anna' });
    expect(t.filed[0]!.summary).toBe('Approvals wait too long');
    expect(w.store.getFinding(1)).toMatchObject({ status: 'ticketed', ticket: 'acme/sandbox#1' });
    expect(w.store.getFinding(1)!.ticketBy).toBeUndefined();   // a person sent it
    expect(w.store.auditOf(['outbox.sent'])[0]).toMatchObject({ actor: 'anna', data: { kind: 'new-ticket', auto: false, edited: true } });
    // discarded: never drafted again, not tomorrow either
    w.auto.outbox.discard(drafts[1]!.id, 'anna');
    w.at(T0 + DAY);
    const next = await w.auto.run();
    expect(next.drafted).toEqual(['blocker:1']);
    expect(w.store.listOutbox({ status: 'draft' }).map((d) => d.facts.finding)).toEqual(['blocker:1']);
    expect(t.filed).toHaveLength(1);
  });

  it('spec.outbox.auto: [new-ticket] lets the rule file alone, audited as sent by itself', async () => {
    const t = fake('Gitea', 'gitea-sandbox', ['acme/sandbox#1']);
    const cat = catalogue({ tracker: 'gitea-sandbox', kinds: ['bottleneck'] }, [], { auto: ['new-ticket'] });
    const w = world({ trackers: [t], cat, drafts: true });
    w.store.upsertFinding(finding({ key: 'approval-wait' }));
    expect((await w.auto.run()).filed).toEqual(['acme/sandbox#1']);
    expect(w.store.auditOf(['outbox.sent'])[0]).toMatchObject({ actor: 'auto', data: { kind: 'new-ticket', auto: true } });
    expect(t.filed[0]!.description).toContain('nobody confirmed this draft');
  });
});

