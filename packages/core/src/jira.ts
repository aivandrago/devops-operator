/**
 * Jira Cloud connector (SPEC §6): REST v3. Intake polls the Intake's JQL; every new key becomes a task once (`seen`).
 * The token is core-held (`heldBy: core`): it is read from the keychain by the connector and never reaches a worker.
 */
import type { Ticket } from './operator.js';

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
      if ((r.status === 429 || r.status >= 500) && attempt < max) {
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
