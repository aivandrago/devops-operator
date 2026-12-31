/**
 * What a person does with a finding (SPEC §5.11.5): Mute it, file a Ticket for it, or Fix it. The same three actions
 * on every finding card (Ward, FinOps, alerts, the flow scan's themes and bottlenecks), one at a time or in bulk.
 *
 * - Mute: a reason and how long (1, 7 or 30 days, until it changes, for good). A muted finding leaves the Inbox and the
 *   proposals and shows in a "Muted" fold with who, why and until when. "Until it changes" ends by itself when the
 *   finding's fingerprint (Ward's signature, else its severity) is no longer the one it had. For a Ward finding the
 *   person may also ask for the mute in the cluster: a task proposes Ward's ignore annotation as a pull request.
 * - Ticket: an issue in a Gitea repository an intake reads (picked from the finding's service and its repositories in
 *   the knowledge tree; the person confirms or picks another), with that intake's label, so the intake works it. One
 *   finding gets one ticket: the finding is taken before the tracker is asked (FindingFiler), and its key keeps the link.
 * - Fix: a dop task right away. A finding about a service whose repository is known goes Ticket → intake → pull
 *   request (the ticket filed first in that repository, when an intake reads it). A finding about a server, a cluster or
 *   an alert that no repository keeps (a full disk, a node down) is an ops task (OPS-n) in dop itself: read-only
 *   diagnosis on the server or the cluster, then each change proposed as one exact command a person approves (W1).
 *   Nothing reaches a cluster or a server without the approvals its steps need.
 *
 * Only a person signed in to the dashboard (or a terminal a person signed in) acts here: that click is the person's
 * decision. An API token, an MCP token or the Hyperhands service is refused (SPEC §5.11.5).
 */
import type { Finding, FindingLink, FindingMute, StateStore } from '@devops-operator/state';
import { findingSeverity } from './autofile.js';
import { scopedMuteOf } from './finding-quick.js';
import { findingTicketDraft } from './flowscan.js';
import { serviceOf, type KnowledgeTree } from './knowledge.js';
import type { TicketDraft, Tracker } from './tracker.js';

const DAY = 86_400_000;
export const MUTE_FOR = { '1d': DAY, '7d': 7 * DAY, '30d': 30 * DAY, changed: null, forever: null } as const;
export type MuteFor = keyof typeof MUTE_FOR;
export const isMuteFor = (x: unknown): x is MuteFor => typeof x === 'string' && Object.hasOwn(MUTE_FOR, x);
export const MUTE_TEXT: Record<MuteFor, string> = { '1d': '1 day', '7d': '7 days', '30d': '30 days', changed: 'until it changes', forever: 'for good' };

/** What "until it changes" watches: Ward's signature (severity, exposure, message), else the alert's or finding's severity. */
export function findingFingerprint(f: Pick<Finding, 'kind' | 'key' | 'figure' | 'hours' | 'data'>): string {
  if (typeof f.data.sig === 'string') return f.data.sig;
  const level = typeof f.data.level === 'string' ? f.data.level : '';
  return `${findingSeverity(f)}${level ? `|${level}` : ''}`;
}

/** A Ward finding: it can also be muted in the cluster (Ward's ignore annotation, through a pull request). */
export const isWard = (f: Pick<Finding, 'data'>) => typeof f.data.ward === 'string';

export interface MuteView extends FindingMute { forText: string }

/** The mutes of one profile: active ones, and the ones that end (their time is up, or their finding changed). */
export class FindingMutes {
  constructor(private readonly o: { store: StateStore; workspace: string; now: () => number }) {}

  /** The finding's mute while it holds; one whose time is up or whose finding changed ends here (audited as core). */
  active(f: Pick<Finding, 'kind' | 'key' | 'figure' | 'hours' | 'data' | 'id'> & { title?: string }): FindingMute | undefined {
    // its own mute, else a "Not needed" mute of its rule on its target or everywhere (SPEC §5.11.6)
    const m = this.get(f.key) ?? scopedMuteOf((k) => this.get(k), f);
    if (!m) return undefined;
    const ended = m.until !== null && this.o.now() >= m.until ? 'time' : m.mode === 'changed' && m.fp !== undefined && m.fp !== findingFingerprint(f) ? 'changed' : undefined;
    if (!ended) return m;
    this.o.store.unmuteFinding(this.o.workspace, m.key);
    this.scope?.delete(m.key);
    this.o.store.audit({ actor: 'core', kind: 'finding.unmuted', data: { workspace: this.o.workspace, id: f.id, key: f.key, why: ended === 'time' ? 'its time is up' : 'the finding changed', mutedBy: m.by, reason: m.reason } });
    return undefined;
  }

  /** Mutes of findings that are gone (closed): kept, so a finding that comes back is still muted; shown with the rest. */
  list(): FindingMute[] { return this.scope ? [...this.scope.values()] : this.o.store.listMutes(this.o.workspace); }

  /** The profile's mutes read once for a view that asks about many findings (synchronous: nothing else writes meanwhile). */
  private scope?: Map<string, FindingMute>;
  within<T>(fn: () => T): T {
    if (this.scope) return fn();
    this.scope = new Map(this.o.store.listMutes(this.o.workspace).map((m) => [m.key, m]));
    try { return fn(); } finally { this.scope = undefined; }
  }
  /** A mute by its key (a finding's, or a rule's `scope:…`). */
  get(key: string): FindingMute | undefined { return this.scope ? this.scope.get(key) : this.o.store.getMute(this.o.workspace, key); }

  mute(f: Pick<Finding, 'kind' | 'key' | 'figure' | 'hours' | 'data' | 'id'>, reason: string, mode: MuteFor, by: string): FindingMute {
    const ms = MUTE_FOR[mode];
    const m = this.o.store.muteFinding({ workspace: this.o.workspace, key: f.key, reason, by, at: this.o.now(), until: ms === null ? null : this.o.now() + ms, mode, ...(mode === 'changed' ? { fp: findingFingerprint(f) } : {}) });
    this.scope?.set(m.key, m);
    this.o.store.audit({ actor: by, kind: 'finding.muted', data: { workspace: this.o.workspace, id: f.id, key: f.key, reason, mode, until: m.until } });
    return m;
  }

  unmute(f: Pick<Finding, 'key' | 'id'>, by: string): boolean {
    const m = this.get(f.key);
    if (!m) return false;
    this.o.store.unmuteFinding(this.o.workspace, f.key);
    this.scope?.delete(f.key);
    this.o.store.audit({ actor: by, kind: 'finding.unmuted', data: { workspace: this.o.workspace, id: f.id, key: f.key, why: 'a person unmuted it', mutedBy: m.by, reason: m.reason } });
    return true;
  }
}

export const muteView = (m: FindingMute): MuteView => ({ ...m, forText: (MUTE_TEXT as Record<string, string>)[m.mode] ?? m.mode });

// ---------------------------------------------------------------- where a ticket goes
/** A repository a ticket can be filed in: a Gitea intake that is on and can file, and the label its intake reads. */
export interface RepoOption { repo: string; source: string; labels: string[]; suggested: boolean; fileIn: string }

const words = (s: string) => s.toLowerCase();

/** A tree's repositories and its service names with their patterns, made once per tree (a tree does not change once built). */
const namesOf = new WeakMap<KnowledgeTree, { known: string[]; names: { name: string; re: RegExp }[] }>();
function treeNames(tree: KnowledgeTree): { known: string[]; names: { name: string; re: RegExp }[] } {
  let v = namesOf.get(tree);
  if (v) return v;
  const known = new Set<string>();
  for (const s of tree.services.values()) for (const r of s.repos ?? []) known.add(r.repo);
  for (const s of tree.learnedServices.values()) for (const r of s.repos) known.add(r.repo);
  const names = [...new Set([...tree.services.keys(), ...tree.learnedServices.keys()])].filter((n) => n.length > 2)
    .map((name) => ({ name, re: new RegExp(`(^|[^a-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`, 'i') }));
  namesOf.set(tree, (v = { known: [...known], names }));
  return v;
}

/** The text of a finding the service is looked for in: title, subject, namespace, cluster, labels, the operator's source. */
function findingText(f: Pick<Finding, 'title' | 'proposal' | 'data'>): string {
  const d = f.data;
  const labels = d.labels && typeof d.labels === 'object' ? Object.entries(d.labels as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(' ') : '';
  return [f.title, d.subject, d.namespace, d.target, d.cluster, labels, Array.isArray(d.savings) ? d.savings.join(' ') : ''].filter((x) => typeof x === 'string' && x).join('\n');
}

/**
 * The service a finding is about and the repositories that keep it: the service's own rules (alert labels, repositories
 * the text names), else a service whose name the finding names (its subject's namespace, its title).
 */
export function findingService(tree: KnowledgeTree, f: Pick<Finding, 'title' | 'proposal' | 'data'>): { service?: string; why: string; repos: string[] } {
  const text = findingText(f);
  const alertLabels: Record<string, string> = {};
  if (f.data.labels && typeof f.data.labels === 'object') for (const [k, v] of Object.entries(f.data.labels as Record<string, unknown>)) if (typeof v === 'string') alertLabels[k.toLowerCase()] = v;
  const ns = /^[A-Za-z]+ ([a-z0-9-]+)\//.exec(String(f.data.subject ?? ''))?.[1];
  if (ns && !alertLabels.namespace) alertLabels.namespace = ns;
  const { known, names } = treeNames(tree);
  const lower = words(text);
  const mentioned = known.filter((r) => lower.includes(words(r)));
  const m = serviceOf(tree, { key: 'finding', labels: [], alertLabels, mentioned });
  let service = m.service;
  let why = m.why;
  if (!service) {
    const named = names.filter((n) => n.re.test(text)).map((n) => n.name);
    if (named.length === 1) { service = named[0]!; why = `the finding names ${service}`; }
    else if (named.length > 1) why = `it names ${named.join(' and ')}: pick the repository`;
  }
  const repos = service ? [...(tree.services.get(service)?.repos ?? []).map((r) => r.repo), ...(tree.learnedServices.get(service)?.repos ?? []).map((r) => r.repo)] : [];
  return { ...(service ? { service } : {}), why, repos: [...new Set(repos)] };
}

/** The Gitea repositories a ticket can go to (one per intake that is on and files), the service's own first and marked. */
export function repoOptions(trackers: Tracker[], serviceRepos: string[]): RepoOption[] {
  const want = new Set(serviceRepos.map(words));
  const out: RepoOption[] = [];
  for (const t of trackers) {
    if (t.name !== 'Gitea' || !t.repository || !t.filer || !(t.enabled?.() ?? true)) continue;
    if (out.some((o) => words(o.repo) === words(t.repository!))) continue;
    out.push({ repo: t.repository, source: t.source, labels: t.labels ?? [], suggested: want.has(words(t.repository)), fileIn: `Gitea ${t.repository}` });
  }
  return out.sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.repo.localeCompare(b.repo));
}

/** The text of a finding's ticket: the draft of "Create ticket", its evidence and links, and how it came to be filed. */
export function findingTicket(f: Finding, o: { by: string; link?: string; repo: string }): TicketDraft {
  const d = findingTicketDraft(f);
  const ev = Array.isArray(f.data.evidence) ? (f.data.evidence as { path?: string; value?: string }[]).map((e) => `- \`${e.path}\`${e.value ? `: ${e.value}` : ''}`) : [];
  const facts = [
    f.data.subject ? `Subject: ${String(f.data.subject)}` : '', f.data.checkID ? `Check: ${String(f.data.checkID)}` : '', f.data.cluster ? `Cluster: ${String(f.data.cluster)}` : '',
    f.data.source ? `Source: ${String(f.data.source)}` : '', `Severity: ${findingSeverity(f)}`, `Finding: ${f.key} (#${f.id}, seen ${f.seen}×)`,
  ].filter(Boolean);
  return {
    summary: d.summary,
    description: [d.description, '', ...facts, ...(ev.length ? ['', 'Evidence:', ...ev] : []), '',
      'Propose the fix as a pull request to the repository that keeps it. Nothing is applied to a cluster or a server without the approvals its steps need.',
      '', `Filed from dop by ${o.by} (Ticket on the finding card), for the intake of ${o.repo}.`, ...(o.link ? [`dop: ${o.link}`] : [])].join('\n'),
  };
}

/** The body of a task that proposes Ward's ignore annotation for one finding, as a pull request; never applied directly. */
export function wardIgnoreTask(f: Finding, reason: string, by: string): { title: string; body: string } {
  const check = String(f.data.checkID ?? 'all');
  const subject = String(f.data.subject ?? '?');
  const clean = reason.replace(/[\n\r]+/g, ' ').replace(/\s*[;|"]+\s*/g, ', ').trim().slice(0, 200);
  return {
    title: `Mute in the cluster: ${check} on ${subject}`.slice(0, 200),
    body: [
      `${by} muted a Ward Operator finding in dop and asked for the mute in the cluster too.`, '',
      `Subject: ${subject}${f.data.cluster ? ` (cluster ${String(f.data.cluster)})` : ''}`, `Check: ${check}`, `What: ${String(f.data.message ?? f.title)}`, `Why it is accepted: ${clean}`, '',
      `Add this annotation to the subject's manifest, in the repository that keeps it (Helm values, kustomize, plain YAML):`, '',
      `    ward.hypersurgery.dev/ignore: "${check}; ${clean}"`, '',
      'Open it as a pull request. Do not apply anything to the cluster: the annotation reaches it only through that repository after review. If no repository keeps this manifest, say so and stop.',
      `Finding: #${f.id} (source ${String(f.data.source ?? '?')}).`,
    ].join('\n'),
  };
}

/** The body of a Fix task that has no ticket (nowhere to file one): what to change, as a pull request. */
export function fixTask(f: Finding): { title: string; body: string } {
  const d = findingTicketDraft(f);
  const ev = Array.isArray(f.data.evidence) ? (f.data.evidence as { path?: string; value?: string }[]).map((e) => `- ${e.path}${e.value ? `: ${e.value}` : ''}`).join('\n') : '';
  return {
    title: `Fix: ${f.title}`.slice(0, 200),
    body: [d.description, f.data.subject ? `Subject: ${String(f.data.subject)}` : '', ev ? `Evidence:\n${ev}` : '', `Fix: ${f.proposal}`, '',
      'Propose the fix as a pull request to the repository that keeps it. Do not apply anything to a cluster or a server: the change reaches it only through that repository after review. If no repository keeps it, say so and stop.',
      `Finding: #${f.id} (${f.key}).`].filter(Boolean).join('\n'),
  };
}

/**
 * How Fix works for a finding: `ops` for an alert or a finding about a server (a host) that no repository keeps (a full
 * disk, a node under pressure): an ops task in dop, no ticket. `pr` for the rest: with its service's repository Ticket →
 * intake → pull request; without one a task of its own that proposes the change (a Ward finding, a theme).
 */
export type FixKind = 'pr' | 'ops';
export const fixKindOf = (f: Pick<Finding, 'kind' | 'data'>, svc: { repos: string[] }): FixKind =>
  !svc.repos.length && (f.kind === 'alert' || typeof f.data.host === 'string' || typeof f.data.alert === 'string') ? 'ops' : 'pr';

/** Where an infra finding is: the host, the instance, the node, the cluster, the namespace and the mount it names. */
export function findingPlace(f: Pick<Finding, 'data'>): string[] {
  const d = f.data;
  const l = d.labels && typeof d.labels === 'object' ? (d.labels as Record<string, unknown>) : {};
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : undefined);
  const host = s(d.host) ?? s(l.host) ?? s(l.nodename) ?? s(l.instance);
  return [
    host ? `Server: ${host}` : '', s(l.node) && s(l.node) !== host ? `Node: ${s(l.node)}` : '',
    s(d.cluster) ?? s(l.cluster) ? `Cluster: ${s(d.cluster) ?? s(l.cluster)}` : '', s(d.namespace) ?? s(l.namespace) ? `Namespace: ${s(d.namespace) ?? s(l.namespace)}` : '',
    s(l.mountpoint) ? `Mount: ${s(l.mountpoint)}${s(l.device) ? ` (${s(l.device)})` : ''}` : '', s(d.subject) ? `Subject: ${s(d.subject)}` : '',
  ].filter(Boolean);
}

/** Is this finding about a full or filling disk (an alert name, a title)? The ops task then names the usual first steps. */
const DISKY = /disk|filesystem|no space|inode|volume.*full|storage/i;

/**
 * The body of an ops task (Fix on a finding no repository keeps): a person's problem on a server or a cluster, worked in
 * dop itself. Read-only diagnosis first, the cause with its evidence, then each change as one exact command a person
 * approves in the task chat (W1). No pull request, no issue.
 */
export function opsTask(f: Finding, o: { ticket?: string } = {}): { title: string; body: string } {
  const d = findingTicketDraft(f);
  const alert = typeof f.data.alert === 'string' ? f.data.alert : '';
  const disk = DISKY.test(`${alert} ${f.title}`);
  const ev = Array.isArray(f.data.evidence) ? (f.data.evidence as { path?: string; value?: string }[]).map((e) => `- ${e.path}${e.value ? `: ${e.value}` : ''}`).join('\n') : '';
  return {
    title: `Ops: ${f.title}`.slice(0, 200),
    body: [
      d.description, '', ...findingPlace(f), f.data.source ? `Source: ${String(f.data.source)}` : '', `Severity: ${findingSeverity(f)}`, ev ? `Evidence:\n${ev}` : '',
      o.ticket ? `It was filed as ${o.ticket} before; that issue is not worked by an intake.` : '', '',
      'This is an operations task on a server or a cluster, not a code change: do not open a pull request and do not file an issue.',
      '1. Diagnose with read-only commands only (on a server: ssh_run with reads such as df, du, journalctl, systemctl status, docker system df; on a cluster: get, describe, logs, events). Say the cause with the output as evidence.',
      '2. Propose each change as one exact command, with what it frees or fixes and its risk. Each one runs only after a person approves it in the task chat (W1); run them one at a time and measure after each.',
      ...(disk ? ['For a full disk: df -h and df -i, du -xsh of the biggest folders under the mount (/var/log, /var/lib/docker, /var/lib/containerd, /tmp, home folders), journalctl --disk-usage, docker system df or crictl images; typical proposals are journalctl --vacuum-size, docker image prune / docker builder prune, crictl rmi --prune, removing named old files or archives.'] : []),
      '3. Verify: measure again and say what changed. If the right fix is in a repository (a config, a chart), say which and stop.',
      `Finding: #${f.id} (${f.key}).`,
    ].filter((x, i, a) => x !== '' || (i > 0 && a[i - 1] !== '')).join('\n'),
  };
}

// ---------------------------------------------------------------- the state of a finding's ticket and task
export interface LinkView {
  ticket?: string; ticketUrl?: string; repo?: string;
  task?: string; taskState?: string;
  /** open, pr (a pull request is open), merged, closed. */
  state?: 'open' | 'pr' | 'merged' | 'closed';
  pr?: string;
  clusterTask?: string; clusterTaskState?: string;
  by: string; at: number;
}

/** A pull request the task opened (its last one). */
export function prOf(store: StateStore, task: string): { url?: string; repo?: string; number?: number } | undefined {
  const r = store.auditOf(['pr.opened'], { task }).at(-1);
  if (!r) return undefined;
  const d = r.data as { url?: string; repo?: string; number?: number };
  return { ...(typeof d.url === 'string' ? { url: d.url } : {}), ...(typeof d.repo === 'string' ? { repo: d.repo } : {}), ...(typeof d.number === 'number' ? { number: d.number } : {}) };
}

/** How the card shows a finding's ticket and task: the state last read from the tracker, else what dop knows itself. */
export function linkView(store: StateStore, l: FindingLink, f?: Pick<Finding, 'ticket' | 'ticketUrl'>): LinkView {
  const ticket = l.ticket ?? f?.ticket;
  const task = l.task ?? (ticket && store.getTask(ticket) ? ticket : undefined);
  const t = task ? store.getTask(task) : undefined;
  const pr = task ? prOf(store, task) : undefined;
  const ct = l.clusterTask ? store.getTask(l.clusterTask) : undefined;
  const state = l.state ?? (ticket ? (pr?.url ? 'pr' : 'open') : undefined);
  const url = l.ticketUrl ?? f?.ticketUrl;
  return {
    by: l.by, at: l.at, ...(ticket ? { ticket } : {}), ...(url ? { ticketUrl: url } : {}), ...(l.repo ? { repo: l.repo } : {}),
    ...(task ? { task } : {}), ...(t ? { taskState: t.state } : {}), ...(state ? { state } : {}), ...(pr?.url ? { pr: pr.url } : {}),
    ...(l.clusterTask ? { clusterTask: l.clusterTask } : {}), ...(ct ? { clusterTaskState: ct.state } : {}),
  };
}

/** Read the ticket's state from its tracker again, at most every `everyMs`; a failure leaves the last state. */
export async function refreshTicketState(store: StateStore, l: FindingLink, tracker: Tracker | undefined, now: number, everyMs = 5 * 60_000): Promise<FindingLink | undefined> {
  if (!l.ticket || !tracker?.ticketState || (l.stateAt && now - l.stateAt < everyMs)) return undefined;
  const task = l.task ?? (store.getTask(l.ticket) ? l.ticket : undefined);
  const pr = task ? prOf(store, task) : undefined;
  try {
    const state = await tracker.ticketState(l.ticket, pr?.repo && pr.number ? { repo: pr.repo, number: pr.number } : undefined);
    return store.setFindingLink(l.workspace, l.key, l.by, { state, stateAt: now });
  } catch {
    store.setFindingLink(l.workspace, l.key, l.by, { stateAt: now });
    return undefined;
  }
}
