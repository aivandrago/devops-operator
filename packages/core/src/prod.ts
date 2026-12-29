/**
 * Production health (SPEC §11.6): which places are production, and whether anything is wrong with production now.
 *
 * - Environment is an attribute of every server, cluster, worker pool, cloud account, source and service. It is read
 *   from what exists (a CloudAccount's environment, an ssh host's environment or production flag, an Intake's
 *   environment, a Service's environments, the labels a DOP Cluster Agent reports, alert labels, knowledge facts) and a
 *   person may set it by hand (the Status tab of its Knowledge node); a person's choice wins. Code only: no model is asked.
 * - Signals, code only, $0: a firing alert of a production place at severity warning or more; a production server or
 *   cluster whose agent is silent; a production source that fails; a new critical or high Ward finding on a production
 *   cluster; an SKT rollback on a production server; a dop task that worked on production and failed; a failing probe
 *   of a production address. Each has a link and the time it was first seen.
 * - Flapping guard: a signal is raised only when it was seen in two checks in a row (checks are at least 30 s apart)
 *   or for two minutes; it clears the same way (absent from two checks, or for two minutes).
 * - Mute per signal with a reason and a duration (the finding mutes' table, key `prod:<id>`).
 * - Nothing is sent outside yet: `onChange` is the hook a notifier (Telegram, later) attaches to.
 */
import { mkdirSync } from 'node:fs';
import { profileFile } from '@devops-operator/state';
import { dirname } from 'node:path';
import type { Finding, FindingMute, StateStore } from '@devops-operator/state';
import { hostOf } from './alertmanager.js';
import { hostKey, isAddress } from './fleet.js';

// ---------------------------------------------------------------- environments
/** Labels that name an environment, on alerts, namespaces, nodes and clusters. */
export const ENV_LABELS = ['env', 'environment', 'app.kubernetes.io/environment', 'deployment.environment'] as const;

/** One spelling per environment: prod, prd, live, prod-eu → production; stage, stg, preprod, uat → staging; … */
export function normEnv(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(v)) return undefined;
  const is = (re: string) => new RegExp(`^(${re})([-_.][a-z0-9._-]*)?$`).test(v);
  if (is('prod|production|prd|live')) return 'production';
  if (is('staging|stage|stag|stg|preprod|pre-prod|uat')) return 'staging';
  if (is('dev|devel|develop|development')) return 'dev';
  if (is('test|testing|qa')) return 'test';
  return v;
}

/** The environment one set of labels names, if any. */
export function envOfLabels(labels: Record<string, unknown> | undefined): string | undefined {
  if (!labels) return undefined;
  const low = new Map(Object.entries(labels).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of ENV_LABELS) { const e = normEnv(low.get(k)); if (e) return e; }
  return undefined;
}

export const SUBJECT_KINDS = ['server', 'cluster', 'pool', 'cloud', 'source', 'service'] as const;
export type SubjectKind = typeof SUBJECT_KINDS[number];
export const subjectKey = (kind: SubjectKind, name: string) => `${kind}:${name}`;
export const isSubjectKey = (k: unknown): k is string => typeof k === 'string' && new RegExp(`^(${SUBJECT_KINDS.join('|')}):[^\\s]{1,200}$`).test(k);

/** A person's choice for one place, kept with who, when and why. */
export interface EnvOverride { env: string; by: string; at: number; reason?: string }

export interface EnvOf {
  env: string;
  /** Where it was read, in a few words ("CloudAccount environment", "alert labels env=prod", "set by anna"). */
  from: string;
  set?: EnvOverride;
}

export interface Subject { key: string; kind: SubjectKind; name: string; env?: string; from?: string; set?: EnvOverride }

/** What the Fleet, the sources and the knowledge say; all of it read already, nothing is asked for it. */
export interface ProdInputs {
  servers: { name: string; aliases: string[]; machine?: { source: string; node: string; stale?: boolean; at: number }; nodes: { cluster: string }[] }[];
  clusters: { name: string; title?: string; agent?: { state: string; lastSeen?: number }; nodes: { name: string; server?: string }[] }[];
  pools: { name: string }[];
  cloud: { name: string; environment?: string | null }[];
  sources: { name: string; type: string; kind: 'Source' | 'Intake'; enabled: boolean; environment?: string; inCluster?: boolean; clusters?: string[]; ok?: boolean; note?: string; stale?: string; at?: number }[];
  services: { name: string; environments?: string[]; cluster?: string }[];
  /** The hosts of ssh ToolServers. */
  ssh: { name: string; address: string; environment?: string; production?: boolean; tags?: string[] }[];
  /** What DOP Cluster Agents report of labels: the cluster's own (node labels all agree), and each namespace's. */
  inventories: { cluster: string; clusterEnv?: string; namespaceEnv?: Record<string, string> }[];
  findings: Finding[];
  /** A finding a person muted (finding actions): it raises no signal. */
  findingMuted?: (f: Finding) => boolean;
  tasks: { key: string; title: string; state: string; env?: string; updated: number }[];
  /** dop's questions to a person that were reminded at least once (SPEC §7.4): the bell rings for a production or staging task. */
  questions?: { task: string; title: string; env?: string; at: number; reminders: number }[];
  facts: { node: string; text: string }[];
  /** The SKT events of a machine since a time (machine_events). */
  machineEvents?: (source: string, node: string, since: number) => { at: number; reason: string; message: string }[];
  /** dop's own embedded store, when it is written beside SQLite: a failure, or side-by-side reads that differed. */
  store?: { error?: string; diffs: number; lastDiffAt?: number; cluster?: string;
    /**
     * The record mode on the store cluster: its newest backup is late (older than the warning threshold, 26 h for the
     * daily backup: a warning) or bad (older than the bad one, 50 h, or none: high).
     */
    backup?: { why: string; lastOkAt?: number; level?: 'late' | 'bad' } };
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const labelsOf = (f: Finding) => (f.data.labels && typeof f.data.labels === 'object' ? f.data.labels : {}) as Record<string, string>;
const alertHostOf = (f: Finding) => str(f.data.host) || hostOf({ fingerprint: '', labels: labelsOf(f), annotations: {} }) || undefined;
const FACT_ENV = /\b(?:env|environment)\s*(?:[:=]|is)\s*["']?([a-z0-9][a-z0-9._-]{0,62})/i;
const FACT_IS = /\b(?:is|=)\s+(?:a\s+|the\s+)?(production|staging|prod)\b/i;

/** The name a knowledge node is about: the last part of its id (service:billing → billing, …/env:prod → prod). */
const nodeName = (id: string) => (id.split('/').pop() ?? id).replace(/^[a-z]+:/, '').toLowerCase();

/** Finds the server a host name or address is (its name, an alias, the short name of either). */
function serverFinder(servers: ProdInputs['servers']): (n: string) => string | undefined {
  const by = new Map<string, string>();
  for (const s of servers) for (const n of [s.name, ...s.aliases]) { const k = hostKey(n); if (k) { by.set(k, s.name); by.set(k.split('.')[0]!, by.get(k.split('.')[0]!) ?? s.name); } }
  return (n) => { const k = hostKey(n); return k ? by.get(k) ?? by.get(k.split('.')[0]!) : undefined; };
}

/**
 * Every place and its environment: a person's choice first, else what the places declare, else what labels and facts
 * say. Votes that disagree: production wins (a place that runs anything of production is production), then the most said.
 */
export function resolveEnvs(inp: ProdInputs, overrides: Record<string, EnvOverride> = {}): Map<string, Subject> {
  const subjects = new Map<string, Subject>();
  const votes = new Map<string, Map<string, string[]>>();
  const at = (kind: SubjectKind, name: string) => {
    const key = subjectKey(kind, name);
    if (!subjects.has(key)) subjects.set(key, { key, kind, name });
    return key;
  };
  const vote = (key: string, raw: unknown, from: string) => {
    const env = normEnv(raw);
    if (!env || !subjects.has(key)) return;
    const v = votes.get(key) ?? new Map<string, string[]>();
    v.set(env, [...(v.get(env) ?? []), from]);
    votes.set(key, v);
  };
  for (const s of inp.servers) at('server', s.name);
  for (const c of inp.clusters) at('cluster', c.name);
  for (const p of inp.pools) at('pool', p.name);
  for (const c of inp.cloud) at('cloud', c.name);
  for (const s of inp.sources) at('source', s.name);
  for (const s of inp.services) at('service', s.name);
  const server = serverFinder(inp.servers);
  const clusterNames = new Map(inp.clusters.map((c) => [c.name.toLowerCase(), c.name]));
  // declared
  for (const c of inp.cloud) vote(subjectKey('cloud', c.name), c.environment, 'its CloudAccount environment');
  for (const h of inp.ssh) {
    const key = at('server', server(h.name) ?? server(h.address) ?? h.name);
    if (h.production) vote(key, 'production', `ssh host ${h.name}: production`);
    else vote(key, h.environment, `ssh host ${h.name}: environment ${h.environment}`);
    for (const t of h.tags ?? []) if (['prod', 'production', 'staging', 'stage'].includes(t)) vote(key, t, `ssh host ${h.name}: tag ${t}`);
  }
  for (const s of inp.sources) if (s.environment) vote(subjectKey('source', s.name), s.environment, `its environment ${s.environment}`);
  for (const s of inp.services) if (s.environments?.length === 1) vote(subjectKey('service', s.name), s.environments[0], `its environments: ${s.environments[0]}`);
  // labels a cluster agent reports
  for (const i of inp.inventories) {
    const key = subjectKey('cluster', i.cluster);
    if (i.clusterEnv) vote(key, i.clusterEnv, `node labels env=${i.clusterEnv}`);
    for (const [ns, e] of Object.entries(i.namespaceEnv ?? {})) vote(key, e, `namespace ${ns} labelled env=${e}`);
  }
  // alert labels: a host or a cluster an alert with an env label is about (any alert seen, firing or resolved)
  for (const f of inp.findings) {
    if (f.kind !== 'alert') continue;
    const labels = labelsOf(f);
    const env = envOfLabels(labels);
    if (!env) continue;
    const host = alertHostOf(f);
    const sv = host && !isAddress(host) ? server(host) : undefined;
    if (sv) vote(subjectKey('server', sv), env, `alert labels env=${env}`);
    const cl = clusterNames.get((labels.cluster || labels.monitor || '').toLowerCase());
    if (cl) vote(subjectKey('cluster', cl), env, `alert labels env=${env}`);
  }
  // knowledge facts: "env: production" or "is production" on a node named like the place
  const byName = new Map<string, string[]>();
  for (const s of subjects.values()) for (const n of [s.name.toLowerCase(), hostKey(s.name).split('.')[0]!]) byName.set(n, [...new Set([...(byName.get(n) ?? []), s.key])]);
  for (const f of inp.facts) {
    const m = FACT_ENV.exec(f.text) ?? FACT_IS.exec(f.text);
    if (!m) continue;
    for (const key of byName.get(nodeName(f.node)) ?? []) vote(key, m[1], 'a knowledge fact');
  }
  // what a place inherits: servers of a cluster, a cluster that runs a service of one environment, sources that read a cluster
  const pick = (key: string): { env: string; from: string } | undefined => {
    const v = votes.get(key);
    if (!v?.size) return undefined;
    const [env, from] = v.has('production') ? ['production', v.get('production')!] as const : [...v.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0]!;
    return { env, from: from[0]! };
  };
  for (const s of inp.services) {
    const e = s.environments?.length === 1 ? normEnv(s.environments[0]) : undefined;
    const cl = s.cluster ? clusterNames.get(s.cluster.toLowerCase()) : undefined;
    if (e && cl) vote(subjectKey('cluster', cl), e, `runs service ${s.name} (${e})`);
  }
  for (const c of inp.clusters) {
    const e = pick(subjectKey('cluster', c.name));
    if (!e) continue;
    for (const n of c.nodes) { const sv = n.server ?? server(n.name); if (sv && !votes.get(subjectKey('server', sv))?.size) vote(subjectKey('server', sv), e.env, `node of cluster ${c.name}`); }
  }
  for (const s of inp.servers) for (const n of s.nodes) {
    const cl = clusterNames.get(n.cluster.toLowerCase());
    const e = cl ? pick(subjectKey('cluster', cl)) : undefined;
    if (e && !votes.get(subjectKey('server', s.name))?.size) vote(subjectKey('server', s.name), e.env, `node of cluster ${cl}`);
  }
  for (const s of inp.sources) {
    if (votes.get(subjectKey('source', s.name))?.size) continue;
    for (const c of [...(s.inCluster ? ['own'] : []), ...(s.clusters ?? [])]) { const e = pick(subjectKey('cluster', c)); if (e) vote(subjectKey('source', s.name), e.env, `reads cluster ${c}`); }
  }
  // a person's choice wins; one for a place not known now is kept and shown (it may come back)
  for (const [key, o] of Object.entries(overrides)) {
    const [kind, ...rest] = key.split(':');
    if (!SUBJECT_KINDS.includes(kind as SubjectKind)) continue;
    const k = at(kind as SubjectKind, rest.join(':'));
    const s = subjects.get(k)!;
    s.env = o.env; s.from = `set by ${o.by}`; s.set = o;
  }
  for (const s of subjects.values()) {
    if (s.set) continue;
    const e = pick(s.key);
    if (e) { s.env = e.env; s.from = e.from; }
  }
  return subjects;
}

// ---------------------------------------------------------------- signals
export type ProdSeverity = 'critical' | 'high' | 'warning';
export type SignalKind = 'alert' | 'probe' | 'silent' | 'source' | 'ward' | 'skt' | 'task' | 'store' | 'question';

export interface ProdSignal {
  /** Stable while the problem lasts: the mute and the first-seen time hang on it. */
  id: string;
  kind: SignalKind;
  /** production or staging. */
  env: string;
  severity: ProdSeverity;
  title: string;
  /** The place, as people know it ("server web-1", "cluster prod-eu"). */
  where: string;
  subject?: string;
  /** When the problem began, as its source says (an alert's startsAt, a silent agent's last call). */
  since?: number;
  /** Where to look: a page of the dashboard (#…) or the source's own https link. */
  link: string;
  /** The finding behind it (an alert, a Ward finding): Discuss and Fix act on it. */
  finding?: number;
  task?: string;
  source?: string;
  /** What "until it changes" watches. */
  fp: string;
}

const SEVERITY: [RegExp, ProdSeverity | null][] = [
  [/^(critical|crit|page|emergency|fatal|alert|p0|p1|disaster|sev1|error|err)$/i, 'critical'],
  [/^(high|major|p2|sev2)$/i, 'high'],
  [/^(warning|warn|medium|average|p3|sev3|minor)$/i, 'warning'],
  [/^(info|informational|low|none|ok|debug|p4|p5|notice)$/i, null],
];
/** An alert's severity in three steps; info and none are below warning (left out); no severity at all counts as warning. */
export function prodSeverity(raw: unknown): ProdSeverity | null {
  const v = str(raw).trim();
  if (!v) return 'warning';
  for (const [re, s] of SEVERITY) if (re.test(v)) return s;
  return 'warning';
}

const WATCHED = new Set(['production', 'staging']);
const LIVE: Finding['status'][] = ['open', 'dismissed', 'ticketed'];
const HOUR = 3_600_000;
const enc = encodeURIComponent;

/** Everything wrong now with production (and staging), before the flapping guard. Pure. */
export function prodSignals(inp: ProdInputs, subjects: Map<string, Subject>, now: number): ProdSignal[] {
  const out: ProdSignal[] = [];
  const envOf = (kind: SubjectKind, name: string | undefined) => (name ? subjects.get(subjectKey(kind, name))?.env : undefined);
  const server = serverFinder(inp.servers);
  const clusterNames = new Map(inp.clusters.map((c) => [c.name.toLowerCase(), c.name]));
  const sourceOn = new Set(inp.sources.filter((s) => s.enabled).map((s) => s.name));
  // firing alerts (Alertmanager and Alert Operator sources), probes of addresses among them
  for (const f of inp.findings) {
    if (f.kind !== 'alert' || !LIVE.includes(f.status) || f.data.state !== 'firing' || inp.findingMuted?.(f)) continue;
    const src = str(f.data.source);
    if (src && !sourceOn.has(src)) continue;
    const labels = labelsOf(f);
    const host = alertHostOf(f);
    const sv = host && !isAddress(host) ? server(host) : undefined;
    const cl = clusterNames.get((labels.cluster || labels.monitor || '').toLowerCase());
    const env = envOfLabels(labels) ?? envOf('server', sv) ?? envOf('cluster', cl);
    if (!env || !WATCHED.has(env)) continue;
    const sev = prodSeverity(f.data.severity ?? labels.severity);
    if (!sev) continue;
    const probe = !!host && isAddress(host);
    const ann = (f.data.annotations && typeof f.data.annotations === 'object' ? f.data.annotations : {}) as Record<string, string>;
    const since = Date.parse(str(f.data.since));
    const name = str(f.data.alert) || f.title;
    out.push({ id: `alert:${f.key}`, kind: probe ? 'probe' : 'alert', env, severity: sev,
      title: `${name}${ann.summary ? `: ${ann.summary}` : ''}`.slice(0, 200),
      where: sv ? `server ${sv}` : probe ? host! : cl ? `cluster ${cl}` : host ? `host ${host}` : src ? `source ${src}` : 'an alert',
      ...(sv ? { subject: subjectKey('server', sv) } : cl ? { subject: subjectKey('cluster', cl) } : {}),
      ...(Number.isFinite(since) ? { since } : {}),
      link: sv ? `#knowledge/node/host/${enc(sv)}?tab=status` : src ? `#op/alertmanager/${enc(src)}` : '#inbox/findings',
      finding: f.id, ...(src ? { source: src } : {}), fp: `${sev}|${str(f.data.state)}` });
  }
  // a production server whose agent is silent
  for (const s of inp.servers) {
    const env = envOf('server', s.name);
    if (!env || !WATCHED.has(env) || !s.machine?.stale) continue;
    out.push({ id: `silent:server:${s.name}`, kind: 'silent', env, severity: 'high', title: `No report from its skt-agent since ${new Date(s.machine.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
      where: `server ${s.name}`, subject: subjectKey('server', s.name), since: s.machine.at, link: `#knowledge/node/host/${enc(s.name)}?tab=status`, source: s.machine.source, fp: 'silent' });
  }
  // a production cluster whose DOP Cluster Agent is silent
  for (const c of inp.clusters) {
    const env = envOf('cluster', c.name);
    if (!env || !WATCHED.has(env) || c.agent?.state !== 'silent') continue;
    out.push({ id: `silent:cluster:${c.name}`, kind: 'silent', env, severity: 'critical', title: 'Its cluster agent is silent: the cluster cannot be read',
      where: `cluster ${c.name}`, subject: subjectKey('cluster', c.name), ...(c.agent.lastSeen ? { since: c.agent.lastSeen } : {}), link: `#knowledge/node/cluster/${enc(c.name)}?tab=status`, fp: 'silent' });
  }
  // a production source that fails or a pushed one that went stale
  for (const s of inp.sources) {
    const env = envOf('source', s.name);
    if (!env || !WATCHED.has(env) || !s.enabled || s.ok === undefined || (s.ok && !s.stale)) continue;
    out.push({ id: `source:${s.name}`, kind: 'source', env, severity: 'high', title: s.stale ? `No push: ${s.stale}` : `Cannot read: ${s.note || 'it fails'}`.slice(0, 200),
      where: `source ${s.name}`, subject: subjectKey('source', s.name), ...(s.at ? { since: s.at } : {}), link: s.kind === 'Intake' ? '#connections/reads' : `#op/${enc(s.type)}/${enc(s.name)}`, source: s.name, fp: s.stale ? 'stale' : 'failing' });
  }
  // a new (or changed, not seen yet) critical or high Ward finding on a production cluster
  for (const f of inp.findings) {
    if (f.kind !== 'source' || f.status !== 'open' || typeof f.data.ward !== 'string' || inp.findingMuted?.(f)) continue;
    const level = str(f.data.level);
    if (level !== 'critical' && level !== 'high') continue;
    const changed = typeof f.data.changedAt === 'number' ? f.data.changedAt : f.first;
    if (typeof f.data.seenAt === 'number' && f.data.seenAt >= changed) continue;
    const cl = str(f.data.cluster) || 'own';
    const env = envOf('cluster', cl);
    if (!env || !WATCHED.has(env)) continue;
    out.push({ id: `ward:${f.key}`, kind: 'ward', env, severity: level, title: f.title.slice(0, 200), where: cl === 'own' ? 'this cluster' : `cluster ${cl}`,
      subject: subjectKey('cluster', cl), since: changed, link: `#op/ward/${enc(str(f.data.source))}`, finding: f.id, source: str(f.data.source), fp: str(f.data.sig) || level });
  }
  // an SKT rollback on a production server in the last 6 hours
  if (inp.machineEvents) for (const s of inp.servers) {
    const env = envOf('server', s.name);
    if (!env || !WATCHED.has(env) || !s.machine) continue;
    const back = inp.machineEvents(s.machine.source, s.machine.node, now - 6 * HOUR).filter((e) => /roll(ed)?.?back|regress/i.test(e.reason));
    if (!back.length) continue;
    const last = back.reduce((a, b) => (b.at > a.at ? b : a));
    out.push({ id: `skt:${s.name}:${last.at}`, kind: 'skt', env, severity: 'warning', title: `SKT rolled back: ${last.message}`.slice(0, 200), where: `server ${s.name}`,
      subject: subjectKey('server', s.name), since: last.at, link: `#knowledge/node/host/${enc(s.name)}?tab=status`, source: s.machine.source, fp: String(back.length) });
  }
  // dop's own embedded store: it fails, or it answered a read differently from SQLite in the last 24 hours
  if (inp.store && (inp.store.error || (inp.store.lastDiffAt && now - inp.store.lastDiffAt < 24 * HOUR))) {
    const env = envOf('cluster', inp.store.cluster) ?? 'production';
    if (WATCHED.has(env)) {
      out.push(inp.store.error
        ? { id: 'store:error', kind: 'store', env, severity: 'high', title: `dop's embedded store: ${inp.store.error}`.slice(0, 200), where: 'dop itself', link: '#settings/health', fp: 'error' }
        : { id: 'store:diffs', kind: 'store', env, severity: 'warning', title: `dop's embedded store answered ${inp.store.diffs} side-by-side read${inp.store.diffs === 1 ? '' : 's'} differently from SQLite`, where: 'dop itself',
          link: '#settings/health', since: inp.store.lastDiffAt!, fp: String(inp.store.diffs) });
    }
  }
  // the record mode on the store cluster: the newest backup is late or bad (the gate Health shows); cleared when one is fresh
  if (inp.store?.backup && !inp.store.error) {
    const env = envOf('cluster', inp.store.cluster) ?? 'production';
    if (WATCHED.has(env)) {
      const b = inp.store.backup;
      const bad = b.level !== 'late';
      out.push({ id: 'store:backup', kind: 'store', env, severity: bad ? 'high' : 'warning', title: `dop's store cluster: ${b.why}`.slice(0, 200), where: 'dop itself',
        link: '#settings/health', ...(b.lastOkAt ? { since: b.lastOkAt } : {}), fp: `${b.lastOkAt ? String(b.lastOkAt) : 'none'}${bad ? ':bad' : ''}` });
    }
  }
  // a dop task that worked on production and failed in the last 24 hours
  for (const t of inp.tasks) {
    const env = normEnv(t.env);
    if (t.state !== 'Failed' || !env || !WATCHED.has(env) || now - t.updated > 24 * HOUR) continue;
    out.push({ id: `task:${t.key}`, kind: 'task', env, severity: 'high', title: `dop task failed: ${t.title}`.slice(0, 200), where: `task ${t.key}`, since: t.updated, link: `#task/${enc(t.key)}`, task: t.key, fp: 'failed' });
  }
  // a question of a production or staging task that waits past its first reminder: each reminder rings again (fp)
  for (const q of inp.questions ?? []) {
    const env = normEnv(q.env);
    if (!env || !WATCHED.has(env) || q.reminders < 1) continue;
    const h = Math.max(1, Math.round((now - q.at) / HOUR));
    out.push({ id: `question:${q.task}`, kind: 'question', env, severity: 'warning', title: `dop's question waits ${h} h for an answer: ${q.title}`.slice(0, 200), where: `task ${q.task}`, since: q.at, link: `#task/${enc(q.task)}`, task: q.task, fp: `r${q.reminders}` });
  }
  return out;
}

// ---------------------------------------------------------------- the watch
export const PROD_MUTE_FOR = { '1h': HOUR, '4h': 4 * HOUR, '1d': 24 * HOUR, '7d': 7 * 24 * HOUR, changed: null } as const;
export type ProdMuteFor = keyof typeof PROD_MUTE_FOR;
export const isProdMuteFor = (x: unknown): x is ProdMuteFor => typeof x === 'string' && Object.hasOwn(PROD_MUTE_FOR, x);
const MUTE_WORDS: Record<ProdMuteFor, string> = { '1h': '1 hour', '4h': '4 hours', '1d': '1 day', '7d': '7 days', changed: 'until it changes' };

export type ProdStatus = 'red' | 'amber' | 'grey';
export interface ProdProblem extends ProdSignal { firstSeen: number; raisedAt: number }
export interface ProdMuted extends ProdProblem { muted: { by: string; at: number; reason: string; until: number | null; forText: string } }
export interface ProdView {
  /** red: something is wrong with production; amber: only with staging; grey: all clear. */
  status: ProdStatus;
  /** Production problems (not muted). */
  count: number;
  staging: number;
  problems: ProdProblem[];
  muted: ProdMuted[];
  /** Seen once, waiting for the second check before they count (the flapping guard). */
  pending: number;
  /** Since when nothing is wrong (grey), or since when it is not (red, amber). */
  since: number;
  checkedAt: number;
  /** The places dop considers production. */
  production: { key: string; kind: SubjectKind; name: string; from: string }[];
}
export interface ProdChange { kind: 'raised' | 'cleared'; signal: ProdSignal; status: ProdStatus }

interface SigState { first: number; last: number; seen: number; missed: number; raised?: number; signal: ProdSignal }
interface ProdFile { v: 1; overrides: Record<string, EnvOverride>; signals: Record<string, SigState>; status: ProdStatus; since: number }

export interface ProdWatchOptions {
  store: StateStore;
  workspace: string;
  /** prod.json beside the profile's state; without one it lives in memory (tests). */
  path?: string;
  inputs: () => Promise<ProdInputs> | ProdInputs;
  now?: () => number;
  /** Checks are at least this far apart (default 30 s). */
  everyMs?: number;
  /** A signal seen this long counts even before its second check; the same for clearing (default 2 min). */
  graceMs?: number;
  log?: (s: string) => void;
}

export class ProdError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** One profile's production watch: checks, the flapping guard, mutes, environment choices, and the outward hook. */
export class ProdWatch {
  private mem: ProdFile;
  private view?: ProdView;
  private subjectsNow = new Map<string, Subject>();
  private checking?: Promise<ProdView>;
  private checked = 0;
  private readonly hooks: ((c: ProdChange) => void)[] = [];
  private readonly now: () => number;

  constructor(private readonly o: ProdWatchOptions) {
    this.now = o.now ?? Date.now;
    this.mem = { v: 1, overrides: {}, signals: {}, status: 'grey', since: this.now() };
    if (o.path) {
      try { const t = profileFile(o.path).read(); const f = t === undefined ? undefined : JSON.parse(t) as ProdFile; if (f && f.v === 1) this.mem = { ...this.mem, ...f }; } catch { /* a broken file (or none): start again */ }
    }
  }

  /** The hook for notifications outside (Telegram later): called for every signal raised and cleared. */
  onChange(fn: (c: ProdChange) => void): void { this.hooks.push(fn); }

  private write(): void {
    if (!this.o.path) return;
    try {
      mkdirSync(dirname(this.o.path), { recursive: true, mode: 0o700 });
      profileFile(this.o.path).write(JSON.stringify(this.mem));
    } catch (e) { this.o.log?.(`production watch: cannot keep its state: ${(e as Error).message}`); }
  }

  private get every() { return this.o.everyMs ?? 30_000; }
  private get grace() { return this.o.graceMs ?? 120_000; }

  /** The view now: checked again when the last check is older than everyMs (one check at a time). */
  async get(force = false): Promise<ProdView> {
    if (!force && this.view && this.now() - this.checked < this.every) return this.view;
    this.checking ??= this.check().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /** Checks every everyMs while the profile runs, so the first-seen times and the hook do not wait for a person. */
  start(signal: AbortSignal): void {
    const t = setInterval(() => { void this.get().catch((e) => this.o.log?.(`production watch: ${(e as Error).message}`)); }, this.every);
    t.unref?.();
    signal.addEventListener('abort', () => clearInterval(t), { once: true });
    void this.get().catch(() => undefined);
  }

  /** Every place and its environment, as of the last check. */
  subjects(): Subject[] { return [...this.subjectsNow.values()].sort((a, b) => a.key.localeCompare(b.key)); }

  private async check(): Promise<ProdView> {
    const now = this.now();
    const inp = await this.o.inputs();
    this.subjectsNow = resolveEnvs(inp, this.mem.overrides);
    const found = prodSignals(inp, this.subjectsNow, now);
    const seenGap = this.checked ? now - this.checked >= this.every * 0.8 : true;
    const ids = new Set(found.map((s) => s.id));
    const changes: ProdChange[] = [];
    for (const s of found) {
      const st = this.mem.signals[s.id] ?? { first: now, last: now, seen: 0, missed: 0, signal: s };
      if (seenGap || !st.seen) st.seen += 1;
      st.missed = 0; st.last = now; st.signal = s;
      if (!st.raised && (st.seen >= 2 || now - st.first >= this.grace)) { st.raised = now; changes.push({ kind: 'raised', signal: s, status: 'grey' }); }
      this.mem.signals[s.id] = st;
    }
    for (const [id, st] of Object.entries(this.mem.signals)) {
      if (ids.has(id)) continue;
      if (seenGap) st.missed += 1;
      if (!st.raised) { delete this.mem.signals[id]; continue; }
      if (st.missed >= 2 || now - st.last >= this.grace) { delete this.mem.signals[id]; changes.push({ kind: 'cleared', signal: st.signal, status: 'grey' }); }
    }
    this.checked = now;
    const v = this.build(now);
    if (v.status !== this.mem.status) { this.mem.status = v.status; this.mem.since = now; v.since = now; }
    this.write();
    for (const c of changes) {
      c.status = v.status;
      this.o.store.audit({ actor: 'core', kind: `prod.${c.kind}`, data: { workspace: this.o.workspace, id: c.signal.id, kind: c.signal.kind, env: c.signal.env, severity: c.signal.severity, where: c.signal.where, title: c.signal.title, status: v.status } });
      for (const h of this.hooks) { try { h(c); } catch (e) { this.o.log?.(`production watch hook: ${(e as Error).message}`); } }
    }
    this.view = v;
    return v;
  }

  /** The mute of a signal while it holds; one whose time is up or whose signal changed ends here. */
  private muteOf(s: ProdSignal, now: number): FindingMute | undefined {
    const m = this.o.store.getMute(this.o.workspace, `prod:${s.id}`);
    if (!m) return undefined;
    const ended = m.until !== null && now >= m.until ? 'its time is up' : m.mode === 'changed' && m.fp !== undefined && m.fp !== s.fp ? 'the problem changed' : undefined;
    if (!ended) return m;
    this.o.store.unmuteFinding(this.o.workspace, m.key);
    this.o.store.audit({ actor: 'core', kind: 'prod.unmuted', data: { workspace: this.o.workspace, id: s.id, why: ended, mutedBy: m.by, reason: m.reason } });
    return undefined;
  }

  private build(now: number): ProdView {
    const problems: ProdProblem[] = [];
    const muted: ProdMuted[] = [];
    let pending = 0;
    for (const st of Object.values(this.mem.signals)) {
      if (!st.raised) { pending += 1; continue; }
      const p: ProdProblem = { ...st.signal, firstSeen: st.first, raisedAt: st.raised };
      const m = this.muteOf(st.signal, now);
      if (m) muted.push({ ...p, muted: { by: m.by, at: m.at, reason: m.reason, until: m.until, forText: MUTE_WORDS[m.mode as ProdMuteFor] ?? m.mode } });
      else problems.push(p);
    }
    const rank: Record<ProdSeverity, number> = { critical: 0, high: 1, warning: 2 };
    const order = (a: ProdProblem, b: ProdProblem) => Number(b.env === 'production') - Number(a.env === 'production') || rank[a.severity] - rank[b.severity] || (a.since ?? a.firstSeen) - (b.since ?? b.firstSeen);
    problems.sort(order); muted.sort(order);
    const count = problems.filter((p) => p.env === 'production').length;
    const staging = problems.length - count;
    const status: ProdStatus = count ? 'red' : staging ? 'amber' : 'grey';
    return {
      status, count, staging, problems, muted, pending, since: status === this.mem.status ? this.mem.since : now, checkedAt: now,
      production: [...this.subjectsNow.values()].filter((s) => s.env === 'production').map((s) => ({ key: s.key, kind: s.kind, name: s.name, from: s.from ?? '' })).sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  /** A person sets (or clears, env null) the environment of one place; kept with who, when and why, and audited. */
  async setEnv(key: string, env: string | null, by: string, reason?: string): Promise<{ key: string; env: string | null }> {
    if (!isSubjectKey(key)) throw new ProdError(400, `subject is ${SUBJECT_KINDS.join(', ')}:<name>`);
    const was = this.mem.overrides[key];
    if (env === null) {
      if (!was) throw new ProdError(409, `${key} has no environment set by hand`);
      delete this.mem.overrides[key];
    } else {
      const e = normEnv(env);
      if (!e) throw new ProdError(400, 'env is a word: production, staging, dev, test, …');
      if (reason !== undefined && reason.length > 200) throw new ProdError(400, 'the reason is at most 200 characters');
      this.mem.overrides[key] = { env: e, by, at: this.now(), ...(reason ? { reason } : {}) };
    }
    this.write();
    this.o.store.audit({ actor: by, kind: 'prod.env', data: { workspace: this.o.workspace, subject: key, env: env === null ? null : this.mem.overrides[key]!.env, was: was?.env ?? null, ...(reason ? { reason } : {}) } });
    await this.get(true);
    return { key, env: env === null ? null : this.mem.overrides[key]!.env };
  }

  /** A person mutes one raised signal with a reason and a duration. */
  async mute(id: string, reason: string, mode: ProdMuteFor, by: string): Promise<ProdMuted> {
    const st = this.mem.signals[id];
    if (!st?.raised) throw new ProdError(404, `no production problem ${id.slice(0, 120)} now`);
    if (!reason.trim()) throw new ProdError(400, 'a mute needs a reason: why it can wait');
    if (reason.length > 200) throw new ProdError(400, 'the reason is at most 200 characters');
    const ms = PROD_MUTE_FOR[mode];
    const now = this.now();
    // the finding mutes' table takes the duration words it knows; the time is in `until`
    const m = this.o.store.muteFinding({ workspace: this.o.workspace, key: `prod:${id}`, reason: reason.trim(), by, at: now, until: ms === null ? null : now + ms, mode, ...(mode === 'changed' ? { fp: st.signal.fp } : {}) });
    this.o.store.audit({ actor: by, kind: 'prod.muted', data: { workspace: this.o.workspace, id, reason: m.reason, mode, until: m.until, where: st.signal.where } });
    const v = this.build(now);
    if (v.status !== this.mem.status) { this.mem.status = v.status; this.mem.since = now; this.write(); }
    this.view = v;
    return v.muted.find((x) => x.id === id)!;
  }

  async unmute(id: string, by: string): Promise<void> {
    const m = this.o.store.getMute(this.o.workspace, `prod:${id}`);
    if (!m) throw new ProdError(409, 'it is not muted');
    this.o.store.unmuteFinding(this.o.workspace, m.key);
    this.o.store.audit({ actor: by, kind: 'prod.unmuted', data: { workspace: this.o.workspace, id, why: 'a person unmuted it', mutedBy: m.by, reason: m.reason } });
    const now = this.now();
    const v = this.build(now);
    if (v.status !== this.mem.status) { this.mem.status = v.status; this.mem.since = now; this.write(); }
    this.view = v;
  }
}
