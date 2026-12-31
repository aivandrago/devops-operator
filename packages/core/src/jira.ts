/**
 * Jira Cloud connector (SPEC §6): REST v3. Intake polls the Intake's JQL; every new key becomes a task once (`seen`).
 * The token is core-held (`heldBy: core`): it is read from the keychain by the connector and never reaches a worker.
 */
import type { Ticket } from './operator.js';
import type { TicketComment } from './tracker.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string>; arrayBuffer?(): Promise<ArrayBuffer> }>;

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
  /**
   * A person's own OAuth 2.0 (3LO) sign-in (person-signins.ts): its access token instead of `auth`, and the address
   * Atlassian answers it on (`https://api.atlassian.com/ex/jira/<cloud id>`) instead of the site.
   */
  bearer?: { token: () => Promise<string>; base: string };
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

/** A file on an issue (fields.attachment): images in the description and in comments are files of the issue too. */
export interface JiraAttachment { id: string; filename: string; mimeType: string; size: number; author?: string; created?: number }

/**
 * Atlassian Document Format to Markdown, for people (the task page): headings, lists, code with its language, quotes,
 * tables, links, marks, panels, mentions, task lists. A picture of the issue becomes `![name](attachment:<id>)` (found by
 * its file name among the issue's attachments); one that is not an attachment stays its name; an external picture is a
 * link only, never loaded.
 */
export function adfMarkdown(node: unknown, attachments: JiraAttachment[] = []): string {
  const byName = new Map<string, JiraAttachment>();
  for (const a of [...attachments].sort((x, y) => (x.created ?? 0) - (y.created ?? 0))) byName.set(a.filename, a);
  type N = { type?: string; text?: string; content?: N[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; attrs?: Record<string, unknown> };
  const esc = (s: string) => s.replace(/([\\`*_[\]])/g, '\\$1');
  const kids = (n: N, sep = '') => (n.content ?? []).map((c) => walk(c)).join(sep);
  const media = (a: Record<string, unknown> = {}): string => {
    const name = String(a.alt ?? a.__fileName ?? a.fileName ?? '').trim();
    if (a.type === 'external' && typeof a.url === 'string' && /^https:\/\//.test(a.url)) return `[${esc(name || 'picture')}](${a.url})`;
    const hit = name ? byName.get(name) : undefined;
    if (hit) return `![${esc(hit.filename)}](attachment:${hit.id})`;
    return name ? `[attachment: ${esc(name)}]` : '[attachment]';
  };
  const inline = (n: N): string => {
    let t = esc(n.text ?? '');
    if (!t) return '';
    for (const m of n.marks ?? []) {
      if (m.type === 'code') t = `\`${(n.text ?? '').replace(/`/g, "'")}\``;
      else if (m.type === 'strong') t = `**${t}**`;
      else if (m.type === 'em') t = `_${t}_`;
      else if (m.type === 'strike') t = `~~${t}~~`;
      else if (m.type === 'link' && typeof m.attrs?.href === 'string') t = /^(https?:|mailto:)/.test(m.attrs.href) ? `[${t}](${m.attrs.href})` : t;
    }
    return t;
  };
  const list = (n: N, ordered: boolean): string => (n.content ?? []).map((li, i) => {
    const body = walk(li).trim().split('\n');
    const mark = ordered ? `${i + 1}. ` : '- ';
    return [mark + (body[0] ?? ''), ...body.slice(1).map((l) => (l ? `   ${l}` : l))].join('\n');
  }).join('\n');
  const cell = (c: N) => kids(c, ' ').replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim();
  const walk = (n: N): string => {
    if (n == null) return '';
    if (typeof n === 'string') return n;
    switch (n.type) {
      case 'doc': return kids(n, '\n\n');
      case 'text': return inline(n);
      case 'hardBreak': return '\n';
      case 'paragraph': return kids(n);
      case 'heading': return `${'#'.repeat(Math.min(6, Math.max(1, Number(n.attrs?.level ?? 1))))} ${kids(n)}`;
      case 'bulletList': return list(n, false);
      case 'orderedList': return list(n, true);
      case 'listItem': return kids(n, '\n');
      case 'taskList': return (n.content ?? []).map((x) => `- [${x.attrs?.state === 'DONE' ? 'x' : ' '}] ${kids(x).trim()}`).join('\n');
      case 'decisionList': return (n.content ?? []).map((x) => `- Decision: ${kids(x).trim()}`).join('\n');
      case 'codeBlock': { const code = (n.content ?? []).map((x) => x.text ?? '').join(''); return `\`\`\`${typeof n.attrs?.language === 'string' ? n.attrs.language.replace(/[^\w+#.-]/g, '') : ''}\n${code.replace(/```/g, "'''")}\n\`\`\``; }
      case 'blockquote': return kids(n, '\n\n').split('\n').map((l) => `> ${l}`).join('\n');
      case 'panel': return kids(n, '\n\n').split('\n').map((l, i) => `> ${i === 0 && n.attrs?.panelType ? `**${String(n.attrs.panelType)}:** ` : ''}${l}`).join('\n');
      case 'expand': case 'nestedExpand': return `${n.attrs?.title ? `**${esc(String(n.attrs.title))}**\n\n` : ''}${kids(n, '\n\n')}`;
      case 'rule': return '---';
      case 'mention': return esc(String(n.attrs?.text ?? '@someone'));
      case 'emoji': return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
      case 'status': return `[${esc(String(n.attrs?.text ?? ''))}]`;
      case 'date': { const ms = Number(n.attrs?.timestamp); return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : ''; }
      case 'inlineCard': case 'blockCard': case 'embedCard': { const u = n.attrs?.url; return typeof u === 'string' && /^https?:\/\//.test(u) ? u : ''; }
      case 'mediaSingle': case 'mediaGroup': case 'mediaInline': return n.type === 'mediaInline' ? media(n.attrs) : (n.content ?? []).map((m) => media(m.attrs)).join('\n');
      case 'media': return media(n.attrs);
      case 'table': {
        const rows = (n.content ?? []).map((r) => (r.content ?? []).map(cell));
        if (!rows.length) return '';
        const w = Math.max(...rows.map((r) => r.length));
        const pad = (r: string[]) => `| ${[...r, ...Array(w - r.length).fill('')].join(' | ')} |`;
        return [pad(rows[0]!), `|${' --- |'.repeat(w)}`, ...rows.slice(1).map(pad)].join('\n');
      }
      default: return kids(n);
    }
  };
  return walk(node as N).replace(/\n{3,}/g, '\n\n').trim();
}

/** The largest comment or description text kept, in characters; a longer one ends with TRUNCATED. */
export const TEXT_MAX = 64 * 1024;
export const TRUNCATED = '\n\n… (truncated: the rest is in the ticket)';
export const capText = (s: string, max = TEXT_MAX): string => (s.length > max ? `${s.slice(0, max - TRUNCATED.length)}${TRUNCATED}` : s);

/** A comment of the issue as people read it: Markdown, every page of them. */
export interface JiraComment { id: string; author: string; /** Plain text, as the comment reader gives it (the same text a poll reads). */ text: string; markdown: string; at: number; edited?: number; own: boolean }
/** The whole issue for the task page: the description in Markdown, every comment, the files. */
export interface JiraFullIssue { key: string; summary: string; description: string; status?: string; updated?: string; attachments: JiraAttachment[]; comments: JiraComment[]; url: string; truncated?: boolean }

export class JiraClient {
  private readonly f: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: JiraOptions) {
    this.f = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    if (!/^https:\/\/[^/]+$/.test(o.site.replace(/\/$/, ''))) throw new Error(`Jira site must be https://host, not ${o.site}`);
    if (o.bearer && !/^https:\/\/api\.atlassian\.com\/ex\/jira\/[A-Za-z0-9-]+$/.test(o.bearer.base)) throw new Error('a Jira OAuth sign-in answers on https://api.atlassian.com/ex/jira/<cloud id>');
  }

  /** The site this client works on (`https://acme.atlassian.net`). */
  get site(): string { return this.o.site.replace(/\/$/, ''); }

  /** One call with the retries of a read; the answer as it came (status 4xx/5xx after the retries is the caller's). */
  private async send(method: string, path: string, body?: unknown, accept = 'application/json'): Promise<Awaited<ReturnType<FetchLike>>> {
    const authz = this.o.bearer ? `Bearer ${await this.o.bearer.token()}` : `Basic ${Buffer.from(await this.o.auth()).toString('base64')}`;
    const base = this.o.bearer ? this.o.bearer.base : this.o.site.replace(/\/$/, '');
    const max = this.o.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const r = await this.f(`${base}${path}`, {
        method,
        headers: { Authorization: authz, Accept: accept, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      // 429: Jira did nothing, so any call may be sent again. 5xx: a write may have happened, so only reads are retried.
      const read = method === 'GET' || path.startsWith('/rest/api/3/search/');
      if ((r.status === 429 || (r.status >= 500 && read)) && attempt < max) {
        const ra = Number(r.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      return r;
    }
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.send(method, path, body);
    const text = await r.text();
    // never echo the request: the error carries the status and Jira's own messages only
    if (r.status >= 400) throw new JiraError(`Jira ${method} ${path.split('?')[0]}: ${r.status} ${jiraMessages(text)}`, r.status);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** The site's link to an issue. */
  browse(key: string): string { return `${this.o.site.replace(/\/$/, '')}/browse/${key}`; }

  /** The files of an issue (fields.attachment). */
  async attachments(key: string): Promise<JiraAttachment[]> {
    const r = await this.request<{ fields?: { attachment?: unknown[] } }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=attachment`);
    return parseAttachments(r.fields?.attachment);
  }

  /**
   * Every comment of an issue, oldest first, all pages (100 a page, at most `maxPages`): Markdown with the issue's
   * pictures, and the plain text the comment reader gives. Core's own are marked `own`.
   */
  async allComments(key: string, attachments: JiraAttachment[] = [], maxPages = 50): Promise<{ comments: JiraComment[]; truncated: boolean }> {
    const out: JiraComment[] = [];
    let startAt = 0;
    for (let page = 0; ; page++) {
      if (page >= maxPages) return { comments: out, truncated: true };
      type C = { id: string; author?: { displayName?: string; accountId?: string }; body?: unknown; created: string; updated?: string; properties?: { key: string }[] };
      const r = await this.request<{ comments: C[]; total?: number }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=created&startAt=${startAt}&maxResults=100&expand=properties`);
      for (const c of r.comments ?? []) {
        const at = Date.parse(c.created);
        const last = Date.parse(c.updated ?? c.created);
        out.push({ id: String(c.id), author: c.author?.displayName ?? c.author?.accountId ?? 'someone', text: capText(adfText(c.body).trim()), markdown: capText(adfMarkdown(c.body, attachments)), at, ...(last > at ? { edited: last } : {}), own: !!c.properties?.some((p) => p.key === PROP) });
      }
      startAt += (r.comments ?? []).length;
      if (!(r.comments ?? []).length || startAt >= (r.total ?? 0)) return { comments: out, truncated: false };
    }
  }

  /** The whole issue: description in Markdown, its files, every comment. */
  async fullIssue(key: string): Promise<JiraFullIssue> {
    const r = await this.request<{ key: string; fields: { summary?: string; description?: unknown; status?: { name?: string }; updated?: string; attachment?: unknown[] } }>(
      'GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,updated,attachment`);
    const attachments = parseAttachments(r.fields?.attachment);
    const c = await this.allComments(key, attachments);
    return {
      key: r.key ?? key, summary: r.fields?.summary ?? '', description: capText(adfMarkdown(r.fields?.description, attachments)),
      ...(r.fields?.status?.name ? { status: r.fields.status.name } : {}), ...(r.fields?.updated ? { updated: r.fields.updated } : {}),
      attachments, comments: c.comments, url: this.browse(key), ...(c.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * The bytes of one attachment (GET /rest/api/3/attachment/content/{id}; Jira answers with a redirect to the file,
   * which fetch follows). Refused above `maxBytes`, by its Content-Length and by what came.
   */
  async attachmentContent(id: string, maxBytes: number): Promise<Buffer> {
    if (!/^\d+$/.test(id)) throw new JiraError('an attachment id is a number', 400);
    const r = await this.send('GET', `/rest/api/3/attachment/content/${id}`, undefined, '*/*');
    if (r.status >= 400) throw new JiraError(`Jira GET /rest/api/3/attachment/content/${id}: ${r.status} ${jiraMessages(await r.text())}`, r.status);
    const len = Number(r.headers.get('content-length'));
    if (Number.isFinite(len) && len > maxBytes) throw new JiraError(`attachment ${id}: ${len} bytes, more than ${maxBytes}`, 413);
    const buf = r.arrayBuffer ? Buffer.from(await r.arrayBuffer()) : Buffer.from(await r.text(), 'binary');
    if (buf.length > maxBytes) throw new JiraError(`attachment ${id}: more than ${maxBytes} bytes`, 413);
    return buf;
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
    return (await this.post(issue, onceKey, text)).status;
  }

  /**
   * The same, with the id of the comment. `as`: a person's own sign-in posts it (their name on it); the look for a
   * comment posted before stays with the service account, which reads every comment (the person's scopes only write).
   * The comment carries the same property either way, so every read knows it as dop's own.
   */
  async post(issue: string, onceKey: string, text: string, as?: JiraClient): Promise<{ status: 'posted' | 'already'; id?: string }> {
    const known = await this.findComment(issue, onceKey);
    if (known) {
      this.once.markPosted(`jira:${onceKey}`);
      return { status: 'already', id: known };
    }
    const r = await (as ?? this.c).request<{ id?: string } | undefined>('POST', `/rest/api/3/issue/${encodeURIComponent(issue)}/comment`, { body: toAdf(text), properties: [{ key: PROP, value: { once: onceKey } }] });
    this.once.markPosted(`jira:${onceKey}`);
    return { status: 'posted', ...(r?.id ? { id: String(r.id) } : {}) };
  }

  private async findComment(issue: string, onceKey: string): Promise<string | undefined> {
    let startAt = 0;
    for (;;) {
      const r = await this.c.request<{ comments: { id?: string; properties?: { key: string; value: { once?: string } }[] }[]; total: number }>(
        'GET', `/rest/api/3/issue/${encodeURIComponent(issue)}/comment?expand=properties&startAt=${startAt}&maxResults=100`);
      const hit = r.comments.find((c) => c.properties?.some((p) => p.key === PROP && p.value?.once === onceKey));
      if (hit) return String(hit.id ?? 'known');
      startAt += r.comments.length;
      if (!r.comments.length || startAt >= r.total) return undefined;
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

/** fields.attachment as Jira gives it. */
export function parseAttachments(v: unknown): JiraAttachment[] {
  if (!Array.isArray(v)) return [];
  type A = { id?: unknown; filename?: unknown; mimeType?: unknown; size?: unknown; author?: { displayName?: string; accountId?: string }; created?: string };
  return (v as A[]).filter((a) => /^\d+$/.test(String(a.id ?? ''))).map((a) => ({
    id: String(a.id), filename: String(a.filename ?? `attachment-${String(a.id)}`).slice(0, 255), mimeType: String(a.mimeType ?? 'application/octet-stream').slice(0, 100), size: Number(a.size) || 0,
    ...(a.author ? { author: a.author.displayName ?? a.author.accountId ?? 'someone' } : {}), ...(a.created && Number.isFinite(Date.parse(a.created)) ? { created: Date.parse(a.created) } : {}),
  }));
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
