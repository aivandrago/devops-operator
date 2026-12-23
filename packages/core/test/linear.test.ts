import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { FindingFiler, LinearClient, commentId, linearFilter, linearTracker } from '../src/index.js';

const res = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

/** Linear as far as the client uses it: two pages of issues, one issue, comments by id. */
function linear() {
  const calls: { query: string; variables: Record<string, unknown>; auth: string }[] = [];
  const comments = new Map<string, string>();
  const s = { throttle: 0, dieAfterPost: false, state: 'Todo', mayCreateLabels: true, labels: [{ id: 'l-ws', name: 'Improve', team: null }, { id: 'l-team', name: 'improve', team: { id: 'team-1' } }] as { id: string; name: string; team: { id: string } | null }[], filed: [] as Record<string, unknown>[] };
  const fetch = async (_url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    const { query, variables } = JSON.parse(init!.body!) as { query: string; variables: Record<string, never> };
    calls.push({ query, variables, auth: init!.headers!.Authorization! });
    if (s.throttle > 0) { s.throttle--; return res({ errors: [{ message: 'slow down', extensions: { code: 'RATELIMITED' } }] }, 400, { 'retry-after': '2' }); }
    if (query.startsWith('query Intake')) {
      const first = !variables.after;
      return res({ data: { issues: {
        nodes: first ? [{ identifier: 'ENG-1', title: 'Red CI', description: 'look', creator: { email: 'a@acme.test', name: 'A' } }] : [{ identifier: 'ENG-2', title: 'Second', description: null, creator: null }],
        pageInfo: { hasNextPage: first, endCursor: first ? 'c1' : null } } } });
    }
    if (query.startsWith('query Issue')) return res({ data: { issue: { id: 'uuid-1', state: { name: s.state }, team: { states: { nodes: [{ id: 's1', name: 'Todo' }, { id: 's2', name: 'Done' }] } } } } });
    if (query.startsWith('query Comment')) return comments.has(variables.id) ? res({ data: { comment: { id: variables.id } } }) : res({ errors: [{ message: 'Entity not found' }] }, 400);
    if (query.startsWith('mutation Comment')) {
      const i = variables.input as { id: string; body: string };
      comments.set(i.id, i.body);
      if (s.dieAfterPost) { s.dieAfterPost = false; return res({}, 502); }
      return res({ data: { commentCreate: { success: true } } });
    }
    if (query.startsWith('query Team')) return res({ data: { teams: { nodes: variables.key === 'ENG' ? [{ id: 'team-1' }] : [] } } });
    if (query.startsWith('query Labels')) return res({ data: { issueLabels: { nodes: s.labels } } });
    if (query.startsWith('mutation Label')) {
      if (!s.mayCreateLabels) return res({ errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN', userPresentableMessage: 'You do not have permission to create labels' } }] }, 400);
      const i = variables.input as { name: string; teamId: string };
      const l = { id: `l-${s.labels.length}`, name: i.name, team: { id: i.teamId } };
      s.labels.push(l);
      return res({ data: { issueLabelCreate: { success: true, issueLabel: { id: l.id } } } });
    }
    if (query.startsWith('mutation File')) { s.filed.push(variables.input as Record<string, unknown>); return res({ data: { issueCreate: { success: true, issue: { identifier: `ENG-${10 + s.filed.length}`, url: 'https://linear.app/acme/issue/ENG-11' } } } }); }
    if (query.startsWith('mutation Move')) { s.state = 'Done'; return res({ data: { issueUpdate: { success: true } } }); }
    return res({ errors: [{ message: 'unexpected' }] }, 400);
  };
  const sleeps: number[] = [];
  const client = new LinearClient({ auth: async () => 'lin_api_x', fetch: fetch as never, sleep: async (ms) => { sleeps.push(ms); } });
  return { client, calls, comments, s, sleeps };
}

describe('Linear intake', () => {
  it('reads every page of open issues and waits when throttled', async () => {
    const l = linear();
    l.s.throttle = 1;
    expect(await l.client.search({ teams: ['ENG'], labels: ['devops'], assignee: 'me' })).toEqual([
      { key: 'ENG-1', title: 'Red CI', body: 'look', requester: 'a@acme.test' }, { key: 'ENG-2', title: 'Second' }]);
    expect(l.sleeps).toEqual([2000]);
    expect(l.calls[0]!.auth).toBe('lin_api_x');
    expect(l.calls[0]!.variables.filter).toEqual({
      state: { type: { nin: ['completed', 'canceled', 'duplicate'] } }, team: { key: { in: ['ENG'] } }, labels: { some: { name: { in: ['devops'] } } }, assignee: { isMe: { eq: true } } });
    expect(() => linearFilter({})).toThrow(/teams, labels or assignee/);
  });

  it('posts a comment once, also when the answer to the first post was lost', async () => {
    const l = linear();
    l.s.dieAfterPost = true;
    await expect(l.client.comment('ENG-1', 'report-1', 'done')).rejects.toThrow(/502/);
    expect(await l.client.comment('ENG-1', 'report-1', 'done')).toBe('already');
    expect([...l.comments.keys()]).toEqual([commentId('ENG-1', 'report-1')]);
    expect(commentId('ENG-1', 'report-1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('files with the rule\'s labels: found by name (the team\'s first), created when the key may, else left out and said why', async () => {
    const l = linear();
    const t = linearTracker(l.client, { source: 'linear:ops', select: { teams: ['ENG'] }, once: { posted: () => false, markPosted: () => undefined } as never });
    const f = t.filer!({ labels: ['IMPROVE', 'devops-found'] })!;
    expect(f.fileIn).toBe('Linear team ENG');
    expect(await f.create({ summary: 's', description: 'd' })).toEqual({ key: 'ENG-11', url: 'https://linear.app/acme/issue/ENG-11', labels: ['IMPROVE', 'devops-found'], note: 'created the label devops-found in team ENG' });
    expect(l.s.filed[0]).toMatchObject({ teamId: 'team-1', labelIds: ['l-team', 'l-2'] });
    // the next one finds the created label; one the key may not create is left out, and the ticket still filed
    l.s.mayCreateLabels = false;
    const made = await t.filer!({ labels: ['devops-found', 'cost-review'] })!.create({ summary: 's', description: 'd' });
    expect(made).toMatchObject({ key: 'ENG-12', labels: ['devops-found'], note: expect.stringContaining('filed without "cost-review"') });
    expect(made.note).toContain('You do not have permission to create labels');
    expect(l.s.filed[1]).toMatchObject({ labelIds: ['l-2'] });
    // without labels nothing about labels is asked
    const before = l.calls.length;
    await t.filer!({})!.create({ summary: 's', description: 'd' });
    expect(l.calls.slice(before).map((c) => c.query.split(/[ (]/)[1])).toEqual(['Team', 'File']);
    expect(l.s.filed[2]!.labelIds).toBeUndefined();

    // the filer audits what happened to the labels with the ticket
    const store = new SqliteStateStore(':memory:');
    const fd = store.upsertFinding({ workspace: 'acme', kind: 'bottleneck', key: 'approval-wait', title: 'Approvals wait', figure: 3, data: {}, proposal: 'p', hours: 1 }).finding;
    const r = await new FindingFiler(store).file(fd, { filer: t.filer!({ labels: ['cost-review'] })!, source: 'linear:ops', draft: { summary: 's', description: 'd' }, actor: 'core', auto: true });
    expect(r).toMatchObject({ ok: true, ticket: 'ENG-14' });
    expect(store.auditOf(['finding.ticket'])[0]!.data).toMatchObject({ ticket: 'ENG-14', labels: [], note: expect.stringContaining('filed without "cost-review"'), by: 'auto' });
  });

  it('moves an issue by status name, once, and names the statuses when there is none', async () => {
    const l = linear();
    const t = linearTracker(l.client, { source: 'linear:ops', select: { teams: ['ENG'] }, once: { posted: () => false, markPosted: () => undefined } as never });
    expect(await t.transition('ENG-1', 'done')).toBe('moved');
    expect(await t.transition('ENG-1', 'done')).toBe('already');
    await expect(t.transition('ENG-1', 'Shipped')).rejects.toThrow(/have: Todo, Done/);
  });
});
