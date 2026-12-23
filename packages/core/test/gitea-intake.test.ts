import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConnectionStore, SqliteStateStore } from '@devops-operator/state';
import { ConnectionService, Daemon, GiteaIssues, Operator, ScriptedModel, giteaTracker, type GiteaHttp, type Runner, type Script, autoOutbox } from '../src/index.js';

const TOKEN = 'b'.repeat(40);
const LOGIN = JSON.stringify({ url: 'https://git.example.com', token: TOKEN });
const API = 'https://git.example.com/api/v1/repos/acme/infra';

/** Gitea as far as the intake uses it: issues with labels, their comments, and the state of an issue. */
function fakeGitea() {
  const g = {
    issues: [
      { number: 7, title: 'Bump the AWS provider in infra', body: 'in dev', user: { login: 'anna' }, labels: [{ name: 'devops' }], state: 'open' },
      { number: 8, title: 'Not for us', body: '', user: { login: 'bob' }, labels: [{ name: 'docs' }], state: 'open' },
      { number: 9, title: 'A pull request', body: '', user: { login: 'bob' }, labels: [{ name: 'devops' }], state: 'open', pull_request: {} },
    ] as Record<string, any>[],
    comments: [] as { id: number; issue: number; body: string; user: string; created_at: string; updated_at: string }[],
    calls: [] as { method: string; path: string; auth: string; redirect?: string }[],
    patches: 0,
    fail: { next: 0, status: 502 },
    dropNextCommentReply: false,
    clock: Date.now(),
  };
  const ok = (json: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (json === undefined ? '' : JSON.stringify(json)) });
  const shown = (c: (typeof g.comments)[number]) => ({ id: c.id, body: c.body, user: { login: c.user }, created_at: c.created_at, updated_at: c.updated_at, issue_url: `${API.replace('/api/v1/repos', '')}/issues/${c.issue}` });
  const f: GiteaHttp = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace('/api/v1', '');
    g.calls.push({ method: init.method, path: `${path}${u.search}`, auth: init.headers.Authorization!, ...(init.redirect ? { redirect: init.redirect } : {}) });
    if (g.fail.next > 0) { g.fail.next--; return ok({ message: 'busy' }, g.fail.status); }
    const page = Number(u.searchParams.get('page') ?? 1);
    const limit = Number(u.searchParams.get('limit') ?? 50);
    const paged = <T>(l: T[]) => l.slice((page - 1) * limit, page * limit);
    if (path === '/repos/acme/infra/issues' && init.method === 'GET') {
      const want = (u.searchParams.get('labels') ?? '').split(',').filter(Boolean);
      const all = g.issues.filter((i) => i.state === 'open' && (!want.length || i.labels.some((l: { name: string }) => want.includes(l.name))));
      return ok(paged(all));
    }
    if (path === '/repos/acme/infra/issues/comments') {
      const since = Date.parse(u.searchParams.get('since')!);
      return ok(paged(g.comments.filter((c) => Date.parse(c.updated_at) >= since)).map(shown));
    }
    const m = /^\/repos\/acme\/infra\/issues\/(\d+)(\/comments)?$/.exec(path);
    const issue = m ? g.issues.find((i) => i.number === Number(m[1])) : undefined;
    if (!issue) return ok({ message: 'not found' }, 404);
    if (m![2] && init.method === 'GET') return ok(paged(g.comments.filter((c) => c.issue === issue.number)).map(shown));
    if (m![2] && init.method === 'POST') {
      const at = new Date(g.clock += 1000).toISOString();
      g.comments.push({ id: g.comments.length + 100, issue: issue.number, body: JSON.parse(init.body!).body, user: 'devops-bot', created_at: at, updated_at: at });
      if (g.dropNextCommentReply) { g.dropNextCommentReply = false; throw new Error('socket hang up'); }
      return ok({ id: g.comments.length + 99 }, 201);
    }
    if (init.method === 'GET') return ok(issue);
    if (init.method === 'PATCH') { g.patches++; issue.state = JSON.parse(init.body!).state; return ok(issue, 201); }
    return ok({ message: 'unexpected' }, 405);
  };
  const said = (issue: number, user: string, body: string, edited = false) => {
    const at = new Date(g.clock += 1000).toISOString();
    g.comments.push({ id: g.comments.length + 100, issue, body, user, created_at: at, updated_at: edited ? new Date(g.clock + 5000).toISOString() : at });
  };
  return { g, f, said };
}

const client = (f: GiteaHttp, sleeps: number[] = []) => new GiteaIssues({ repository: 'acme/infra', auth: async () => LOGIN, fetch: f, sleep: async (ms) => { sleeps.push(ms); } });

describe('Gitea intake', () => {
  it('takes open labelled issues, never pull requests or other labels, with the token of the connection', async () => {
    const { g, f } = fakeGitea();
    for (let n = 10; n < 60; n++) g.issues.push({ number: n, title: `t${n}`, body: '', user: { login: 'anna' }, labels: [{ name: 'devops' }], state: 'open' });
    const got = await client(f).search(['devops']);
    expect(got[0]).toEqual({ key: 'acme/infra#7', title: 'Bump the AWS provider in infra', body: 'in dev', requester: 'anna' });
    expect(got.map((x) => x.key)).not.toContain('acme/infra#8');
    expect(got.map((x) => x.key)).not.toContain('acme/infra#9');
    expect(got).toHaveLength(51);                         // every page
    expect(g.calls.filter((c) => c.path.startsWith('/repos/acme/infra/issues?'))).toHaveLength(2);
    expect(g.calls[0]).toMatchObject({ auth: `token ${TOKEN}`, redirect: 'manual' });
    expect(g.calls[0]!.path).toContain('type=issues');
    expect(g.calls[0]!.path).toContain('state=open');
    await expect(client(f).search([])).rejects.toThrow(/needs labels/);
    // a label Gitea does not know is dropped from its filter: the answer is checked again
    g.issues[1]!.labels = [];
    expect((await client(f).search(['nonexistent'])).length).toBe(0);
  });

  it('posts a comment once, also when the answer to the first post was lost', async () => {
    const { g, f } = fakeGitea();
    const c = client(f);
    g.dropNextCommentReply = true;
    await expect(c.comment('acme/infra#7', 'acme/infra#7:report:5', 'done')).rejects.toThrow(/hang up/);
    expect(await c.comment('acme/infra#7', 'acme/infra#7:report:5', 'done')).toBe('already');
    expect(await c.comment('acme/infra#7', 'acme/infra#7:report:55', 'again')).toBe('posted');
    expect(g.comments).toHaveLength(2);
    expect(g.comments[0]!.body).toMatch(/^done\n\n<!-- devops-operator once=acme\/infra#7:report:5 -->$/);
    await expect(c.comment('other/repo#7', 'k', 'x')).rejects.toThrow(/not an issue of acme\/infra/);
  });

  it('reads people\'s comments both ways: all of them at first, then one question for the repository; never its own', async () => {
    const { g, f, said } = fakeGitea();
    const c = client(f);
    said(7, 'anna', 'use the eu-west-1 account');
    await c.comment('acme/infra#7', 'k1', 'Before I start, I need a few answers');
    said(8, 'bob', 'not ours');
    const first = await c.commentsSince(['acme/infra#7'], 0);
    expect(first.map((x) => [x.key, x.author, x.text])).toEqual([['acme/infra#7', 'anna', 'use the eu-west-1 account']]);
    expect(g.calls.at(-1)!.path).toContain('/issues/7/comments');

    const since = g.clock;
    said(7, 'anna', 'and dev only', true);
    g.calls.length = 0;
    const next = await c.commentsSince(['acme/infra#7', 'other/repo#1', 'PLAT-1'], since);
    expect(next).toMatchObject([{ key: 'acme/infra#7', author: 'anna', text: 'and dev only', edited: expect.any(Number) }]);
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]!.path).toMatch(/^\/repos\/acme\/infra\/issues\/comments\?since=/);
    expect(await c.commentsSince(['PLAT-1'], since)).toEqual([]);
  });

  it('closes the issue when done, once; Gitea knows only open and closed', async () => {
    const { g, f } = fakeGitea();
    const t = giteaTracker(client(f), { source: 'gitea:issues', labels: ['devops'], once: { markPosted: () => true } });
    expect(t.doneStatus).toBe('closed');
    expect(await t.transition('acme/infra#7', 'Closed')).toBe('moved');
    expect(await t.transition('acme/infra#7', 'closed')).toBe('already');
    expect(g.patches).toBe(1);
    expect(g.issues[0]!.state).toBe('closed');
    await expect(t.transition('acme/infra#7', 'Done')).rejects.toThrow(/open or closed/);
  });

  it('waits when throttled; a 5xx on a write is not retried, on a read it is; a redirect is refused', async () => {
    const { g, f } = fakeGitea();
    const sleeps: number[] = [];
    g.fail = { next: 1, status: 429 };
    expect(await client(f, sleeps).search(['devops'])).toHaveLength(1);
    expect(sleeps).toEqual([1000]);
    g.fail = { next: 1, status: 502 };
    expect(await client(f).transition('acme/infra#7', 'closed')).toBe('moved');
    g.fail = { next: 5, status: 502 };
    await expect(client(f).request('POST', '/repos/acme/infra/issues/7/comments', { body: 'z' })).rejects.toThrow(/502/);
    expect(g.fail.next).toBe(4);
    g.fail = { next: 1, status: 301 };
    await expect(client(f).search(['devops'])).rejects.toThrow(/redirect/);
    g.fail = { next: 1, status: 401 };
    const e = await client(f).search(['devops']).catch((x: Error) => x.message);
    expect(e).toContain('token was refused');
    expect(e).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------- the whole way, through the daemon and a stored connection

function catalogue(intake: string, cred = '  repositories: [acme/*]\n') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-gitea-intake-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  writeFileSync(join(dir, 'gitea-intake.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-intake, workspace: acme }
spec:
  type: gitea-token
  source: { store: gitea-write }
${cred}---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: issues, workspace: acme }
spec:
${intake}`);
  return loadCatalogue(dir);
}
const INTAKE = '  type: gitea\n  credential: gitea-intake\n  repository: acme/infra\n  labels: [devops]\n  coordinator: coordinator\n';

const script: Script = {
  structured: {
    triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'dev', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'dev' }, { name: 'change', value: 'bump aws provider' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert the PR' }),
    report: () => ({ outcome: 'done', summary: 'Provider bumped to 5.80 and applied in dev.', links: [] }),
  },
  agent: (req) => ({ calls: [], text: req.role === 'verify' ? 'PASS\nplan shows no changes' : 'ok' }),
};
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

describe('Gitea intake through the daemon', () => {
  it('needs a repository and labels; the repository must be in the credential\'s list; done is closed or open', () => {
    const errs = (intake: string, cred?: string) => catalogue(intake, cred).invalid.flatMap((e) => e.errors).join('\n');
    expect(errs(INTAKE)).toBe('');
    expect(errs(INTAKE.replace('  repository: acme/infra\n', ''))).toContain('spec.repository');
    expect(errs(INTAKE.replace('  labels: [devops]\n', ''))).toContain('spec.labels');
    expect(errs(INTAKE, '  repositories: [other/infra]\n')).toContain('not in the repositories of credential gitea-intake');
    expect(errs(`${INTAKE}  doneStatus: Done\n`)).toContain('open or closed');
    expect(errs(INTAKE.replace('repository: acme/infra', 'repository: "acme infra"'))).not.toBe('');
  });

  it('a labelled issue is taken once, answered on the issue, and closed when done', async () => {
    const { g, f, said } = fakeGitea();
    // the example playbook works with GitHub tools: a Gitea ticket gets it only because the intake pins it
    const cat = catalogue(`${INTAKE}  playbooks: [p6-terraform-change]\n`);
    const store = new SqliteStateStore(':memory:');
    const key = randomBytes(32);
    const cs = new ConnectionService({ connections: new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key), store, workspace: 'acme', catalogue: () => cat });
    const trackers = () => cs.trackers(f);
    expect(trackers().filter((t) => t.enabled!())).toEqual([]);          // no connection yet: not polled
    cs.save({ name: 'gitea-write', provider: 'gitea', fields: { url: 'https://git.example.com', token: TOKEN } }, 'platform-lead');
    expect(trackers().filter((t) => t.enabled!()).map((t) => t.source)).toEqual(['gitea:issues']);
    expect(cs.intakes().find((i) => i.name === 'issues')).toMatchObject({ type: 'gitea', connected: true, note: 'connection gitea-write' });

    const operator = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'core-1' });
    const daemon = new Daemon({ operator, store, trackers, outbox: autoOutbox(store) });
    const t1 = await daemon.tick();
    expect(t1.errors).toEqual([]);
    expect(t1.picked).toEqual(['acme/infra#7']);
    expect(t1.ran).toEqual({ 'acme/infra#7': 'AwaitingApproval' });
    expect(g.comments.map((c) => c.body)).toEqual([expect.stringContaining('go-ahead')]);
    expect((await daemon.tick()).posted).toEqual([]);                    // no second pickup, no second comment

    said(7, 'anna', 'fine by me');
    const t2 = await daemon.tick();
    expect(t2.heard).toEqual(['acme/infra#7']);                           // a person's comment is heard, our own is not

    operator.approve('acme/infra#7', 'apply', 'platform-lead', 'approved');
    const t3 = await daemon.tick();
    expect(t3.errors).toEqual([]);
    expect(t3.ran).toEqual({ 'acme/infra#7': 'Done' });
    expect(g.comments.at(-1)!.body).toContain('Provider bumped to 5.80');
    expect(g.issues[0]!.state).toBe('closed');
    expect(g.patches).toBe(1);
    expect(g.calls.every((c) => c.auth === `token ${TOKEN}`)).toBe(true);
    expect(JSON.stringify(store.auditRows(1, 1000))).not.toContain(TOKEN);
  });

  it('closing the issue or removing its label stops the task; a short poll alone never does', async () => {
    const { g, f } = fakeGitea();
    g.issues.push({ number: 10, title: 'Second change', body: 'in dev', user: { login: 'anna' }, labels: [{ name: 'devops' }], state: 'open' });
    const cat = catalogue(`${INTAKE}  playbooks: [p6-terraform-change]\n`);
    const store = new SqliteStateStore(':memory:');
    const key = randomBytes(32);
    const cs = new ConnectionService({ connections: new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key), store, workspace: 'acme', catalogue: () => cat });
    cs.save({ name: 'gitea-write', provider: 'gitea', fields: { url: 'https://git.example.com', token: TOKEN } }, 'platform-lead');
    let now = Date.now();
    const operator = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'core-1' });
    const daemon = new Daemon({ operator, store, trackers: () => cs.trackers(f), outbox: autoOutbox(store), now: () => now });
    const t1 = await daemon.tick();
    expect(t1.picked.sort()).toEqual(['acme/infra#10', 'acme/infra#7']);
    expect(store.getTask('acme/infra#7')!.state).toBe('AwaitingApproval');
    // a poll that comes back short (a hiccup): each missing ticket is asked about by itself; still open + labelled: kept
    const tracker = cs.trackers(f)[0]!;
    expect(await daemon.letGo(tracker, [])).toEqual([]);
    expect(store.getTask('acme/infra#7')!.state).toBe('AwaitingApproval');
    expect(g.calls.filter((c) => c.method === 'GET' && /\/issues\/(7|10)$/.test(c.path))).toHaveLength(2);
    // closed by a person: stopped with the reason; the label removed from the other: stopped too
    g.issues[0]!.state = 'closed';
    g.issues[0]!.closed_by = { login: 'anna' };
    g.issues[3]!.labels = [{ name: 'docs' }];
    now += 6 * 60_000;
    const t2 = await daemon.tick();
    expect(t2.errors).toEqual([]);
    expect(t2.stopped!.sort()).toEqual(['acme/infra#10', 'acme/infra#7']);
    expect(store.getTask('acme/infra#7')!.state).toBe('Failed');
    expect(store.auditOf(['task.stopped'], { task: 'acme/infra#7' })[0]).toMatchObject({ actor: 'gitea:issues', data: { reason: 'the issue was closed by anna' } });
    expect(store.auditOf(['task.stopped'], { task: 'acme/infra#10' })[0]).toMatchObject({ data: { reason: "the issue lost the intake's label" } });
    expect(g.patches).toBe(0);                                            // a stopped task never touches the issue
  });
});
