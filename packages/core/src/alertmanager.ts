/**
 * A Prometheus Alertmanager as a Source (SPEC §5.11.2): core reads the firing alerts over its API v2 and turns each one
 * into a finding (one per fingerprint) and into points of the Fleet map (one per host). Read-only: core only sends GET;
 * it never silences, acknowledges or deletes an alert. The sign-in stays in core: no worker and no agent sees it, and
 * nothing of it goes into a finding, a map point or the audit.
 */
import { createHash } from 'node:crypto';
import { alertmanagerHeaders } from './connections.js';
import { exprOfGenerator } from './monitoring.js';

export interface AlertmanagerAuth { url: string; user?: string; password?: string; token?: string }
export type AmFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One alert as core keeps it: what it knows of the API's answer, every string capped. */
export interface Alert {
  fingerprint: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt?: string;
  /** The rule's expression, from the alert's generatorURL (Prometheus …/graph?g0.expr=…): for links into the monitoring. */
  expr?: string;
  /** Who sent it when it is not an Alertmanager: a Datadog monitor (datadog.ts). */
  provider?: 'datadog';
  /** Its own page there (https): the Datadog monitor. */
  link?: string;
}

export type Severity = 'critical' | 'warning' | 'info';

const MAX_ALERTS = 5000;
const MAX_BYTES = 16 * 1024 * 1024;
const cap = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

function strings(v: unknown, max: number, len: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, max)) if (/^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/.test(k) && typeof x === 'string') out[k] = x.slice(0, len);
  return out;
}

/** The answer of GET /api/v2/alerts, checked: an alert without a fingerprint or alertname is dropped. */
export function parseAlerts(body: unknown): Alert[] {
  if (!Array.isArray(body)) throw new Error('the answer is not a list of alerts: is this the Alertmanager API v2?');
  const out: Alert[] = [];
  for (const x of body.slice(0, MAX_ALERTS)) {
    if (!x || typeof x !== 'object') continue;
    const a = x as Record<string, unknown>;
    const fingerprint = cap(a.fingerprint, 64);
    const labels = strings(a.labels, 60, 300);
    if (!/^[0-9a-zA-Z]+$/.test(fingerprint) || !labels.alertname) continue;
    // the query asks for active ones only; an older Alertmanager may still send others
    const state = cap((a.status as Record<string, unknown> | undefined)?.state, 20);
    if (state && state !== 'active') continue;
    const startsAt = cap(a.startsAt, 40);
    const expr = exprOfGenerator(cap(a.generatorURL, 4000));
    out.push({ fingerprint, labels, annotations: strings(a.annotations, 30, 2000), ...(Number.isFinite(Date.parse(startsAt)) ? { startsAt } : {}), ...(expr ? { expr } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------- the webhook (push)
/** Largest webhook body core reads; a bigger one is refused with 413 before it is parsed. */
export const WEBHOOK_MAX_BYTES = 1024 * 1024;
const WEBHOOK_MAX_ALERTS = 1000;

/** One alert of a webhook: firing or resolved. */
export interface PushedAlert { alert: Alert; status: 'firing' | 'resolved' }

/** A fingerprint when the sender has none (an Alertmanager before 0.19): the same labels make the same one. */
function labelPrint(labels: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)))).digest('hex').slice(0, 16);
}

/**
 * The body of an Alertmanager webhook (version "4": status, receiver, groupLabels, commonLabels, alerts[]), checked.
 * Every alert keeps its own status; an alert without alertname or with another status is dropped.
 */
export function parseWebhook(body: unknown): { receiver: string; alerts: PushedAlert[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('the body is not an Alertmanager webhook (a JSON object)');
  const b = body as Record<string, unknown>;
  if (b.version !== undefined && b.version !== '4') throw new Error(`webhook version ${cap(String(b.version), 10)} is not known: version "4" is read`);
  if (!Array.isArray(b.alerts)) throw new Error('the body is not an Alertmanager webhook: it has no alerts list');
  const out: PushedAlert[] = [];
  for (const x of b.alerts.slice(0, WEBHOOK_MAX_ALERTS)) {
    if (!x || typeof x !== 'object') continue;
    const a = x as Record<string, unknown>;
    const status = a.status === 'firing' || a.status === 'resolved' ? a.status : undefined;
    const labels = strings(a.labels, 60, 300);
    if (!status || !labels.alertname) continue;
    const given = cap(a.fingerprint, 64);
    const fingerprint = /^[0-9a-zA-Z]+$/.test(given) ? given : labelPrint(labels);
    const startsAt = cap(a.startsAt, 40);
    const expr = exprOfGenerator(cap(a.generatorURL, 4000));
    out.push({ status, alert: { fingerprint, labels, annotations: strings(a.annotations, 30, 2000), ...(Number.isFinite(Date.parse(startsAt)) ? { startsAt } : {}), ...(expr ? { expr } : {}) } });
  }
  return { receiver: cap(b.receiver, 200), alerts: out };
}

/** GET the active alerts that are not silenced or inhibited. The credential goes only to this address, never with a redirect. */
export async function fetchAlerts(fetch: AmFetch, auth: AlertmanagerAuth): Promise<Alert[]> {
  const url = `${auth.url.replace(/\/+$/, '')}/api/v2/alerts?active=true&silenced=false&inhibited=false`;
  let r: Response;
  try {
    r = await fetch(url, { method: 'GET', headers: { Accept: 'application/json', ...alertmanagerHeaders(auth) }, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    throw new Error(`Alertmanager does not answer${code ? ` (${code})` : (e as Error).name === 'TimeoutError' ? ' in 15 s' : ''}`);
  }
  const drop = async () => { try { await r.body?.cancel(); } catch { /* gone already */ } };
  if (r.status >= 300 && r.status < 400) { await drop(); throw new Error('Alertmanager answered with a redirect: check the address (core does not follow it with the credential)'); }
  if (r.status === 401 || r.status === 403) { await drop(); throw new Error(`Alertmanager refused the credential (HTTP ${r.status})`); }
  if (r.status === 404) { await drop(); throw new Error('no Alertmanager API v2 at this address (HTTP 404): check the address and its path'); }
  if (!r.ok) { await drop(); throw new Error(`Alertmanager answered HTTP ${r.status}`); }
  const text = await r.text();
  if (text.length > MAX_BYTES) throw new Error('the answer of Alertmanager is larger than 16 MB: narrow it with match and exclude');
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error('the answer of Alertmanager is not JSON: check the address'); }
  return parseAlerts(body);
}

// ---------------------------------------------------------------- filters
export interface AlertFilter { match?: Record<string, string>; exclude?: Record<string, string>[] }
type Compiled = [string, RegExp][];
const compile = (m: Record<string, string>): Compiled => Object.entries(m).map(([k, re]) => [k, new RegExp(`^(?:${re})$`)]);
/** Like a Prometheus matcher `label=~"re"`: the whole value matches; a label that is not there is the empty string. */
const all = (c: Compiled, labels: Record<string, string>) => c.every(([k, re]) => re.test(labels[k] ?? ''));

export function filterAlerts(alerts: Alert[], f: AlertFilter = {}): Alert[] {
  const match = compile(f.match ?? {});
  const exclude = (f.exclude ?? []).map(compile);
  return alerts.filter((a) => all(match, a.labels) && !exclude.some((x) => all(x, a.labels)));
}

// ---------------------------------------------------------------- what an alert says
export function severityOf(a: Alert): Severity {
  const s = (a.labels.severity ?? '').toLowerCase();
  if (['critical', 'crit', 'page', 'error', 'high', 'p1', 'emergency', 'alert'].includes(s)) return 'critical';
  if (['warning', 'warn', 'medium', 'p2', 'p3'].includes(s)) return 'warning';
  return 'info';
}

/** The place an alert is about: its host label, else its instance without the port; none for a cluster-wide alert. */
export function hostOf(a: Alert): string | undefined {
  const h = a.labels.host || a.labels.hostname || a.labels.nodename || a.labels.node;
  if (h) return h.slice(0, 120);
  const i = a.labels.instance;
  if (!i) return undefined;
  return i.replace(/^\[([^\]]+)\](:\d+)?$/, '$1').replace(/^([^:]+):\d+$/, '$1').slice(0, 120);
}

/** The group on the map: the monitor or cluster label (external labels of Prometheus), else the source. */
export function groupOf(a: Alert): string | undefined { return (a.labels.monitor || a.labels.cluster || '').slice(0, 120) || undefined; }

/** A link we may show: https only, no user in it. */
export function safeLink(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try { const u = new URL(v.trim()); return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : undefined; } catch { return undefined; }
}

const FIGURE: Record<Severity, number> = { critical: 4, warning: 2, info: 1 };
const HIDDEN_LABELS = new Set(['alertname', 'severity']);

export interface AlertFinding { key: string; title: string; figure: number; proposal: string; data: Record<string, unknown> }

/** One finding per alert: a dismissed warning wakes again when it turns critical (its figure doubles). */
export function alertFinding(source: string, a: Alert): AlertFinding {
  if (a.provider === 'datadog') return datadogFinding(source, a);
  const sev = severityOf(a);
  const host = hostOf(a);
  const summary = a.annotations.summary || a.annotations.message || '';
  const description = a.annotations.description || '';
  const runbook = safeLink(a.annotations.runbook_url || a.annotations.runbook);
  const title = `${a.labels.alertname}${host ? ` on ${host}` : ''}${summary ? `: ${summary}` : ''}`.slice(0, 250);
  const what = (description || summary || `Alertmanager reports ${a.labels.alertname} firing`).slice(0, 1500);
  const proposal = `${what}${/[.!?]$/.test(what) ? '' : '.'} ${runbook ? `Runbook: ${runbook}` : 'The rule has no https runbook_url: add one, so the next person knows the first step.'}`;
  return {
    key: a.fingerprint, title, figure: FIGURE[sev], proposal,
    data: {
      source, alert: a.labels.alertname, severity: a.labels.severity ?? '', ...(host ? { host } : {}), state: 'firing',
      ...(a.startsAt ? { since: a.startsAt } : {}), fingerprint: a.fingerprint,
      labels: Object.fromEntries(Object.entries(a.labels).filter(([k]) => !HIDDEN_LABELS.has(k))), annotations: a.annotations,
      ...(runbook ? { runbook } : {}), ...(a.expr ? { expr: a.expr } : {}),
    },
  };
}

/** Labels a Datadog alert's finding keeps aside (they are fields of their own). */
const DD_HIDDEN = new Set(['alertname', 'severity', 'state', 'priority', 'monitor_id']);

/** A Datadog monitor's finding: the same keys as an Alertmanager alert's, with the monitor, its state, priority and link. */
function datadogFinding(source: string, a: Alert): AlertFinding {
  const sev = severityOf(a);
  const host = hostOf(a);
  const l = a.labels;
  const where = host ?? (l.service ? `service ${l.service}` : undefined);
  const title = `${l.alertname}${where ? ` on ${where}` : ''}${l.env ? ` (${l.env})` : ''}`.slice(0, 250);
  const what = (a.annotations.description || `Datadog monitor ${l.alertname} is in ${l.state}`).slice(0, 1500);
  const link = safeLink(a.link);
  const proposal = `${what}${/[.!?]$/.test(what) ? '' : '.'} ${link ? `Monitor: ${link}` : `Datadog monitor ${l.monitor_id}.`}`;
  return {
    key: a.fingerprint, title, figure: FIGURE[sev], proposal,
    data: {
      source, provider: 'datadog', alert: l.alertname, severity: l.severity ?? '', ...(host ? { host } : {}), state: 'firing', ddState: l.state ?? '',
      ...(l.priority ? { priority: l.priority } : {}), monitorId: l.monitor_id ?? '', ...(link ? { link } : {}),
      ...(a.startsAt ? { since: a.startsAt } : {}), fingerprint: a.fingerprint,
      labels: Object.fromEntries(Object.entries(l).filter(([k]) => !DD_HIDDEN.has(k))), annotations: a.annotations,
    },
  };
}

// ---------------------------------------------------------------- the map
export interface HostPoint {
  id: string; name: string; cluster: string; clusterLabel: string; kind: 'host'; operator: 'alertmanager';
  state: 'ok' | 'symptom' | 'error'; facts: [string, string][]; links?: { label: string; url: string }[];
}

const when = (iso: string | number | undefined) => { const t = typeof iso === 'number' ? iso : Date.parse(iso ?? ''); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''; };
const ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** Where a host was last seen with an alert: it stays on the map as fine for a day after its last one resolved. */
export interface Seen { group?: string; at: number }

/** The points of one Alertmanager: a host with firing alerts is a symptom (warning) or a fault (critical). */
export function alertPoints(source: string, alerts: Alert[], seen: Map<string, Seen>, now: number, keepMs = 86_400_000, provider: 'alertmanager' | 'datadog' = 'alertmanager'): HostPoint[] {
  const what = provider === 'datadog' ? 'Datadog' : 'Alertmanager';
  const by = new Map<string, { group?: string; alerts: Alert[] }>();
  for (const a of alerts) {
    const host = hostOf(a) ?? '(no host)';
    const group = groupOf(a);
    const k = `${group ?? ''}\n${host}`;
    const x = by.get(k) ?? { ...(group ? { group } : {}), alerts: [] };
    x.alerts.push(a);
    by.set(k, x);
    seen.set(k, { ...(group ? { group } : {}), at: now });
  }
  for (const [k, s] of seen) if (now - s.at > keepMs) seen.delete(k);
  const out: HostPoint[] = [];
  for (const [k, s] of seen) {
    const name = k.slice(k.indexOf('\n') + 1);
    const list = (by.get(k)?.alerts ?? []).slice().sort((a, b) => ORDER[severityOf(a)] - ORDER[severityOf(b)] || a.labels.alertname!.localeCompare(b.labels.alertname!));
    const top = list.length ? severityOf(list[0]!) : undefined;
    const facts: [string, string][] = [['Firing', list.length ? list.map((a) => `${a.labels.alertname} (${a.labels.severity || 'no severity'})`).slice(0, 10).join('; ') + (list.length > 10 ? `; ${list.length - 10} more` : '') : `nothing now; last alert ${when(s.at)}`]];
    const links: { label: string; url: string }[] = [];
    for (const a of list.slice(0, 5)) {
      const n = a.labels.alertname!;
      if (a.annotations.summary) facts.push([n, a.annotations.summary]);
      if (a.annotations.description) facts.push([`${n}: description`, a.annotations.description]);
      facts.push([`${n}: labels`, Object.entries(a.labels).filter(([l]) => !HIDDEN_LABELS.has(l)).map(([l, v]) => `${l}=${v}`).join(', ') || 'none']);
      if (a.startsAt) facts.push([`${n}: since`, when(a.startsAt)]);
      const rb = safeLink(a.annotations.runbook_url || a.annotations.runbook);
      if (rb) links.push({ label: `${n}: runbook`, url: rb });
    }
    out.push({
      id: `${source}:host:${s.group ?? ''}:${name}`, name, cluster: `alertmanager:${source}:${s.group ?? ''}`,
      clusterLabel: s.group ? `${s.group} (${what} ${source})` : `${what} ${source}`, kind: 'host', operator: 'alertmanager',
      state: top === 'critical' ? 'error' : top ? 'symptom' : 'ok', facts, ...(links.length ? { links } : {}),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
