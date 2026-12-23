/**
 * Jira Cloud connector (SPEC §6): REST v3. Intake polls the Intake's JQL; every new key becomes a task once (`seen`).
 * The token is core-held (`heldBy: core`): it is read from the keychain by the connector and never reaches a worker.
 */
import type { Ticket } from './operator.js';
import type { TicketComment } from './tracker.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export class JiraError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'JiraError';
  }
}

export interface JiraOptions {
  site: string;
  /** `email:api-token` from the keychain. */
  auth: () => Promise<string>;
  fetch?: FetchLike;
  /** Waits between retries; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

/** Atlassian Document Format to plain text: paragraphs and list items on their own lines. */
export function adfText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  const n = node as { type?: string; text?: string; content?: unknown[]; attrs?: { text?: string } };
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  if (n.type === 'mention') return n.attrs?.text ?? '';
  const inner = (n.content ?? []).map(adfText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote'].includes(n.type ?? '') ? `${inner}\n` : inner;
}

export interface JiraIssue { key: string; summary: string; description: string; reporter?: string; status?: string; updated?: string; labels: string[] }

export class JiraClient {
  private readonly f: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: JiraOptions) {
    this.f = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    if (!/^https:\/\/[^/]+$/.test(o.site.replace(/\/$/, ''))) throw new Error(`Jira site must be https://host, not ${o.site}`);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const auth = Buffer.from(await this.o.auth()).toString('base64');
    const max = this.o.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const r = await this.f(`${this.o.site.replace(/\/$/, '')}${path}`, {
        method,
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      // 429: Jira did nothing, so any call may be sent again. 5xx: a write may have happened, so only reads are retried.
      const read = method === 'GET' || path.startsWith('/rest/api/3/search/');
      if ((r.status === 429 || (r.status >= 500 && read)) && attempt < max) {
        const ra = Number(r.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const text = await r.text();
      // never echo the request: the error carries the status and Jira's own messages only
      if (r.status >= 400) throw new JiraError(`Jira ${method} ${path.split('?')[0]}: ${r.status} ${jiraMessages(text)}`, r.status);
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  /**
   * New and edited comments on these issues. One search tells which of them changed; only those are read. An issue that
   * was deleted or moved makes Jira refuse the whole search, so then each one is asked by itself.
   */
  async commentsSince(keys: string[], sinceMs: number, now = Date.now()): Promise<TicketComment[]> {
    const ok = keys.filter((k) => /^[A-Z][A-Z0-9_]*-\d+$/.test(k));
    const out: TicketComment[] = [];
    // relative, because an absolute JQL date is read in the time zone of the account
    const minutes = Math.max(1, Math.ceil((now - sinceMs) / 60_000) + 1);
    for (let i = 0; i < ok.length; i += 100) {
      const part = ok.slice(i, i + 100);
      let changed = part;
      if (sinceMs > 0) try {
        changed = (await this.search(`key in (${part.join(', ')}) AND updated >= -${minutes}m`)).map((x) => x.key);
      } catch (e) {
        if (!(e instanceof JiraError) || e.status !== 400) throw e;
      }
      for (const key of changed) {
        type C = { id: string; author?: { displayName?: string; accountId?: string }; body?: unknown; created: string; updated?: string; properties?: { key: string }[] };
        let r: { comments: C[] };
        try {
          r = await this.request('GET', `/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=50&expand=properties`);
        } catch (e) { if (e instanceof JiraError && e.status === 404) continue; throw e; }
        for (const c of r.comments) {
          const at = Date.parse(c.created);
          const last = Date.parse(c.updated ?? c.created);
          if (c.properties?.some((p) => p.key === PROP) || last < sinceMs) continue; // core's own, or known
          out.push({ key, id: c.id, author: c.author?.displayName ?? c.author?.accountId ?? 'someone', text: adfText(c.body).trim(), at, ...(last > at ? { edited: last } : {}) });
        }
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /** File a new issue; its key and link. A server error is not retried: the issue may exist already. */
  async createIssue(project: string, issueType: string, summary: string, description: string, labels?: string[]): Promise<{ key: string; url: string }> {
    const r = await this.request<{ key: string }>('POST', '/rest/api/3/issue', {
      // a Jira label has no spaces
      fields: { project: { key: project }, issuetype: { name: issueType }, summary: summary.slice(0, 254), description: toAdf(description), ...(labels?.length ? { labels: labels.map((l) => l.replace(/\s+/g, '-')) } : {}) },
    });
    if (!r?.key) throw new JiraError('Jira POST /rest/api/3/issue: no key in the answer', 0);
    return { key: r.key, url: `${this.o.site.replace(/\/$/, '')}/browse/${r.key}` };
  }

  /** Every issue the JQL selects, following nextPageToken. */
  async search(jql: string, pageSize = 50): Promise<JiraIssue[]> {
    const out: JiraIssue[] = [];
    let token: string | undefined;
    do {
      const r = await this.request<{ issues: { key: string; fields: Record<string, unknown> }[]; nextPageToken?: string; isLast?: boolean }>('POST', '/rest/api/3/search/jql', {
        jql, maxResults: pageSize, fields: ['summary', 'description', 'reporter', 'status', 'updated', 'labels'], ...(token ? { nextPageToken: token } : {}),
      });
      for (const i of r.issues) {
        const f = i.fields as { summary?: string; description?: unknown; reporter?: { displayName?: string; accountId?: string }; status?: { name?: string }; updated?: string; labels?: string[] };
        out.push({
          key: i.key, summary: f.summary ?? '', description: adfText(f.description).trim(),
          ...(f.reporter ? { reporter: f.reporter.accountId ?? f.reporter.displayName } : {}),
          ...(f.status?.name ? { status: f.status.name } : {}),
          ...(f.updated ? { updated: f.updated } : {}),
          labels: f.labels ?? [],
        });
      }
      token = r.isLast === false || (r.isLast === undefined && r.nextPageToken) ? r.nextPageToken : undefined;
    } while (token);
    return out;
  }
}

/** Plain text to ADF: blank lines split paragraphs, single newlines become hard breaks. */
export function toAdf(text: string): unknown {
  const paras = text.trim().split(/\n{2,}/).map((p) => ({
    type: 'paragraph',
    content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
  }));
  return { type: 'doc', version: 1, content: paras };
}

const PROP = 'devops-operator';

export interface OncePort { markPosted(key: string, ttlMs?: number): boolean }

/** Posting back to Jira (SPEC §6.2). Every write is keyed, so a retry or a restart never posts twice. */
export class JiraPoster {
  constructor(private readonly c: JiraClient, private readonly once: OncePort) {}

  /**
   * A comment carries an invisible entity property with its once key. If the process dies between the post and
   * `markPosted`, the next attempt finds the property on the issue and does not post again.
   */
  async comment(issue: string, onceKey: string, text: string): Promise<'posted' | 'already'> {
    if (await this.findComment(issue, onceKey)) {
      this.once.markPosted(`jira:${onceKey}`);
      return 'already';
    }
    await this.c.request('POST', `/rest/api/3/issue/${encodeURIComponent(issue)}/comment`, { body: toAdf(text), properties: [{ key: PROP, value: { once: onceKey } }] });
    this.once.markPosted(`jira:${onceKey}`);
    return 'posted';
  }

  private async findComment(issue: string, onceKey: string): Promise<boolean> {
    let startAt = 0;
    for (;;) {
      const r = await this.c.request<{ comments: { properties?: { key: string; value: { once?: string } }[] }[]; total: number }>(
        'GET', `/rest/api/3/issue/${encodeURIComponent(issue)}/comment?expand=properties&startAt=${startAt}&maxResults=100`);
      if (r.comments.some((c) => c.properties?.some((p) => p.key === PROP && p.value?.once === onceKey))) return true;
      startAt += r.comments.length;
      if (!r.comments.length || startAt >= r.total) return false;
    }
  }

  /** Move the issue by transition or status name (case-insensitive); the id is looked up, never hard-coded. Already there is fine. */
  async transition(issue: string, to: string): Promise<'moved' | 'already'> {
    const cur = await this.c.request<{ fields: { status?: { name?: string } } }>('GET', `/rest/api/3/issue/${encodeURIComponent(issue)}?fields=status`);
    if (cur.fields.status?.name?.toLowerCase() === to.toLowerCase()) return 'already';
    const r = await this.c.request<{ transitions: { id: string; name: string; to?: { name?: string } }[] }>('GET', `/rest/api/3/issue/${encodeURIComponent(issue)}/transitions`);
    const t = r.transitions.find((x) => x.name.toLowerCase() === to.toLowerCase() || x.to?.name?.toLowerCase() === to.toLowerCase());
    if (!t) throw new JiraError(`no transition to "${to}" from ${cur.fields.status?.name ?? 'the current status'} (have: ${r.transitions.map((x) => x.name).join(', ')})`, 409);
    await this.c.request('POST', `/rest/api/3/issue/${encodeURIComponent(issue)}/transitions`, { transition: { id: t.id } });
    return 'moved';
  }

  /**
   * Log work once per key; time is rounded up to whole minutes. The key is taken before the post: a crash in between
   * loses one worklog rather than doubling the team's hours.
   */
  async worklog(issue: string, onceKey: string, seconds: number, comment: string, started: Date): Promise<'logged' | 'already'> {
    if (!this.once.markPosted(`jira-worklog:${onceKey}`)) return 'already';
    const secs = Math.max(60, Math.ceil(seconds / 60) * 60);
    const ts = started.toISOString().replace('Z', '+0000');
    await this.c.request('POST', `/rest/api/3/issue/${encodeURIComponent(issue)}/worklog?notifyUsers=false`, { timeSpentSeconds: secs, started: ts, comment: toAdf(comment) });
    return 'logged';
  }
}

function jiraMessages(text: string): string {
  try {
    const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
    return [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})].join('; ').slice(0, 300);
  } catch {
    return '';
  }
}

export interface IntakeSink { intake(t: Ticket, source?: string): unknown }

/** One poll: new keys go to the operator once; keys seen before are skipped by the operator's `seen` table. */
export async function pollJira(client: JiraClient, jql: string, sink: IntakeSink, source: string): Promise<{ found: number; picked: string[] }> {
  const issues = await client.search(jql);
  const picked: string[] = [];
  for (const i of issues) {
    const t = sink.intake({ key: i.key, title: i.summary, ...(i.description ? { body: i.description } : {}), ...(i.reporter ? { requester: i.reporter } : {}) }, source);
    if (t) picked.push(i.key);
  }
  return { found: issues.length, picked };
}
