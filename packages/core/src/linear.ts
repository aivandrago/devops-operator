/**
 * Linear, on a par with Jira: the intake polls issues, and questions, approvals and reports go back as comments.
 * The key is core-held (`linear-token`): no worker and no agent ever sees it.
 */
import { createHash } from 'node:crypto';
import { linearAuth } from './connections.js';
import type { FetchLike, OncePort } from './jira.js';
import type { Ticket } from './operator.js';
import type { PolledTicket, TicketComment, TicketDraft, Tracker } from './tracker.js';

export class LinearError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); this.name = 'LinearError'; }
}

export interface LinearOptions {
  /** The API key, read anew for every call, so a replaced key counts at once. */
  auth: () => Promise<string>;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  api?: string;
}

export interface LinearSelect { teams?: string[]; labels?: string[]; assignee?: string }

interface GqlAnswer { data?: Record<string, unknown> | null; errors?: { message?: string; extensions?: { code?: string; userPresentableMessage?: string } }[] }

/** Open issues of the chosen teams, labels and assignee; finished and cancelled ones are never taken. */
export function linearFilter(s: LinearSelect): Record<string, unknown> {
  if (!s.teams?.length && !s.labels?.length && !s.assignee) throw new Error('a linear intake needs teams, labels or assignee');
  return {
    state: { type: { nin: ['completed', 'canceled', 'duplicate'] } },
    ...(s.teams?.length ? { team: { key: { in: s.teams } } } : {}),
    ...(s.labels?.length ? { labels: { some: { name: { in: s.labels } } } } : {}),
    ...(s.assignee ? { assignee: s.assignee === 'me' ? { isMe: { eq: true } } : { email: { eq: s.assignee } } } : {}),
  };
}

/** The comment's own id, made from the once key: Linear refuses a second comment with the same id. */
export function commentId(issue: string, onceKey: string): string {
  const h = createHash('sha256').update(`devops-operator\n${issue}\n${onceKey}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export class LinearClient {
  private readonly f: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: LinearOptions) {
    this.f = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const auth = linearAuth((await this.o.auth()).trim());
    const read = query.trimStart().startsWith('query');
    const max = this.o.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const r = await this.f(this.o.api ?? 'https://api.linear.app/graphql', {
        method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query, variables }),
      });
      let j: GqlAnswer = {};
      try { j = JSON.parse(await r.text()) as GqlAnswer; } catch { /* an HTML error page */ }
      const e = j.errors?.[0];
      // a throttled call did nothing, so any call may be sent again; after a 5xx a write may have happened
      const throttled = r.status === 429 || e?.extensions?.code === 'RATELIMITED';
      if ((throttled || (r.status >= 500 && read)) && attempt < max) {
        const ra = Number(r.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      if (e || r.status >= 400 || !j.data) {
        throw new LinearError(`Linear: ${r.status} ${(e?.extensions?.userPresentableMessage ?? e?.message ?? '').slice(0, 300)}`.trim(), r.status, e?.extensions?.code);
      }
      return j.data as T;
    }
  }

  async search(select: LinearSelect, pageSize = 50): Promise<Ticket[]> {
    const out: Ticket[] = [];
    let after: string | null = null;
    do {
      const d: { issues: { nodes: { identifier: string; title: string; description?: string | null; creator?: { email?: string; name?: string } | null }[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } } } = await this.request(
        `query Intake($filter: IssueFilter, $first: Int, $after: String) {
          issues(filter: $filter, first: $first, after: $after) { nodes { identifier title description creator { email name } } pageInfo { hasNextPage endCursor } }
        }`, { filter: linearFilter(select), first: pageSize, after });
      for (const i of d.issues.nodes) {
        const by = i.creator?.email ?? i.creator?.name;
        out.push({ key: i.identifier, title: i.title, ...(i.description ? { body: i.description } : {}), ...(by ? { requester: by } : {}) });
      }
      after = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor ?? null : null;
    } while (after);
    return out;
  }

  /**
   * The ids of labels by name (case ignored) for an issue of this team: the team's own, then the workspace's. A label
   * that does not exist is created in the team when the key may do that; when Linear refuses, it is left out and the
   * reason is given, so the issue is still filed.
   */
  async labelIds(teamId: string, names: string[]): Promise<{ ids: string[]; applied: string[]; created: string[]; skipped: { name: string; why: string }[] }> {
    const want = [...new Map(names.map((n) => [n.toLowerCase(), n])).values()];
    const d: { issueLabels: { nodes: { id: string; name: string; team?: { id: string } | null }[] } } = await this.request(
      'query Labels($filter: IssueLabelFilter, $first: Int) { issueLabels(filter: $filter, first: $first) { nodes { id name team { id } } } }',
      { filter: { or: [{ team: { id: { eq: teamId } } }, { team: { null: true } }] }, first: 250 });
    const have = new Map<string, string>();
    // the team's label wins over a workspace label of the same name
    for (const l of [...d.issueLabels.nodes].sort((a, b) => Number(!!b.team) - Number(!!a.team))) if (!have.has(l.name.toLowerCase())) have.set(l.name.toLowerCase(), l.id);
    const out = { ids: [] as string[], applied: [] as string[], created: [] as string[], skipped: [] as { name: string; why: string }[] };
    for (const n of want) {
      const id = have.get(n.toLowerCase());
      if (id) { out.ids.push(id); out.applied.push(n); continue; }
      try {
        const c: { issueLabelCreate: { success: boolean; issueLabel?: { id: string } | null } } = await this.request(
          'mutation Label($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }', { input: { name: n, teamId } });
        if (!c.issueLabelCreate.success || !c.issueLabelCreate.issueLabel) throw new LinearError('Linear did not create it', 200);
        out.ids.push(c.issueLabelCreate.issueLabel.id); out.applied.push(n); out.created.push(n);
      } catch (e) {
        // the key may not create labels (or Linear said no): file without it
        if (!(e instanceof LinearError) || e.status >= 500) throw e;
        out.skipped.push({ name: n, why: e.message.replace(/^Linear: /, '').slice(0, 200) || 'refused' });
      }
    }
    return out;
  }

  /** File a new issue in the team with this key; its identifier and link, and what happened to the labels. */
  async createIssue(team: string, title: string, description: string, labels?: string[]): Promise<{ key: string; url?: string; labels?: string[]; note?: string }> {
    const t: { teams: { nodes: { id: string }[] } } = await this.request(
      'query Team($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }', { key: team });
    const id = t.teams.nodes[0]?.id;
    if (!id) throw new LinearError(`Linear: no team ${team} for this key`, 404);
    const lb = labels?.length ? await this.labelIds(id, labels) : undefined;
    const r: { issueCreate: { success: boolean; issue?: { identifier: string; url?: string } | null } } = await this.request(
      'mutation File($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }',
      { input: { teamId: id, title: title.slice(0, 255), description, ...(lb?.ids.length ? { labelIds: lb.ids } : {}) } });
    if (!r.issueCreate.success || !r.issueCreate.issue) throw new LinearError('Linear: the issue was not created', 0);
    const note = [
      lb?.created.length ? `created the label${lb.created.length > 1 ? 's' : ''} ${lb.created.join(', ')} in team ${team}` : '',
      lb?.skipped.length ? `filed without ${lb.skipped.map((x) => `"${x.name}"`).join(', ')}: it does not exist and could not be created (${lb.skipped.map((x) => x.why).join('; ')})` : '',
    ].filter(Boolean).join('; ');
    return { key: r.issueCreate.issue.identifier, ...(r.issueCreate.issue.url ? { url: r.issueCreate.issue.url } : {}), ...(lb ? { labels: lb.applied } : {}), ...(note ? { note } : {}) };
  }

  /** New and edited comments on these issues: one question for all of them. */
  async commentsSince(keys: string[], sinceMs: number): Promise<TicketComment[]> {
    const teams = new Map<string, number[]>();
    for (const k of keys) {
      const m = /^([A-Za-z0-9_]+)-(\d+)$/.exec(k);
      if (m) teams.set(m[1]!, [...(teams.get(m[1]!) ?? []), Number(m[2])]);
    }
    if (!teams.size) return [];
    const filter = {
      updatedAt: { gte: new Date(sinceMs).toISOString() },
      issue: { or: [...teams].map(([team, numbers]) => ({ team: { key: { eq: team } }, number: { in: numbers } })) },
    };
    const out: TicketComment[] = [];
    let after: string | null = null;
    do {
      type N = { id: string; body: string; createdAt: string; editedAt?: string | null; issue?: { identifier: string } | null; user?: { name?: string } | null; externalUser?: { name?: string } | null; botActor?: { name?: string } | null };
      const d: { comments: { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } } } = await this.request(
        `query Said($filter: CommentFilter, $first: Int, $after: String) {
          comments(filter: $filter, first: $first, after: $after) { nodes { id body createdAt editedAt issue { identifier } user { name } externalUser { name } botActor { name } } pageInfo { hasNextPage endCursor } }
        }`, { filter, first: 100, after });
      for (const c of d.comments.nodes) {
        if (!c.issue) continue;
        out.push({ key: c.issue.identifier, id: c.id, author: c.user?.name ?? c.externalUser?.name ?? c.botActor?.name ?? 'someone', text: c.body.trim(), at: Date.parse(c.createdAt), ...(c.editedAt ? { edited: Date.parse(c.editedAt) } : {}) });
      }
      after = d.comments.pageInfo.hasNextPage ? d.comments.pageInfo.endCursor ?? null : null;
    } while (after);
    return out.sort((a, b) => a.at - b.at);
  }

  /** The issue's UUID, status and the statuses of its team. */
  async issue(key: string): Promise<{ id: string; state: string; states: { id: string; name: string }[] }> {
    const d = await this.request<{ issue: { id: string; state: { name: string }; team: { states: { nodes: { id: string; name: string }[] } } } }>(
      'query Issue($id: String!) { issue(id: $id) { id state { name } team { states(first: 100) { nodes { id name } } } } }', { id: key });
    return { id: d.issue.id, state: d.issue.state.name, states: d.issue.team.states.nodes };
  }

  private async hasComment(id: string): Promise<boolean> {
    try {
      return !!(await this.request<{ comment?: { id?: string } }>('query Comment($id: String!) { comment(id: $id) { id } }', { id })).comment?.id;
    } catch (e) {
      if (e instanceof LinearError && e.status !== 401 && e.status !== 403 && e.status < 500) return false;
      throw e;
    }
  }

  async comment(issue: string, onceKey: string, body: string): Promise<'posted' | 'already'> {
    const id = commentId(issue, onceKey);
    // asked first: a post that happened right before a crash is found, not sent again
    if (await this.hasComment(id)) return 'already';
    const { id: issueId } = await this.issue(issue);
    const d = await this.request<{ commentCreate: { success: boolean } }>('mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { id, issueId, body } });
    if (!d.commentCreate.success) throw new LinearError('Linear did not take the comment', 200);
    return 'posted';
  }

  async transition(issue: string, to: string): Promise<'moved' | 'already'> {
    const i = await this.issue(issue);
    if (i.state.toLowerCase() === to.toLowerCase()) return 'already';
    const st = i.states.find((x) => x.name.toLowerCase() === to.toLowerCase());
    if (!st) throw new LinearError(`no status "${to}" in the issue's team (have: ${i.states.map((x) => x.name).join(', ')})`, 409);
    const d = await this.request<{ issueUpdate: { success: boolean } }>('mutation Move($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }', { id: i.id, input: { stateId: st.id } });
    if (!d.issueUpdate.success) throw new LinearError(`Linear did not move ${issue} to ${to}`, 200);
    return 'moved';
  }
}

/** What the Linear intake asks (one GraphQL endpoint), for the Pollers page. */
export const LINEAR_API: NonNullable<Tracker['api']> = {
  poll: [{ method: 'POST', path: '/graphql  query Intake { issues(filter: <teams, labels, assignee>) }', note: '50 a page' }],
  comments: [{ method: 'POST', path: '/graphql  query Said { comments(filter: <open tickets, updated since>) }', note: 'one question for all open tickets' }],
};

export function linearTracker(client: LinearClient, o: { source: string; select: LinearSelect; once: OncePort; doneStatus?: string; everyMs?: number; enabled?: () => boolean; off?: () => string | undefined; settings?: string; team?: string }): Tracker {
  const team = o.team ?? o.select.teams?.[0];
  return {
    ...(team ? { fileIn: `Linear team ${team}`, create: (d: TicketDraft) => client.createIssue(team, d.summary, d.description) } : {}),
    filer: (f) => {
      const t = f.project ?? team;
      return t ? { fileIn: `Linear team ${t}`, create: (d) => client.createIssue(t, d.summary, d.description, f.labels) } : undefined;
    },
    source: o.source, name: 'Linear', api: LINEAR_API,
    ...(o.doneStatus ? { doneStatus: o.doneStatus } : {}), ...(o.everyMs ? { everyMs: o.everyMs } : {}), ...(o.enabled ? { enabled: o.enabled } : {}), ...(o.off ? { off: o.off } : {}), ...(o.settings ? { settings: o.settings } : {}),
    poll: async (): Promise<PolledTicket[]> => client.search(o.select),
    comment: async (key, onceKey, text) => {
      const r = await client.comment(key, onceKey, text);
      o.once.markPosted(`linear:${onceKey}`);
      return r;
    },
    transition: (key, to) => client.transition(key, to),
    comments: (keys, sinceMs) => client.commentsSince(keys, sinceMs),
    ownCommentId: commentId,
  };
}
