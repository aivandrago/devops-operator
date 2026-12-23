/**
 * Contract with Linear's GraphQL API (linear.app/developers): one endpoint, the key in the Authorization header
 * (a personal key as it is, an OAuth token as Bearer), `{ query, variables }` as JSON, errors in `errors[]` with
 * `extensions.code`. Answers have the documented shape. The service itself is only reached by the scripts in
 * docs/integration-tests.md.
 */
import { describe, expect, it } from 'vitest';
import { LinearClient, LinearError, commentId, type FetchLike } from '../src/index.js';

const ENDPOINT = 'https://api.linear.app/graphql';
const KEY = 'lin\x5fapi_contractkey0000000000000000000000';

interface Call { url: string; method: string; headers: Record<string, string>; query: string; variables: Record<string, unknown> }
type Answer = { status?: number; headers?: Record<string, string>; json?: unknown; raw?: string };

function linear(answers: Answer[], key = KEY) {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    const b = JSON.parse(init.body!) as { query: string; variables: Record<string, unknown> };
    expect(Object.keys(b).sort()).toEqual(['query', 'variables']);
    calls.push({ url, method: init.method, headers: init.headers, query: b.query, variables: b.variables });
    const a = answers.shift() ?? { status: 599, raw: 'no answer scripted' };
    const h = a.headers ?? {};
    return { status: a.status ?? 200, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => a.raw ?? JSON.stringify(a.json) };
  };
  const slept: number[] = [];
  const client = new LinearClient({ auth: async () => `${key}\n`, fetch: f, sleep: async (ms) => { slept.push(ms); } });
  return { client, calls, slept };
}
/** The operation name: what the fake answers by, and what Linear logs. */
const op = (q: string) => /^\s*(query|mutation)\s+(\w+)/.exec(q)?.slice(1, 3).join(' ');

describe('the request', () => {
  it('POST to the one endpoint; a personal key as it is, trimmed; JSON in and out', async () => {
    const l = linear([{ json: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }]);
    await l.client.search({ teams: ['ENG'] });
    expect(l.calls[0]).toMatchObject({ url: ENDPOINT, method: 'POST', headers: { Authorization: KEY, 'Content-Type': 'application/json', Accept: 'application/json' } });
  });

  it('an OAuth access token goes as Bearer', async () => {
    const l = linear([{ json: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } }], 'oauth-access-token-0001');
    await l.client.search({ teams: ['ENG'] });
    expect(l.calls[0]!.headers.Authorization).toBe('Bearer oauth-access-token-0001');
  });

  it('every operation is named, and its variables are declared', async () => {
    const l = linear([
      { json: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } },
      { json: { data: { comment: { id: 'x' } } } },
    ]);
    await l.client.search({ labels: ['devops'] });
    await l.client.comment('ENG-1', 'k', 'b');
    for (const c of l.calls) {
      expect(op(c.query)).toBeTruthy();
      for (const v of Object.keys(c.variables)) expect(c.query, `${op(c.query)} declares $${v}`).toMatch(new RegExp(`\\$${v}\\s*:`));
    }
  });
});

describe('issues and paging', () => {
  it('query Intake: filter, first 50, then after = endCursor until hasNextPage is false', async () => {
    const l = linear([
      { json: { data: { issues: { nodes: [{ identifier: 'ENG-1', title: 'Red CI', description: 'look', creator: { email: 'requester@example.com', name: 'Requester' } }], pageInfo: { hasNextPage: true, endCursor: 'b3f9a1c2-cursor' } } } } },
      { json: { data: { issues: { nodes: [{ identifier: 'ENG-2', title: 'Second', description: null, creator: null }], pageInfo: { hasNextPage: false, endCursor: 'c4' } } } } },
    ]);
    expect(await l.client.search({ teams: ['ENG'], assignee: 'bot@example.com' })).toEqual([
      { key: 'ENG-1', title: 'Red CI', body: 'look', requester: 'requester@example.com' }, { key: 'ENG-2', title: 'Second' },
    ]);
    const filter = { state: { type: { nin: ['completed', 'canceled', 'duplicate'] } }, team: { key: { in: ['ENG'] } }, assignee: { email: { eq: 'bot@example.com' } } };
    expect(l.calls.map((c) => [op(c.query), c.variables])).toEqual([
      ['query Intake', { filter, first: 50, after: null }],
      ['query Intake', { filter, first: 50, after: 'b3f9a1c2-cursor' }],
    ]);
    expect(l.calls[0]!.query).toContain('issues(filter: $filter, first: $first, after: $after)');
    expect(l.calls[0]!.query).toContain('pageInfo { hasNextPage endCursor }');
  });

  it('query Said: comments of the open tickets updated since, paged; the author from user, externalUser or botActor', async () => {
    const l = linear([
      { json: { data: { comments: { nodes: [
        { id: 'c-2', body: 'thanks ', createdAt: '2026-12-04T09:58:00.000Z', editedAt: null, issue: { identifier: 'ENG-1' }, user: null, externalUser: null, botActor: { name: 'GitHub' } },
        { id: 'c-x', body: 'orphan', createdAt: '2026-12-04T09:58:00.000Z', issue: null, user: { name: 'Requester' } },
      ], pageInfo: { hasNextPage: true, endCursor: 'p2' } } } } },
      { json: { data: { comments: { nodes: [
        { id: 'c-1', body: 'any news?', createdAt: '2026-12-04T09:50:00.000Z', editedAt: '2026-12-04T09:55:00.000Z', issue: { identifier: 'OPS-7' }, user: { name: 'Requester' } },
      ], pageInfo: { hasNextPage: false, endCursor: null } } } } },
    ]);
    const since = Date.UTC(2026, 11, 4, 9, 45);
    expect(await l.client.commentsSince(['ENG-1', 'ENG-2', 'OPS-7', 'junk'], since)).toEqual([
      { key: 'OPS-7', id: 'c-1', author: 'Requester', text: 'any news?', at: Date.parse('2026-12-04T09:50:00.000Z'), edited: Date.parse('2026-12-04T09:55:00.000Z') },
      { key: 'ENG-1', id: 'c-2', author: 'GitHub', text: 'thanks', at: Date.parse('2026-12-04T09:58:00.000Z') },
    ]);
    const filter = { updatedAt: { gte: '2026-12-04T09:45:00.000Z' }, issue: { or: [{ team: { key: { eq: 'ENG' } }, number: { in: [1, 2] } }, { team: { key: { eq: 'OPS' } }, number: { in: [7] } }] } };
    expect(l.calls.map((c) => c.variables)).toEqual([{ filter, first: 100, after: null }, { filter, first: 100, after: 'p2' }]);
  });
});

describe('writes', () => {
  it('comment: asks for its own id, reads the issue UUID, then commentCreate with id, issueId and body', async () => {
    const l = linear([
      { status: 200, json: { data: null, errors: [{ message: 'Entity not found: Comment', extensions: { code: 'INVALID_INPUT', type: 'invalid input', userPresentableMessage: 'Could not find referenced Comment.' } }] } },
      { json: { data: { issue: { id: '0b5e4c3a-0000-4000-8000-000000000001', state: { name: 'Todo' }, team: { states: { nodes: [{ id: 's1', name: 'Todo' }] } } } } } },
      { json: { data: { commentCreate: { success: true } } } },
    ]);
    expect(await l.client.comment('ENG-1', 'ENG-1:report:v1', 'Done.')).toBe('posted');
    const id = commentId('ENG-1', 'ENG-1:report:v1');
    expect(l.calls.map((c) => [op(c.query), c.variables])).toEqual([
      ['query Comment', { id }],
      ['query Issue', { id: 'ENG-1' }],
      ['mutation Comment', { input: { id, issueId: '0b5e4c3a-0000-4000-8000-000000000001', body: 'Done.' } }],
    ]);
  });

  it('comment: an auth error while looking for it is not taken for "not there"', async () => {
    const l = linear([{ status: 401, json: { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR', userPresentableMessage: 'You need to authenticate to access this operation.' } }] } }]);
    await expect(l.client.comment('ENG-1', 'k', 'b')).rejects.toMatchObject({ status: 401, code: 'AUTHENTICATION_ERROR' });
    expect(l.calls).toHaveLength(1);
  });

  it('transition: issueUpdate(id: UUID, input: { stateId }) with the team state of that name', async () => {
    const l = linear([
      { json: { data: { issue: { id: 'uuid-1', state: { name: 'Todo' }, team: { states: { nodes: [{ id: 's-todo', name: 'Todo' }, { id: 's-done', name: 'Done' }] } } } } } },
      { json: { data: { issueUpdate: { success: true } } } },
    ]);
    expect(await l.client.transition('ENG-1', 'done')).toBe('moved');
    expect(l.calls.map((c) => [op(c.query), c.variables])).toEqual([['query Issue', { id: 'ENG-1' }], ['mutation Move', { id: 'uuid-1', input: { stateId: 's-done' } }]]);
    expect(l.calls[0]!.query).toContain('states(first: 100)');
  });

  it('createIssue: the team by key, then issueCreate with teamId, title (at most 255), description', async () => {
    const l = linear([
      { json: { data: { teams: { nodes: [{ id: 'team-uuid' }] } } } },
      { json: { data: { issueCreate: { success: true, issue: { identifier: 'ENG-42', url: 'https://linear.app/example/issue/ENG-42/title' } } } } },
    ]);
    expect(await l.client.createIssue('ENG', 't'.repeat(300), 'body')).toEqual({ key: 'ENG-42', url: 'https://linear.app/example/issue/ENG-42/title' });
    expect(l.calls.map((c) => [op(c.query), c.variables])).toEqual([['query Team', { key: 'ENG' }], ['mutation File', { input: { teamId: 'team-uuid', title: 't'.repeat(255), description: 'body' } }]]);
  });

  it('success: false is an error, not a silent success', async () => {
    const l = linear([{ json: { data: { teams: { nodes: [{ id: 't' }] } } } }, { json: { data: { issueCreate: { success: false, issue: null } } } }]);
    await expect(l.client.createIssue('ENG', 't', 'b')).rejects.toBeInstanceOf(LinearError);
  });
});

describe('errors and rate limits', () => {
  it('GraphQL errors with HTTP 200 or 400: the userPresentableMessage and code; the key never in the message', async () => {
    for (const status of [200, 400]) {
      const l = linear([{ status, json: { data: null, errors: [{ message: 'Argument Validation Error', extensions: { code: 'INVALID_INPUT', userPresentableMessage: 'teamId must be a UUID.' } }] } }]);
      const e = await l.client.search({ teams: ['ENG'] }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(LinearError);
      expect(e).toMatchObject({ status, code: 'INVALID_INPUT', message: `Linear: ${status} teamId must be a UUID.` });
      expect((e as Error).message).not.toContain('lin_api');
      expect(l.calls).toHaveLength(1);
    }
  });

  it('RATELIMITED (HTTP 400, no Retry-After) and HTTP 429 are retried, reads and writes alike', async () => {
    const limited = { status: 400, headers: { 'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': '1764838800000' }, json: { errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] } };
    const l = linear([limited, { status: 429, headers: { 'retry-after': '20' }, json: {} }, { json: { data: { issueUpdate: { success: true } } } }]);
    const r = await l.client.request<{ issueUpdate: { success: boolean } }>('mutation Move($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }', { id: 'u', input: { stateId: 's' } });
    expect(r.issueUpdate.success).toBe(true);
    expect(l.slept).toEqual([1000, 20_000]);
    expect(l.calls).toHaveLength(3);
  });

  it('a 5xx HTML page: a query is retried, a mutation is not (it may have happened)', async () => {
    const html = { status: 502, raw: '<html><body>Bad Gateway</body></html>' };
    let l = linear([html, { json: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } }]);
    expect(await l.client.search({ teams: ['ENG'] })).toEqual([]);
    expect(l.calls).toHaveLength(2);

    l = linear([html]);
    await expect(l.client.request('mutation File($input: IssueCreateInput!) { issueCreate(input: $input) { success } }', { input: {} })).rejects.toMatchObject({ status: 502, message: 'Linear: 502' });
    expect(l.calls).toHaveLength(1);
  });
});
