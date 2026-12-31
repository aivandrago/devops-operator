/**
 * A ticket tracker as the core loop sees it: Jira and Linear are the same to the daemon. One per Intake.
 */
import { JiraClient, JiraError, JiraPoster, type FetchLike, type JiraFullIssue, type OncePort } from './jira.js';
import { SigninError, type PersonCredential } from './person-signins.js';
import type { Operator, Ticket } from './operator.js';
import type { PollerCall } from './pollers.js';

export type PolledTicket = Ticket;

export interface TicketComment { key: string; id: string; author: string; text: string; at: number; /** Set when it was changed after it was written. */ edited?: number }

export interface Tracker {
  /** The intake's `seen` source and the ticket's origin, e.g. `jira:platform-jira`, `linear:ops`. */
  source: string;
  name: string;
  poll(): Promise<PolledTicket[]>;
  /** Keyed: the same once key never posts twice, also after a crash. */
  comment(key: string, onceKey: string, text: string): Promise<'posted' | 'already'>;
  /**
   * The same comment under a person's own name (their sign-in, My sign-ins), on that person's own Send only; the id of
   * the comment is kept so a read of the ticket knows it as dop's own. Absent: this tracker cannot post as a person.
   */
  commentAs?(key: string, onceKey: string, text: string, as: PersonCredential): Promise<{ status: 'posted' | 'already'; id?: string }>;
  transition(key: string, to: string): Promise<'moved' | 'already'>;
  /**
   * Is this ticket still the intake's (open, and still selected: Gitea's label)? Asked by core for a ticket whose task
   * is not finished but which a poll no longer found; a closed or unlabelled one stops its task. Absent: never asked.
   */
  still?(key: string): Promise<{ open: boolean; selected: boolean; by?: string }>;
  /** Comments written or edited on these tickets since then, oldest first. One small question when nothing changed. */
  comments?(keys: string[], sinceMs: number): Promise<TicketComment[]>;
  /**
   * The whole ticket for its task page (Jira): the description as Markdown, every comment (all pages), its files. Core
   * asks it for one ticket at a time: when it comes in, when a comment is heard, when the tracker's webhook says so.
   */
  full?(key: string): Promise<JiraFullIssue>;
  /** The bytes of one file of a ticket, refused above maxBytes. */
  attachment?(id: string, maxBytes: number): Promise<Buffer>;
  /** The id of the comment core posts for a once key, when the tracker has no other mark for core's own comments. */
  ownCommentId?(key: string, onceKey: string): string;
  /** Status a done ticket is moved to; left as it is when unset. */
  doneStatus?: string;
  /** Poll at most this often (default: every tick). */
  everyMs?: number;
  /** Settings → Operators: no polling while this returns false. */
  enabled?: () => boolean;
  /** Why it is not polled now (off in Settings, no connection), for the Pollers page; undefined while it is on. */
  off?: () => string | undefined;
  /** The gitea Intake that lists this repository among others (SPEC §5.20): its document, and the name a rule may give. */
  via?: string;
  /** Its settings in the dashboard (a `#config/Intake/…` link). */
  settings?: string;
  /** For the Pollers page: the calls one look makes, and the calls of the comment reader. */
  api?: { poll: PollerCall[]; comments?: PollerCall[] };
  /**
   * What a poller pod needs to read this tracker for core (DOP_POLLERS=external): the Intake's spec and the root secret
   * of its connection. Asked only when core hands the intake to a pod; never written anywhere.
   */
  remote?(): Promise<Omit<RemoteIntake, 'id' | 'source' | 'everyMs' | 'comments'>>;
  /** Where `create` files a new issue, for people: "Jira project PLAT", "Linear team OPS", "Gitea acme/infra". */
  fileIn?: string;
  /** File a new issue (a Recurring work proposal, SPEC §5.11). Not retried after a server error: it may exist already. */
  create?(draft: TicketDraft): Promise<FiledTicket>;
  /**
   * Filing with a rule's own choices (the auto-filing rule, SPEC §5.11.3): another project or issue type, labels.
   * Undefined when it cannot file with them (a Jira intake that names no project).
   */
  filer?(o: FileOptions): Filer | undefined;
  /** Gitea: the repository it reads (`owner/name`) and the labels that select an issue, so a finding's ticket can be filed for it (SPEC §5.11.4). */
  repository?: string;
  labels?: string[];
  /** The state of a ticket and of the pull request its task opened: open, pr (open), merged, closed. */
  ticketState?(key: string, pr?: { repo: string; number: number }): Promise<'open' | 'pr' | 'merged' | 'closed'>;
}

/** One intake as a poller pod gets it: enough to read it, nothing to write with (it never comments or moves a ticket). */
export interface RemoteIntake {
  /** Its Pollers id, `intake:<source>`. */
  id: string;
  source: string;
  intake: string;
  /** The Intake resource's spec: type, site, jql, repository, labels… (no secret in it). */
  spec: Record<string, unknown>;
  /** The root secret of its connection, as the tracker client reads it. Only a poller token gets it. */
  auth: string;
  everyMs: number;
  /** Comments to read now: which tickets, from when (core keeps the cursor). */
  comments?: { firstLook: string[]; known: string[]; since: number; at: number };
}

export interface TicketDraft { summary: string; description: string }
export interface FiledTicket {
  key: string;
  url?: string;
  /** The labels the ticket got, when the tracker reports them (Linear: found or created). */
  labels?: string[];
  /** What the tracker did besides: a label created, or left out and why (audited with the ticket). */
  note?: string;
}
export interface FileOptions { project?: string; issueType?: string; labels?: string[] }
export interface Filer { fileIn: string; create(draft: TicketDraft): Promise<FiledTicket> }

/** The tracker a proposal is filed in: Jira first, then Linear, then Gitea; only one that is on and can file. */
export function ticketTracker(trackers: Tracker[]): Tracker | undefined {
  const rank = (t: Tracker) => ['Jira', 'Linear', 'Gitea'].indexOf(t.name);
  return trackers.filter((t) => t.create && t.fileIn && (t.enabled?.() ?? true)).sort((a, b) => rank(a) - rank(b))[0];
}

/** The one project a JQL selects (`project = PLAT`, `project in (PLAT)`), if it names exactly one. */
export function jqlProject(jql: string): string | undefined {
  const m = [...jql.matchAll(/\bproject\s*(?:=\s*"?([A-Za-z][A-Za-z0-9_]*)"?|in\s*\(\s*"?([A-Za-z][A-Za-z0-9_]*)"?\s*\))/gi)];
  return m.length === 1 ? (m[0]![1] ?? m[0]![2])!.toUpperCase() : undefined;
}

/** What the Jira intake asks (Jira Cloud REST API v3), for the Pollers page. */
export const JIRA_API: NonNullable<Tracker['api']> = {
  poll: [{ method: 'POST', path: '/rest/api/3/search/jql', note: 'the intake\'s JQL; summary, description, reporter, status, labels; 50 a page' }],
  comments: [
    { method: 'POST', path: '/rest/api/3/search/jql', note: 'key in (<open tickets>) AND updated >= -<minutes>m: which of them changed' },
    { method: 'GET', path: '/rest/api/3/issue/{key}/comment?orderBy=-created&maxResults=50&expand=properties', note: 'only for a ticket that changed, or one seen for the first time' },
  ],
};

export function jiraTracker(client: JiraClient, o: { source: string; jql: string; once: OncePort; poster?: JiraPoster; doneStatus?: string; everyMs?: number; enabled?: () => boolean; off?: () => string | undefined; settings?: string; project?: string; issueType?: string; fetch?: FetchLike }): Tracker {
  const poster = o.poster ?? new JiraPoster(client, o.once);
  const commentAs = async (key: string, onceKey: string, text: string, as: PersonCredential) => {
    const cloud = as.cloudFor(client.site);
    if (!cloud) throw new SigninError('jira', 'no-site', `Your Jira sign-in does not reach ${client.site}: connect it again with an Atlassian account that has that site, or send as dop instead`);
    const mine = new JiraClient({ site: client.site, auth: async () => '', bearer: { token: () => as.token(), base: `https://api.atlassian.com/ex/jira/${cloud}` }, ...(o.fetch ? { fetch: o.fetch } : {}) });
    try { return await poster.post(key, onceKey, text, mine); } catch (e) {
      if (e instanceof SigninError) throw e;
      if (e instanceof JiraError && e.status === 401) throw as.refused('Jira answered 401');
      if (e instanceof JiraError && e.status === 403) throw new SigninError('jira', 'refused', `Jira refused the comment from your account (403): you may not comment on ${key} as yourself. Send as dop instead?`);
      throw e;
    }
  };
  const project = o.project ?? jqlProject(o.jql);
  return {
    ...(project ? { fileIn: `Jira project ${project}`, create: (d: TicketDraft) => client.createIssue(project, o.issueType ?? 'Task', d.summary, d.description) } : {}),
    filer: (f) => {
      const p = f.project ?? project;
      return p ? { fileIn: `Jira project ${p}`, create: (d) => client.createIssue(p, f.issueType ?? o.issueType ?? 'Task', d.summary, d.description, f.labels) } : undefined;
    },
    source: o.source, name: 'Jira', api: JIRA_API,
    ...(o.doneStatus ? { doneStatus: o.doneStatus } : {}), ...(o.everyMs ? { everyMs: o.everyMs } : {}), ...(o.enabled ? { enabled: o.enabled } : {}),
    ...(o.off ? { off: o.off } : {}), ...(o.settings ? { settings: o.settings } : {}),
    poll: async () => (await client.search(o.jql)).map((i) => ({ key: i.key, title: i.summary, ...(i.description ? { body: i.description } : {}), ...(i.reporter ? { requester: i.reporter } : {}) })),
    comment: (key, onceKey, text) => poster.comment(key, onceKey, text),
    commentAs,
    transition: (key, to) => poster.transition(key, to),
    comments: (keys, sinceMs) => client.commentsSince(keys, sinceMs),
    full: (key) => client.fullIssue(key),
    attachment: (id, max) => client.attachmentContent(id, max),
  };
}

/** One poll: new tickets go to the operator once. A key another tracker already uses is refused, never mixed up. */
export async function pollTracker(t: Tracker, op: Pick<Operator, 'intake'>, owner: (key: string) => string | undefined): Promise<{ found: number; picked: string[]; clashes: string[]; keys: string[] }> {
  return takeTickets(t, await t.poll(), op, owner);
}

/** Tickets a poll found (here, or in a poller pod): the same rules either way. */
export function takeTickets(t: Pick<Tracker, 'source'>, tickets: PolledTicket[], op: Pick<Operator, 'intake'>, owner: (key: string) => string | undefined): { found: number; picked: string[]; clashes: string[]; keys: string[] } {
  const picked: string[] = [];
  const clashes: string[] = [];
  for (const x of tickets) {
    const has = owner(x.key);
    if (has && has !== t.source) { clashes.push(`${x.key} (${has})`); continue; }
    if (op.intake(x, t.source)) picked.push(x.key);
  }
  return { found: tickets.length, picked, clashes, keys: tickets.map((x) => x.key) };
}
