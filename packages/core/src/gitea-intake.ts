/**
 * Gitea issues as tickets, on a par with Jira and Linear: the intake polls the open issues of one repository that carry
 * one of its labels; questions, approvals and reports go back as comments, and a finished ticket closes its issue.
 * The token is core-held (a `gitea-token` connection): no worker and no agent ever sees it.
 */
import type { OncePort } from './jira.js';
import type { Ticket } from './operator.js';
import type { PolledTicket, TicketComment, Tracker } from './tracker.js';

export type GiteaHttp = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: 'manual' }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** Someone an issue may be assigned to. */
export interface GiteaAssignee { login: string; fullName: string; avatarUrl?: string }

export class GiteaError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'GiteaError'; }
}

export interface GiteaIssuesOptions {
  /** `owner/name` */
  repository: string;
  /** The root of the connection, `{ url, token }` as JSON, read anew for every call: a replaced token counts at once. */
  auth: () => Promise<string>;
  fetch?: GiteaHttp;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

/** Marks core's own comments: Gitea keeps it in the text and does not show it. */
const MARK = 'devops-operator once=';
const markOf = (onceKey: string) => `<!-- ${MARK}${onceKey.replace(/--/g, '- -')} -->`;
const isOwn = (body: string) => body.includes(`<!-- ${MARK}`);

type J = Record<string, any>;

export const giteaKey = (repository: string, n: number | string) => `${repository}#${n}`;

export class GiteaIssues {
  private readonly f: GiteaHttp;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: GiteaIssuesOptions) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.repository) || o.repository.split('/').some((x) => /^\.+$/.test(x))) throw new Error(`a gitea repository is owner/name, not ${o.repository}`);
    this.f = o.fetch ?? (globalThis.fetch as unknown as GiteaHttp);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private get at(): string { return `/repos/${this.o.repository}`; }
  get repository(): string { return this.o.repository; }

  /**
   * File a new issue; its key (`owner/name#12`) and link. Labels by name, of the repository or its organisation; one
   * that does not exist is an error. Assignees by login.
   */
  async createIssue(title: string, body: string, labels?: string[], assignees?: string[]): Promise<{ key: string; url?: string }> {
    const ids = labels?.length ? await this.labelIds(labels) : [];
    const r = await this.request<J>('POST', `${this.at}/issues`, { title: title.slice(0, 255), body, ...(ids.length ? { labels: ids } : {}), ...(assignees?.length ? { assignees } : {}) });
    if (!r?.number) throw new GiteaError(`Gitea POST ${this.at}/issues: no number in the answer`, 0);
    return { key: giteaKey(this.o.repository, r.number), ...(r.html_url ? { url: String(r.html_url) } : {}) };
  }

  /** Close an issue of this repository (the chat's Undo of an issue it created), with a comment that says why first. */
  async closeIssue(key: string, comment?: string): Promise<void> {
    const n = this.number(key);
    if (!n) throw new GiteaError(`${key} is not an issue of ${this.o.repository}`, 400);
    if (comment) await this.request('POST', `${this.at}/issues/${n}/comments`, { body: comment });
    await this.request('PATCH', `${this.at}/issues/${n}`, { state: 'closed' });
  }

  /** The names of the labels an issue here may get: the repository's, then its organisation's (a user's repository has none). */
  async labelNames(): Promise<string[]> {
    const out = new Map<string, string>();
    for (const l of await this.all(`${this.at}/labels`)) out.set(String(l.name).toLowerCase(), String(l.name));
    try {
      for (const l of await this.all(`/orgs/${this.o.repository.split('/')[0]}/labels`)) if (!out.has(String(l.name).toLowerCase())) out.set(String(l.name).toLowerCase(), String(l.name));
    } catch (e) { if (!(e instanceof GiteaError && e.status === 404)) throw e; }
    return [...out.values()].sort((a, b) => a.localeCompare(b));
  }

  /**
   * The people an issue here may be assigned to (Gitea's `GET /repos/{owner}/{repo}/assignees`: who has write access):
   * login, full name and avatar, by full name; never an e-mail.
   */
  async assignees(): Promise<GiteaAssignee[]> {
    const got = await this.request<J[]>('GET', `${this.at}/assignees`);
    const out = new Map<string, GiteaAssignee>();
    for (const u of Array.isArray(got) ? got : []) {
      const login = typeof u?.login === 'string' ? u.login : '';
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(login) || out.has(login.toLowerCase())) continue;
      const fullName = typeof u.full_name === 'string' ? u.full_name.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
      const avatar = typeof u.avatar_url === 'string' && /^https?:\/\//.test(u.avatar_url) ? u.avatar_url.slice(0, 500) : '';
      out.set(login.toLowerCase(), { login, fullName, ...(avatar ? { avatarUrl: avatar } : {}) });
    }
    return [...out.values()].sort((a, b) => (a.fullName || a.login).localeCompare(b.fullName || b.login) || a.login.localeCompare(b.login));
  }

  /** The ids of labels by name (case ignored): the repository's, then its organisation's. */
  async labelIds(names: string[]): Promise<number[]> {
    const have = new Map<string, number>();
    for (const l of await this.all(`${this.at}/labels`)) have.set(String(l.name).toLowerCase(), Number(l.id));
    if (names.some((n) => !have.has(n.toLowerCase()))) {
      try {
        for (const l of await this.all(`/orgs/${this.o.repository.split('/')[0]}/labels`)) if (!have.has(String(l.name).toLowerCase())) have.set(String(l.name).toLowerCase(), Number(l.id));
      } catch (e) { if (!(e instanceof GiteaError && e.status === 404)) throw e; /* a user's repository: no organisation labels */ }
    }
    const missing = names.filter((n) => !have.has(n.toLowerCase()));
    // nothing was filed: 422, so the caller may try again once the label exists
    if (missing.length) throw new GiteaError(`Gitea: no label ${missing.join(', ')} in ${this.o.repository}: create it first`, 422);
    return names.map((n) => have.get(n.toLowerCase())!);
  }

  /** The issue number of a key of this repository; another repository's key is not ours. */
  number(key: string): string | undefined {
    const i = key.lastIndexOf('#');
    return i > 0 && key.slice(0, i).toLowerCase() === this.o.repository.toLowerCase() && /^\d{1,18}$/.test(key.slice(i + 1)) ? key.slice(i + 1) : undefined;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let login: { url?: string; token?: string };
    try { login = JSON.parse(await this.o.auth()) as typeof login; } catch { throw new GiteaError('the gitea connection has no address and token', 0); }
    if (!login.url || !login.token) throw new GiteaError('the gitea connection has no address and token', 0);
    const max = this.o.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const r = await this.f(`${login.url.replace(/\/$/, '')}/api/v1${path}`, {
        method, redirect: 'manual',
        headers: { Authorization: `token ${login.token}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      // 429: Gitea did nothing, so any call may be sent again. 5xx: a write may have happened, so only reads are retried.
      if ((r.status === 429 || (r.status >= 500 && method === 'GET')) && attempt < max) {
        const ra = Number(r.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const text = await r.text();
      // never echo the request: the error carries the status and Gitea's own message only
      if (r.status >= 300) {
        let msg = '';
        try { msg = String((JSON.parse(text) as { message?: string }).message ?? ''); } catch { /* an HTML page */ }
        const why = r.status < 400 ? 'a redirect: the repository was renamed, or the address is wrong'
          : r.status === 401 ? 'the token was refused'
          : r.status === 403 ? 'refused: the token needs write for issue, and its user access to the repository' : msg.slice(0, 300);
        throw new GiteaError(`Gitea ${method} ${path.split('?')[0]}: ${r.status} ${why}`.trim(), r.status);
      }
      try { return (text ? JSON.parse(text) : undefined) as T; } catch { throw new GiteaError(`Gitea ${method} ${path.split('?')[0]}: the answer is not JSON`, r.status); }
    }
  }

  /** Every page of a list call. */
  private async all(path: string, limit = 50): Promise<J[]> {
    const out: J[] = [];
    for (let page = 1; page <= 100; page++) {
      const got = await this.request<J[]>('GET', `${path}${path.includes('?') ? '&' : '?'}limit=${limit}&page=${page}`);
      out.push(...(got ?? []));
      if ((got ?? []).length < limit) break;
    }
    return out;
  }

  /** Open issues (not pull requests) with one of these labels. */
  async search(labels: string[]): Promise<Ticket[]> {
    if (!labels.length) throw new Error('a gitea intake needs labels: it never takes every issue');
    const q = new URLSearchParams({ type: 'issues', state: 'open', labels: labels.join(',') });
    const want = new Set(labels.map((l) => l.toLowerCase()));
    return (await this.all(`${this.at}/issues?${q.toString()}`))
      // Gitea drops a label it does not know from the filter: with none left, it would answer every issue
      .filter((i) => !i.pull_request && ((i.labels ?? []) as J[]).some((l) => want.has(String(l.name).toLowerCase())))
      .map((i) => ({ key: giteaKey(this.o.repository, i.number), title: String(i.title ?? ''), ...(i.body ? { body: String(i.body) } : {}), ...(i.user?.login ? { requester: String(i.user.login) } : {}) }));
  }

  /**
   * New and edited comments on these issues. From the start: each issue is read by itself. Since a time: one question for
   * the whole repository.
   */
  async commentsSince(keys: string[], sinceMs: number): Promise<TicketComment[]> {
    const byNumber = new Map(keys.flatMap((k) => { const n = this.number(k); return n ? [[n, k] as const] : []; }));
    if (!byNumber.size) return [];
    const since = sinceMs > 0 ? new Date(sinceMs).toISOString() : undefined;
    const raw: { key: string; c: J }[] = [];
    if (since) {
      for (const c of await this.all(`${this.at}/issues/comments?since=${encodeURIComponent(since)}`)) {
        const n = /\/issues\/(\d+)$/.exec(String(c.issue_url ?? ''))?.[1];
        const key = n ? byNumber.get(n) : undefined;
        if (key) raw.push({ key, c });
      }
    } else {
      for (const [n, key] of byNumber) {
        let got: J[];
        try { got = await this.request<J[]>('GET', `${this.at}/issues/${n}/comments`); } catch (e) { if (e instanceof GiteaError && e.status === 404) continue; throw e; }
        for (const c of got ?? []) raw.push({ key, c });
      }
    }
    const out: TicketComment[] = [];
    for (const { key, c } of raw) {
      const body = String(c.body ?? '');
      const at = Date.parse(c.created_at);
      const last = Date.parse(c.updated_at ?? c.created_at);
      if (isOwn(body) || last < sinceMs) continue; // core's own, or known
      out.push({ key, id: String(c.id), author: String(c.user?.login ?? 'someone'), text: body.trim(), at, ...(last > at ? { edited: last } : {}) });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  private num(key: string): string {
    const n = this.number(key);
    if (!n) throw new GiteaError(`${key} is not an issue of ${this.o.repository}`, 400);
    return n;
  }

  /** Is the issue open, and does it still carry one of these labels (case ignored)? A deleted issue is closed. */
  async still(key: string, labels: string[]): Promise<{ open: boolean; selected: boolean; by?: string }> {
    const n = this.num(key);
    let cur: J;
    try { cur = await this.request<J>('GET', `${this.at}/issues/${n}`); } catch (e) { if (e instanceof GiteaError && e.status === 404) return { open: false, selected: false }; throw e; }
    const want = new Set(labels.map((l) => l.toLowerCase()));
    const by = cur.closed_by?.login ?? undefined;
    return { open: String(cur.state).toLowerCase() === 'open', selected: ((cur.labels ?? []) as J[]).some((l) => want.has(String(l.name).toLowerCase())), ...(by ? { by: String(by) } : {}) };
  }

  /** A ticket's state for its finding card: closed (or deleted), merged (the task's pull request), pr (it is open), open. */
  async ticketState(key: string, pr?: { repo: string; number: number }): Promise<'open' | 'pr' | 'merged' | 'closed'> {
    let p: J | undefined;
    if (pr && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pr.repo) && Number.isInteger(pr.number)) {
      try { p = await this.request<J>('GET', `/repos/${pr.repo}/pulls/${pr.number}`); } catch (e) { if (!(e instanceof GiteaError && e.status === 404)) throw e; }
    }
    if (p?.merged === true) return 'merged';
    let cur: J;
    try { cur = await this.request<J>('GET', `${this.at}/issues/${this.num(key)}`); } catch (e) { if (e instanceof GiteaError && e.status === 404) return 'closed'; throw e; }
    if (String(cur.state).toLowerCase() === 'closed') return 'closed';
    return p && String(p.state).toLowerCase() === 'open' ? 'pr' : 'open';
  }

  /** A comment carries a hidden mark with its once key: a post that happened right before a crash is found, not sent again. */
  async comment(key: string, onceKey: string, text: string): Promise<'posted' | 'already'> {
    const n = this.num(key);
    const mark = markOf(onceKey);
    if ((await this.all(`${this.at}/issues/${n}/comments`)).some((c) => String(c.body ?? '').includes(mark))) return 'already';
    await this.request('POST', `${this.at}/issues/${n}/comments`, { body: `${text}\n\n${mark}` });
    return 'posted';
  }

  /** Gitea knows only open and closed. Already there is fine. */
  async transition(key: string, to: string): Promise<'moved' | 'already'> {
    const state = to.toLowerCase();
    if (state !== 'closed' && state !== 'open') throw new GiteaError(`a gitea issue is open or closed, not "${to}"`, 409);
    const n = this.num(key);
    const cur = await this.request<J>('GET', `${this.at}/issues/${n}`);
    if (String(cur.state).toLowerCase() === state) return 'already';
    await this.request('PATCH', `${this.at}/issues/${n}`, { state });
    return 'moved';
  }
}

/** A finished ticket closes its issue unless doneStatus says otherwise. A proposal is filed without labels, so the intake never takes it. */
/** What the Gitea intake asks (Gitea REST API v1), for the Pollers page. */
export const GITEA_API: NonNullable<Tracker['api']> = {
  poll: [{ method: 'GET', path: '/api/v1/repos/{owner}/{repo}/issues?type=issues&state=open&labels={labels}', note: '50 a page' }],
  comments: [
    { method: 'GET', path: '/api/v1/repos/{owner}/{repo}/issues/comments?since={time}', note: 'one question for the whole repository' },
    { method: 'GET', path: '/api/v1/repos/{owner}/{repo}/issues/{number}/comments', note: 'only for an issue seen for the first time' },
  ],
};

export function giteaTracker(client: GiteaIssues, o: { source: string; labels: string[]; once: OncePort; doneStatus?: string; everyMs?: number; enabled?: () => boolean; off?: () => string | undefined; settings?: string }): Tracker {
  return {
    fileIn: `Gitea ${client.repository}`, repository: client.repository, labels: [...o.labels],
    ticketState: (key, pr) => client.ticketState(key, pr),
    create: async (d) => client.createIssue(d.summary, d.description),
    filer: (f) => ({ fileIn: `Gitea ${client.repository}`, create: (d) => client.createIssue(d.summary, d.description, f.labels) }),
    source: o.source, name: 'Gitea', api: GITEA_API, doneStatus: o.doneStatus ?? 'closed',
    ...(o.everyMs ? { everyMs: o.everyMs } : {}), ...(o.enabled ? { enabled: o.enabled } : {}), ...(o.off ? { off: o.off } : {}), ...(o.settings ? { settings: o.settings } : {}),
    poll: async (): Promise<PolledTicket[]> => client.search(o.labels),
    comment: async (key, onceKey, text) => {
      const r = await client.comment(key, onceKey, text);
      o.once.markPosted(`gitea:${onceKey}`);
      return r;
    },
    transition: (key, to) => client.transition(key, to),
    comments: (keys, sinceMs) => client.commentsSince(keys, sinceMs),
    still: (key) => client.still(key, o.labels),
  };
}
