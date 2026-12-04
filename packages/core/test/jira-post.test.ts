import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { JiraClient, JiraError, JiraPoster, adfText, toAdf, type FetchLike } from '../src/index.js';

function fakeIssue() {
  const state = {
    status: 'To Do',
    comments: [] as { body: unknown; properties?: { key: string; value: { once?: string } }[] }[],
    worklogs: [] as { timeSpentSeconds: number; started: string }[],
    transitions: [{ id: '21', name: 'Start work', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }],
  };
  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    const p = u.pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => (json === undefined ? '' : JSON.stringify(json)) });
    if (p.endsWith('/comment') && init.method === 'GET') {
      const start = Number(u.searchParams.get('startAt'));
      // two per page, so paging is exercised
      return ok({ comments: state.comments.slice(start, start + 2), total: state.comments.length, startAt: start });
    }
    if (p.endsWith('/comment')) { state.comments.push(body); return ok({ id: String(state.comments.length) }, 201); }
    if (p.endsWith('/transitions') && init.method === 'GET') return ok({ transitions: state.transitions });
    if (p.endsWith('/transitions')) { state.status = state.transitions.find((t) => t.id === body.transition.id)!.to.name; return ok(undefined, 204); }
    if (p.endsWith('/worklog')) { state.worklogs.push(body); return ok({ id: '1' }, 201); }
    if (p.endsWith('/PLAT-1')) return ok({ fields: { status: { name: state.status } } });
    return ok({ errorMessages: ['not found'] }, 404);
  };
  return { state, f };
}

describe('Jira posting', () => {
  it('text to ADF and back', () => {
    expect(adfText(toAdf('Plan ready.\nStep 1: plan\n\nApprove in Slack.'))).toBe('Plan ready.\nStep 1: plan\nApprove in Slack.\n');
  });

  it('a comment is posted once, even when the process died between the post and markPosted', async () => {
    const { state, f } = fakeIssue();
    const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'bot@acme.example:tok', fetch: f });
    // other people's comments first, so the search pages
    state.comments.push({ body: toAdf('hi') }, { body: toAdf('any news?') }, { body: toAdf('ping') });
    const store = new SqliteStateStore(':memory:');
    const poster = new JiraPoster(client, store);
    expect(await poster.comment('PLAT-1', 'PLAT-1:report:v1', 'Done. PR merged.')).toBe('posted');
    expect(await poster.comment('PLAT-1', 'PLAT-1:report:v1', 'Done. PR merged.')).toBe('already');

    // "crash": a fresh store that never recorded the post
    const fresh = new JiraPoster(client, new SqliteStateStore(':memory:'));
    expect(await fresh.comment('PLAT-1', 'PLAT-1:report:v1', 'Done. PR merged.')).toBe('already');
    expect(state.comments.filter((c) => c.properties?.[0]?.value.once === 'PLAT-1:report:v1')).toHaveLength(1);
    expect(await fresh.comment('PLAT-1', 'PLAT-1:plan:v2', 'New plan.')).toBe('posted');
    expect(state.comments).toHaveLength(5);
  });

  it('transitions by name, is fine when already there, and names the choices when it cannot', async () => {
    const { state, f } = fakeIssue();
    const poster = new JiraPoster(new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'a:b', fetch: f }), new SqliteStateStore(':memory:'));
    expect(await poster.transition('PLAT-1', 'in progress')).toBe('moved');
    expect(state.status).toBe('In Progress');
    expect(await poster.transition('PLAT-1', 'In Progress')).toBe('already');
    const e = await poster.transition('PLAT-1', 'Blocked').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(JiraError);
    expect((e as Error).message).toContain('have: Start work, Done');
  });

  it('worklog once per key, rounded up to minutes', async () => {
    const { state, f } = fakeIssue();
    const poster = new JiraPoster(new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => 'a:b', fetch: f }), new SqliteStateStore(':memory:'));
    const at = new Date(Date.UTC(2026, 11, 4, 9, 30));
    expect(await poster.worklog('PLAT-1', 'PLAT-1:work', 125, 'devops-operator: plan and PR', at)).toBe('logged');
    expect(await poster.worklog('PLAT-1', 'PLAT-1:work', 125, 'again', at)).toBe('already');
    expect(state.worklogs).toEqual([expect.objectContaining({ timeSpentSeconds: 180, started: '2026-12-04T09:30:00.000+0000' })]);
  });
});
