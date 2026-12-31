/**
 * Findings by problem (Inbox → Findings, Inbox → Needs you): one row per rule, never per host. A rule is what an operator
 * checks (a Ward check, an Alertmanager alert name, a FinOps saving kind); the same rule on 300 hosts is one problem on
 * 300 hosts. Grouped here, by code and with no model, so the Inbox reads a few kilobytes instead of every finding.
 */
import type { Finding } from '@devops-operator/state';
import { findingSeverity, type Severity } from './autofile.js';

const DAY = 86_400_000;
/** The days a group's sparkline covers: new findings a day, the oldest first; the last 7 are "this week". */
export const GROUP_DAYS = 14;
const SEV: Record<Severity, number> = { low: 1, medium: 2, high: 3 };

export interface FindingRule {
  /** ward:<checkID>, am:<alert name>, fo:<saving kind>, or f:<finding key> for a finding that is a problem of its own. */
  key: string;
  label: string;
  /** Who found it: ward, alertmanager, finops, the operator type of another Source finding, or devops (dop's own scan). */
  src: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const SAVING: Record<string, string> = { 'right-size': 'Requests far above usage' };
const capWords = (t: string) => t.charAt(0).toUpperCase() + t.slice(1).replace(/-/g, ' ');

/** The rule of a finding. `typeOf` names the operator type of a Source (ward, finops, skt, …). */
export function findingRule(f: Pick<Finding, 'kind' | 'key' | 'title' | 'data'>, typeOf: (source: string) => string | undefined = () => undefined): FindingRule {
  const d = f.data;
  if (str(d.checkID)) return { key: `ward:${str(d.checkID)}`, label: f.title.split(' · ')[0]!.replace(/^(Critical|High|Medium|Low|Info): /i, ''), src: 'ward' };
  if (f.kind === 'alert' && str(d.alert)) return d.provider === 'datadog' ? { key: `dd:${str(d.monitorId) || str(d.alert)}`, label: str(d.alert), src: 'datadog' } : { key: `am:${str(d.alert)}`, label: str(d.alert), src: 'alertmanager' };
  if (str(d.saving)) return { key: `fo:${str(d.saving)}`, label: SAVING[str(d.saving)] ?? capWords(str(d.saving)), src: 'finops' };
  if (d.derived === 'dop' && typeof d.unpriced === 'number') return { key: 'fo:unpriced', label: 'Nodes without a price', src: 'finops' };
  if (d.derived === 'dop' && typeof d.idle === 'number' && typeof d.share === 'number') return { key: 'fo:idle', label: 'Idle capacity', src: 'finops' };
  const src = f.kind === 'source' ? typeOf(str(d.source)) ?? 'source' : f.kind === 'alert' ? (d.provider === 'datadog' ? 'datadog' : 'alertmanager') : 'devops';
  return { key: `f:${f.key}`, label: f.title, src };
}

/** The host a finding is about: the alert's host, the node, the place, the subject, the saving's target. */
export function findingHost(f: Pick<Finding, 'data'>): string {
  const d = f.data;
  const where = d.where && typeof d.where === 'object' ? str((d.where as { name?: unknown }).name) : '';
  const labels = d.labels && typeof d.labels === 'object' ? (d.labels as Record<string, unknown>) : {};
  return str(d.host) || str(d.node) || str(labels.instance).replace(/:\d+$/, '') || where || str(d.subject) || str(d.target) || '—';
}
export function findingCluster(f: Pick<Finding, 'data'>): string {
  const labels = f.data.labels && typeof f.data.labels === 'object' ? (f.data.labels as Record<string, unknown>) : {};
  return str(f.data.cluster) || str(labels.cluster) || '—';
}

export interface GroupHost { host: string; cluster: string; env: string; n: number; last: number; /** Its finding ids, only with hosts: 'all'. */ ids?: number[] }
export interface FindingGroup extends FindingRule {
  /** The worst severity of its findings: 3 high, 2 medium, 1 low. */
  sev: number;
  /** Open findings of the rule. */
  n: number;
  hostN: number;
  clusters: number;
  /** New findings a day (by when each was first seen), GROUP_DAYS of them, the oldest first. */
  days: number[];
  /** New this week (the last 7 days) and the week before. */
  wk: number;
  prev: number;
  /** New in the last 24 hours. */
  new24: number;
  /** When the newest of its findings was first seen. */
  newest: number;
  /** Its hosts, the most findings first (then the latest seen); cut to the `hosts` asked for. */
  hosts: GroupHost[];
  /** The ids of its findings, only with hosts: 'all' (the page narrows its cards to one rule with them). */
  ids?: number[];
}
export interface FindingGroups {
  /** Open findings in all. */
  total: number;
  /** New in the last 24 hours, in all. */
  new24: number;
  hosts: number;
  clusters: number;
  /** Most hosts first, then most findings. */
  rules: FindingGroup[];
}

/**
 * The open findings by rule. `envOf(host, cluster)` gives a host's environment (production, staging, …; 'other' when
 * none is known). `hosts`: how many hosts each group lists (0: none), or 'all' (with the finding ids).
 */
export function findingGroups(findings: readonly Pick<Finding, 'id' | 'kind' | 'key' | 'title' | 'data' | 'figure' | 'hours' | 'first' | 'last'>[],
  o: { now: number; hosts?: number | 'all'; envOf?: (host: string, cluster: string) => string | undefined; typeOf?: (source: string) => string | undefined }): FindingGroups {
  type G = FindingRule & { sev: number; n: number; hm: Map<string, GroupHost>; cl: Set<string>; days: number[]; new24: number; newest: number; ids: number[] };
  const by = new Map<string, G>();
  const allHosts = new Set<string>(), allClusters = new Set<string>();
  const envs = new Map<string, string>();
  const envOf = (host: string, cluster: string) => {
    const k = `${host}\n${cluster}`;
    let e = envs.get(k);
    if (e === undefined) envs.set(k, e = o.envOf?.(host, cluster) ?? 'other');
    return e;
  };
  let new24 = 0;
  for (const f of findings) {
    const r = findingRule(f, o.typeOf);
    let g = by.get(r.key);
    if (!g) by.set(r.key, g = { ...r, sev: 0, n: 0, hm: new Map(), cl: new Set(), days: Array<number>(GROUP_DAYS).fill(0), new24: 0, newest: 0, ids: [] });
    const host = findingHost(f), cluster = findingCluster(f);
    g.n++; g.ids.push(f.id);
    g.sev = Math.max(g.sev, SEV[findingSeverity(f)]);
    if (cluster !== '—') { g.cl.add(cluster); allClusters.add(cluster); }
    allHosts.add(host);
    const x = g.hm.get(host) ?? { host, cluster, env: envOf(host, cluster), n: 0, last: 0, ...(o.hosts === 'all' ? { ids: [] } : {}) };
    x.n++; x.last = Math.max(x.last, f.last || 0); x.ids?.push(f.id);
    g.hm.set(host, x);
    const age = Math.floor((o.now - (f.first || o.now)) / DAY);
    if (age >= 0 && age < GROUP_DAYS) g.days[GROUP_DAYS - 1 - age]!++;
    if (o.now - (f.first || 0) < DAY) { g.new24++; new24++; }
    g.newest = Math.max(g.newest, f.first || 0);
  }
  const want = o.hosts ?? 5;
  const rules = [...by.values()].map(({ hm, cl, ids, ...g }): FindingGroup => {
    const hosts = [...hm.values()].sort((a, b) => b.n - a.n || b.last - a.last || a.host.localeCompare(b.host));
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    return { ...g, hostN: hm.size, clusters: cl.size, wk: sum(g.days.slice(GROUP_DAYS - 7)), prev: sum(g.days.slice(0, GROUP_DAYS - 7)),
      hosts: want === 'all' ? hosts : hosts.slice(0, want), ...(want === 'all' ? { ids } : {}) };
  }).sort((a, b) => b.hostN - a.hostN || b.n - a.n || a.label.localeCompare(b.label));
  return { total: findings.length, new24, hosts: allHosts.size, clusters: allClusters.size, rules };
}

/**
 * The problems Inbox → Needs you shows first: the most severe first, then the most rising this week (new this week
 * minus the week before), then the most hosts, then the most findings.
 */
export const inboxRank = (a: FindingGroup, b: FindingGroup) => b.sev - a.sev || (b.wk - b.prev) - (a.wk - a.prev) || b.hostN - a.hostN || b.n - a.n;
