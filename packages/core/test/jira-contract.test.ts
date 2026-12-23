/**
 * Contract with Jira Cloud REST v3 (developer.atlassian.com): exact paths, methods, headers and bodies, with answers in
 * the shape Jira documents. The service itself is only reached by the scripts in docs/integration-tests.md.
 */
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { JiraClient, JiraError, JiraPoster, type FetchLike } from '../src/index.js';

const SITE = 'https://example.atlassian.net';
const AUTH = 'bot@example.com:AT\x41TT3xFfGF0contracttoken';
const BASIC = `Basic ${Buffer.from(AUTH).toString('base64')}`;
const READ = { Authorization: BASIC, Accept: 'application/json' };
const WRITE = { ...READ, 'Content-Type': 'application/json' };

interface Call { method: string; url: string; headers: Record<string, string>; body?: unknown; hasBody: boolean }
type Answer = { status?: number; headers?: Record<string, string>; json?: unknown };

/** Jira as a queue of answers; every request is recorded as sent. */
function jira(answers: Answer[]) {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, headers: init.headers, hasBody: 'body' in init, ...(init.body !== undefined ? { body: JSON.parse(init.body) } : {}) });
    const a = answers.shift() ?? { status: 599, json: { errorMessages: ['no answer scripted'] } };
    const h = a.headers ?? {};
    return { status: a.status ?? 200, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => (a.json === undefined ? '' : JSON.stringify(a.json)) };
  };
  const slept: number[] = [];
  const client = new JiraClient({ site: SITE, auth: async () => AUTH, fetch: f, sleep: async (ms) => { slept.push(ms); } });
  return { client, calls, slept };
}
const adf = (t: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
const issue = (key: string, summary: string) => ({
  expand: 'operations', id: `100${key.split('-')[1]}`, self: `${SITE}/rest/api/3/issue/100${key.split('-')[1]}`, key,
  fields: { summary, description: adf(`please ${summary}`), reporter: { accountId: '5b10a2844c20165700ede21g', displayName: 'Requester', active: true }, status: { name: 'To Do', id: '10000', statusCategory: { key: 'new' } }, updated: '2026-12-04T09:30:00.000+0000', labels: ['devops-operator'] },
});

describe('headers', () => {
  it('basic auth of e-mail:token, Accept JSON; Content-Type and a body only on writes', async () => {
    const j = jira([{ json: { id: '10001', key: 'PLAT-1', fields: { status: { name: 'Done' } } } }]);
    await new JiraPoster(j.client, new SqliteStateStore(':memory:')).transition('PLAT-1', 'done');
    expect(j.calls).toEqual([{ method: 'GET', url: `${SITE}/rest/api/3/issue/PLAT-1?fields=status`, headers: READ, hasBody: false }]);
  });
});

describe('POST /rest/api/3/search/jql (enhanced search)', () => {
  it('the documented body; follows nextPageToken until isLast; maps the fields', async () => {
    const j = jira([
      { json: { issues: [issue('PLAT-1', 'bump terraform')], nextPageToken: 'CAEaAggD', isLast: false } },
      { json: { issues: [issue('PLAT-2', 'rotate certs')], isLast: true } },
    ]);
    const got = await j.client.search('project = PLAT AND labels = devops-operator', 50);
    const body = { jql: 'project = PLAT AND labels = devops-operator', maxResults: 50, fields: ['summary', 'description', 'reporter', 'status', 'updated', 'labels'] };
    expect(j.calls).toEqual([
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, headers: WRITE, hasBody: true, body },
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, headers: WRITE, hasBody: true, body: { ...body, nextPageToken: 'CAEaAggD' } },
    ]);
    expect(got).toEqual([
      { key: 'PLAT-1', summary: 'bump terraform', description: 'please bump terraform', reporter: '5b10a2844c20165700ede21g', status: 'To Do', updated: '2026-12-04T09:30:00.000+0000', labels: ['devops-operator'] },
      { key: 'PLAT-2', summary: 'rotate certs', description: 'please rotate certs', reporter: '5b10a2844c20165700ede21g', status: 'To Do', updated: '2026-12-04T09:30:00.000+0000', labels: ['devops-operator'] },
    ]);
  });

  it('a page without isLast and without nextPageToken is the last; a null description is empty', async () => {
    const j = jira([{ json: { issues: [{ id: '1', key: 'PLAT-3', fields: { summary: 's', description: null, labels: [] } }] } }]);
    expect(await j.client.search('x')).toEqual([{ key: 'PLAT-3', summary: 's', description: '', labels: [] }]);
    expect(j.calls).toHaveLength(1);
  });
});

describe('POST /rest/api/3/issue', () => {
  it('fields with project key, issue type name, ADF description, labels without spaces; key and browse link from the 201', async () => {
    const j = jira([{ status: 201, json: { id: '10050', key: 'PLAT-50', self: `${SITE}/rest/api/3/issue/10050` } }]);
    expect(await j.client.createIssue('PLAT', 'Task', 'x'.repeat(300), 'first\n\nsecond', ['devops found'])).toEqual({ key: 'PLAT-50', url: `${SITE}/browse/PLAT-50` });
    expect(j.calls).toEqual([{
      method: 'POST', url: `${SITE}/rest/api/3/issue`, headers: WRITE, hasBody: true,
      body: { fields: { project: { key: 'PLAT' }, issuetype: { name: 'Task' }, summary: 'x'.repeat(254), labels: ['devops-found'], description: {
        type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
      } } },
    }]);
  });

  it('a server error on create is not retried: the issue may exist', async () => {
    const j = jira([{ status: 503, json: { errorMessages: ['Service Unavailable'] } }]);
    const e = await j.client.createIssue('PLAT', 'Task', 's', 'd').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(JiraError);
    expect((e as JiraError).status).toBe(503);
    expect(j.calls).toHaveLength(1);
  });
});

describe('comments', () => {
  it('looks for its once key in the comment properties (paged by startAt/total), then posts ADF with the property', async () => {
    const page = (startAt: number, comments: unknown[], total: number) => ({ json: { startAt, maxResults: 100, total, comments } });
    const other = (id: string) => ({ id, self: `${SITE}/rest/api/3/issue/10001/comment/${id}`, author: { accountId: 'acc-requester', displayName: 'Requester' }, body: adf('hi'), created: '2026-12-04T09:00:00.000+0000', updated: '2026-12-04T09:00:00.000+0000', properties: [] });
    const j = jira([page(0, [other('1'), other('2')], 3), page(2, [other('3')], 3), { status: 201, json: { id: '4', body: adf('Done.') } }]);
    expect(await new JiraPoster(j.client, new SqliteStateStore(':memory:')).comment('PLAT-1', 'PLAT-1:report:v1', 'Done.')).toBe('posted');
    expect(j.calls).toEqual([
      { method: 'GET', url: `${SITE}/rest/api/3/issue/PLAT-1/comment?expand=properties&startAt=0&maxResults=100`, headers: READ, hasBody: false },
      { method: 'GET', url: `${SITE}/rest/api/3/issue/PLAT-1/comment?expand=properties&startAt=2&maxResults=100`, headers: READ, hasBody: false },
      { method: 'POST', url: `${SITE}/rest/api/3/issue/PLAT-1/comment`, headers: WRITE, hasBody: true, body: { body: adf('Done.'), properties: [{ key: 'devops-operator', value: { once: 'PLAT-1:report:v1' } }] } },
    ]);
  });

  it('reads new comments: one search for what changed, the comments of those, newest first; skips its own and a deleted issue', async () => {
    const now = Date.UTC(2026, 11, 4, 10, 0);
    const since = now - 5 * 60_000;
    const j = jira([
      { json: { issues: [issue('PLAT-1', 'a'), issue('PLAT-9', 'gone')], isLast: true } },
      { json: { startAt: 0, maxResults: 50, total: 2, comments: [
        { id: '11', author: { accountId: 'acc-requester', displayName: 'Requester' }, body: adf('any news?'), created: '2026-12-04T09:58:00.000+0000', updated: '2026-12-04T09:59:00.000+0000' },
        { id: '10', author: { accountId: 'acc-bot', displayName: 'DevOps bot' }, body: adf('Plan v1'), created: '2026-12-04T09:57:00.000+0000', updated: '2026-12-04T09:57:00.000+0000', properties: [{ key: 'devops-operator', value: { once: 'PLAT-1:plan:v1' } }] },
      ] } },
      { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} } },
    ]);
    const got = await j.client.commentsSince(['PLAT-1', 'PLAT-9', 'not a key'], since, now);
    expect(got).toEqual([{ key: 'PLAT-1', id: '11', author: 'Requester', text: 'any news?', at: Date.parse('2026-12-04T09:58:00.000+0000'), edited: Date.parse('2026-12-04T09:59:00.000+0000') }]);
    expect(j.calls.map((c) => [c.method, c.url.slice(SITE.length), c.body])).toEqual([
      ['POST', '/rest/api/3/search/jql', { jql: 'key in (PLAT-1, PLAT-9) AND updated >= -6m', maxResults: 50, fields: ['summary', 'description', 'reporter', 'status', 'updated', 'labels'] }],
      ['GET', '/rest/api/3/issue/PLAT-1/comment?orderBy=-created&maxResults=50&expand=properties', undefined],
      ['GET', '/rest/api/3/issue/PLAT-9/comment?orderBy=-created&maxResults=50&expand=properties', undefined],
    ]);
  });

  it('a 400 from the search (a key that no longer exists) reads every issue by itself', async () => {
    const j = jira([
      { status: 400, json: { errorMessages: ["An issue with key 'PLAT-9' does not exist for field 'key'."], errors: {} } },
      { json: { startAt: 0, maxResults: 50, total: 0, comments: [] } },
    ]);
    expect(await j.client.commentsSince(['PLAT-1'], 1, Date.UTC(2026, 11, 4))).toEqual([]);
    expect(j.calls.map((c) => c.url.slice(SITE.length))).toEqual(['/rest/api/3/search/jql', '/rest/api/3/issue/PLAT-1/comment?orderBy=-created&maxResults=50&expand=properties']);
  });
});

describe('transitions and worklog', () => {
  it('GET the status, GET /transitions, POST the transition id (204, empty body)', async () => {
    const j = jira([
      { json: { id: '10001', key: 'PLAT-1', fields: { status: { self: `${SITE}/rest/api/3/status/1`, name: 'To Do', id: '1' } } } },
      { json: { expand: 'transitions', transitions: [{ id: '21', name: 'Start work', to: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } }, hasScreen: false }, { id: '31', name: 'Close', to: { id: '10001', name: 'Done' } }] } },
      { status: 204 },
    ]);
    expect(await new JiraPoster(j.client, new SqliteStateStore(':memory:')).transition('PLAT-1', 'done')).toBe('moved');
    expect(j.calls).toEqual([
      { method: 'GET', url: `${SITE}/rest/api/3/issue/PLAT-1?fields=status`, headers: READ, hasBody: false },
      { method: 'GET', url: `${SITE}/rest/api/3/issue/PLAT-1/transitions`, headers: READ, hasBody: false },
      { method: 'POST', url: `${SITE}/rest/api/3/issue/PLAT-1/transitions`, headers: WRITE, hasBody: true, body: { transition: { id: '31' } } },
    ]);
  });

  it('worklog: POST with notifyUsers=false, whole minutes, Jira\'s date format, ADF comment', async () => {
    const j = jira([{ status: 201, json: { id: '100028', timeSpentSeconds: 180 } }]);
    await new JiraPoster(j.client, new SqliteStateStore(':memory:')).worklog('PLAT-1', 'k', 125, 'plan and PR', new Date(Date.UTC(2026, 11, 4, 9, 30)));
    expect(j.calls).toEqual([{ method: 'POST', url: `${SITE}/rest/api/3/issue/PLAT-1/worklog?notifyUsers=false`, headers: WRITE, hasBody: true, body: { timeSpentSeconds: 180, started: '2026-12-04T09:30:00.000+0000', comment: adf('plan and PR') } }]);
  });
});

describe('errors', () => {
  it('401, 403, 404: Jira\'s errorMessages and errors, the status, never the token, the request body or the query', async () => {
    const cases: [number, unknown, string][] = [
      [401, { errorMessages: ['Client must be authenticated to access this resource.'], errors: {} }, '401 Client must be authenticated to access this resource.'],
      [403, { errorMessages: [], errors: { comment: 'You do not have the permission to comment on this issue.' } }, '403 You do not have the permission to comment on this issue.'],
      [404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} }, '404 Issue does not exist or you do not have permission to see it.'],
    ];
    for (const [status, json, msg] of cases) {
      const j = jira([{ status, json }]);
      const e = await j.client.request('POST', '/rest/api/3/issue/PLAT-1/comment?secretish=1', { body: 'private words' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(JiraError);
      expect((e as JiraError).status).toBe(status);
      expect((e as JiraError).message).toBe(`Jira POST /rest/api/3/issue/PLAT-1/comment: ${msg}`);
      for (const leak of ['ATATT', Buffer.from(AUTH).toString('base64'), 'private words', 'secretish']) expect((e as JiraError).message).not.toContain(leak);
      expect(j.calls).toHaveLength(1);
    }
  });

  it('429 is retried for writes too, after Retry-After (at most 300 s); without it 1, 2, 4 s', async () => {
    const j = jira([{ status: 429, headers: { 'retry-after': '7' } }, { status: 429, headers: { 'retry-after': '3600' } }, { status: 429 }, { status: 201, json: { id: '1' } }]);
    await j.client.request('POST', '/rest/api/3/issue/PLAT-1/comment', { body: adf('x') });
    expect(j.slept).toEqual([7000, 300_000, 4000]);
    expect(j.calls).toHaveLength(4);
    expect(new Set(j.calls.map((c) => JSON.stringify(c.body))).size).toBe(1);
  });

  it('5xx: reads and searches are retried, writes are not; after maxRetries the error stands', async () => {
    let j = jira([{ status: 502 }, { json: { id: '1', key: 'PLAT-1', fields: { status: { name: 'Done' } } } }]);
    expect(await new JiraPoster(j.client, new SqliteStateStore(':memory:')).transition('PLAT-1', 'Done')).toBe('already');
    expect(j.slept).toEqual([1000]);

    j = jira([{ status: 503 }, { json: { issues: [], isLast: true } }]);
    expect(await j.client.search('x')).toEqual([]);
    expect(j.calls).toHaveLength(2);

    j = jira([{ status: 502 }]);
    await expect(j.client.request('POST', '/rest/api/3/issue/PLAT-1/transitions', { transition: { id: '1' } })).rejects.toMatchObject({ status: 502 });
    expect(j.calls).toHaveLength(1);

    j = jira(Array.from({ length: 5 }, () => ({ status: 500 })));
    await expect(j.client.request('GET', '/rest/api/3/myself')).rejects.toMatchObject({ status: 500 });
    expect(j.calls).toHaveLength(5);
  });

  it('a key with characters outside the path is encoded', async () => {
    const j = jira([{ status: 404, json: { errorMessages: ['nope'] } }]);
    await new JiraPoster(j.client, new SqliteStateStore(':memory:')).transition('PLAT 1/../x', 'Done').catch(() => undefined);
    expect(j.calls[0]!.url).toBe(`${SITE}/rest/api/3/issue/PLAT%201%2F..%2Fx?fields=status`);
  });
});
