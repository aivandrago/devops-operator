import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Daemon, JiraClient, JiraPoster, Operator, ScriptedModel, type FetchLike, type Runner, type Script, autoOutbox } from '../src/index.js';

function autoCatalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  return loadCatalogue(dir);
}
const script: Script = {
  structured: {
    triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'dev', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'dev' }, { name: 'change', value: 'bump aws provider' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert the PR' }),
    report: () => ({ outcome: 'done', summary: 'Provider bumped to 5.80 and applied in dev.', links: ['https://github.com/acme/infra/pull/42'] }),
  },
  agent: (req) => ({ calls: [], text: req.role === 'verify' ? 'PASS\nplan shows no changes' : 'ok' }),
};
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

/** A Jira with one labelled ticket. `dropNextCommentReply`: the comment is stored, then the connection breaks. */
function fakeJira() {
  const j = {
    status: 'To Do',
    comments: [] as { text: string; once?: string }[],
    transitions: 0,
    searches: 0,
    dropNextCommentReply: false,
  };
  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => (json === undefined ? '' : JSON.stringify(json)) });
    const p = u.pathname;
    if (p === '/rest/api/3/search/jql') {
      j.searches++;
      return ok({ issues: [{ key: 'PLAT-1', fields: { summary: 'Bump the AWS provider in infra', description: null, reporter: { accountId: 'acc-1' }, labels: ['devops-operator'] } }], isLast: true });
    }
    if (p === '/rest/api/3/issue/PLAT-1/comment' && init.method === 'GET') {
      return ok({ comments: j.comments.map((c) => ({ properties: c.once ? [{ key: 'devops-operator', value: { once: c.once } }] : [] })), total: j.comments.length });
    }
    if (p === '/rest/api/3/issue/PLAT-1/comment') {
      const text = JSON.stringify(body.body);
      j.comments.push({ text, once: body.properties?.[0]?.value?.once });
      if (j.dropNextCommentReply) { j.dropNextCommentReply = false; throw new Error('socket hang up'); }
      return ok({ id: String(j.comments.length) }, 201);
    }
    if (p === '/rest/api/3/issue/PLAT-1') return ok({ fields: { status: { name: j.status } } });
    if (p === '/rest/api/3/issue/PLAT-1/transitions' && init.method === 'GET') return ok({ transitions: [{ id: '31', name: 'Done', to: { name: 'Done' } }] });
    if (p === '/rest/api/3/issue/PLAT-1/transitions') { j.transitions++; j.status = 'Done'; return ok(undefined, 204); }
    return ok({ errorMessages: ['not found'] }, 404);
  };
  return { j, f };
}

function core(db: string, f: FetchLike) {
  const store = new SqliteStateStore(db);
  const operator = new Operator({ store, catalogue: autoCatalogue(), model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'core-1' });
  const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'bot@acme.example:tok', fetch: f, sleep: async () => {} });
  const daemon = new Daemon({ operator, store, outbox: autoOutbox(store), jira: { client, poster: new JiraPoster(client, store), jql: 'labels = devops-operator', source: 'jira:platform-jira', doneStatus: 'Done' } });
  return { store, operator, daemon };
}

describe('licence read-only', () => {
  it('a paused daemon picks nothing up and says why once', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'dop-daemon-')), 'state.db');
    const { j, f } = fakeJira();
    const store = new SqliteStateStore(db);
    const operator = new Operator({ store, catalogue: autoCatalogue(), model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'core-1' });
    const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'bot@acme.example:tok', fetch: f, sleep: async () => {} });
    const said: string[] = [];
    let paused: string | undefined = 'read-only: the trial ended on 2027-01-31';
    const daemon = new Daemon({ operator, store, log: (m: string) => said.push(m), paused: () => paused, jira: { client, poster: new JiraPoster(client, store), jql: 'labels = devops-operator', source: 'jira:platform-jira', doneStatus: 'Done' } });
    expect((await daemon.tick()).picked).toEqual([]);
    await daemon.tick();
    expect(said.filter((m) => m.includes('no new work'))).toHaveLength(1);
    expect(j.comments).toHaveLength(0);
    paused = undefined;
    expect((await daemon.tick()).picked).toEqual(['PLAT-1']);
    store.close();
  });
});

describe('M4 acceptance', () => {
  it('a labelled Jira ticket is picked up once and answered once, even across restarts', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'dop-daemon-')), 'state.db');
    const { j, f } = fakeJira();

    // 1. picked up; the plan runs to the W1 apply step, which needs a person
    let c = core(db, f);
    const t1 = await c.daemon.tick();
    expect(t1.picked).toEqual(['PLAT-1']);
    expect(t1.ran).toEqual({ 'PLAT-1': 'AwaitingApproval' });
    expect(j.comments).toHaveLength(1);
    expect(j.comments[0]!.text).toContain('waiting for a go-ahead from platform lead');
    expect((await c.daemon.tick()).posted).toEqual([]); // nothing new: no second pickup, no second comment

    // 2. approved; the task finishes, the report goes out, but the connection breaks right after Jira stored it
    c.operator.approve('PLAT-1', 'apply', 'platform-lead', 'approved');
    j.dropNextCommentReply = true;
    const t2 = await c.daemon.tick();
    expect(t2.ran).toEqual({ 'PLAT-1': 'Done' });
    expect(t2.errors.join()).toContain('socket hang up');
    expect(j.comments).toHaveLength(2);
    c.store.close();

    // 3. restart: the outbox is read from the audit again; the report is found on the ticket by its once key
    c = core(db, f);
    await c.operator.resumeAll();
    const t3 = await c.daemon.tick();
    expect(t3.picked).toEqual([]);
    expect(t3.ran).toEqual({});
    expect(t3.errors).toEqual([]);
    expect(j.comments).toHaveLength(2);
    expect(j.comments[1]!.text).toContain('Provider bumped to 5.80');
    expect(j.transitions).toBe(1);
    expect(j.status).toBe('Done');

    // 4. and again: nothing at all
    c.store.close();
    c = core(db, f);
    const t4 = await c.daemon.tick();
    expect(t4).toEqual({ picked: [], ran: {}, posted: [], errors: [] });
    expect(j.comments.map((x) => x.once)).toEqual([expect.stringMatching(/^PLAT-1:approval\.requested:\d+$/), expect.stringMatching(/^PLAT-1:report:\d+$/)]);
    expect(c.store.verifyAudit().ok).toBe(true);
    c.store.close();
  }, 20_000); // file-backed SQLite and three restarts: slow on a busy CI runner

  it('a 5xx on a write is not retried (it may have happened); on a read it is', async () => {
    let posts = 0;
    let reads = 0;
    const f: FetchLike = async (url, init) => {
      if (init.method === 'POST' && url.includes('/comment')) posts++;
      else reads++;
      return { status: 502, headers: { get: () => null }, text: async () => '' };
    };
    const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'a:b', fetch: f, sleep: async () => {}, maxRetries: 2 });
    await expect(client.request('POST', '/rest/api/3/issue/PLAT-1/comment', {})).rejects.toThrow(/502/);
    await expect(client.request('GET', '/rest/api/3/issue/PLAT-1')).rejects.toThrow(/502/);
    expect(posts).toBe(1);
    expect(reads).toBe(3);
  });
});
