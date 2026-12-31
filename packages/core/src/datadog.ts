/**
 * Datadog as a Source of alerts (docs/datadog.md): its monitors in Alert, Warn or No Data become alerts of the same path
 * as an Alertmanager's (alertmanager.ts): one finding per monitor and group, deduplicated by a fingerprint, resolved when
 * the monitor recovers, a point of the Fleet map per host. Two ways in: core polls GET /api/v1/monitor with an API key
 * and an application key (scope monitors_read), or the Webhooks integration of Datadog posts each notification to
 * POST /api/sources/<name>/datadog with the source's token. Read-only: core only sends GET to Datadog; it never mutes,
 * edits or resolves a monitor. The keys stay in core: no worker and no agent sees them, and nothing of them goes into a
 * finding, a map point or the audit.
 */
import { createHash } from 'node:crypto';
import type { Alert, PushedAlert } from './alertmanager.js';

/** The Datadog sites: the API host core calls and the app host the monitor links point to. */
export const DATADOG_SITES: Record<string, { api: string; app: string; title: string }> = {
  'datadoghq.com': { api: 'api.datadoghq.com', app: 'app.datadoghq.com', title: 'US1' },
  'us3.datadoghq.com': { api: 'api.us3.datadoghq.com', app: 'us3.datadoghq.com', title: 'US3' },
  'us5.datadoghq.com': { api: 'api.us5.datadoghq.com', app: 'us5.datadoghq.com', title: 'US5' },
  'datadoghq.eu': { api: 'api.datadoghq.eu', app: 'app.datadoghq.eu', title: 'EU1' },
  'ap1.datadoghq.com': { api: 'api.ap1.datadoghq.com', app: 'ap1.datadoghq.com', title: 'AP1' },
  'ap2.datadoghq.com': { api: 'api.ap2.datadoghq.com', app: 'ap2.datadoghq.com', title: 'AP2' },
  'ddog-gov.com': { api: 'api.ddog-gov.com', app: 'app.ddog-gov.com', title: 'US1-FED' },
};

/** The site as typed: "datadoghq.eu", "https://app.datadoghq.eu", "US5" or "EU1" all name one site. */
export function datadogSite(v: string | undefined): string | undefined {
  const t = (v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!t) return undefined;
  if (DATADOG_SITES[t]) return t;
  const byTitle = Object.entries(DATADOG_SITES).find(([, s]) => s.title.toLowerCase() === t);
  if (byTitle) return byTitle[0];
  const byHost = Object.entries(DATADOG_SITES).find(([, s]) => s.app === t || s.api === t);
  return byHost?.[0];
}

export interface DatadogAuth { site: string; apiKey: string; appKey: string }
export type DdFetch = (url: string, init: RequestInit) => Promise<Response>;

export const ddHeaders = (a: DatadogAuth): Record<string, string> => ({ 'DD-API-KEY': a.apiKey, 'DD-APPLICATION-KEY': a.appKey, Accept: 'application/json' });
const apiBase = (site: string) => `https://${(DATADOG_SITES[site] ?? DATADOG_SITES['datadoghq.com']!).api}`;
/** The monitor's own page in Datadog. */
export const monitorUrl = (site: string, id: string) => `https://${(DATADOG_SITES[site] ?? DATADOG_SITES['datadoghq.com']!).app}/monitors/${encodeURIComponent(id)}`;

export type DatadogState = 'Alert' | 'Warn' | 'No Data';
export const DEFAULT_STATES: DatadogState[] = ['Alert', 'Warn', 'No Data'];

const cap = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : typeof v === 'number' && Number.isFinite(v) ? String(v).slice(0, n) : '');

/** A group as Datadog writes it ("host:web-1,env:prod"), in one order: the same group by polling and by webhook. */
export function normScope(scope: string): string {
  const parts = scope.split(',').map((x) => x.trim()).filter((x) => x && x !== '*');
  return [...new Set(parts)].sort().join(',');
}

/** One alert per monitor and group: dd<monitor id>, and a hash of the group when there is one. */
export function ddFingerprint(id: string, scope: string): string {
  const s = normScope(scope);
  return `dd${id}${s ? createHash('sha256').update(s).digest('hex').slice(0, 12) : ''}`;
}

/** A tag key as a label name: letters, digits and _ only (kube_namespace, availability_zone…). */
const labelName = (k: string) => { const n = k.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^([^a-zA-Z_])/, '_$1').slice(0, 100); return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(n) ? n : ''; };
/** Labels the mapping sets itself: a tag of the same name does not overwrite them. */
const OWN = new Set(['alertname', 'severity', 'state', 'priority', 'monitor_id', 'scope', 'tags']);

/** key:value tags as labels; tags without a value are kept in `tags`, joined. Later lists win (the group over the monitor). */
function tagLabels(lists: string[][]): Record<string, string> {
  const out: Record<string, string> = {};
  const bare: string[] = [];
  for (const list of lists) {
    for (const t of list.slice(0, 60)) {
      const i = t.indexOf(':');
      if (i <= 0) { if (t && !bare.includes(t)) bare.push(t.slice(0, 100)); continue; }
      const k = labelName(t.slice(0, i));
      if (!k || OWN.has(k)) continue;
      out[k] = t.slice(i + 1, i + 301);
      if (Object.keys(out).length >= 50) break;
    }
  }
  if (bare.length) out.tags = bare.slice(0, 20).join(',').slice(0, 300);
  return out;
}
const tagList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);

/** P1–P5 from a number or "P2"; none when the monitor has no priority. */
const priorityOf = (v: unknown): string => { const m = /^p?([1-5])$/i.exec(String(v ?? '').trim()); return m ? `P${m[1]}` : ''; };

/**
 * The severity of a monitor's state: Alert is critical (warning at P4 and P5, Datadog's low priorities); Warn and No Data
 * are warnings. A dismissed warning wakes again when it turns critical, as with an Alertmanager.
 */
export function ddSeverity(state: DatadogState, priority: string): 'critical' | 'warning' {
  return state === 'Alert' && priority !== 'P4' && priority !== 'P5' ? 'critical' : 'warning';
}

/** The text of a monitor's message without Datadog's template blocks and @-handles: what it says to a person. */
export function plainMessage(m: string): string {
  return m.replace(/\{\{[#^/][^}]*\}\}/g, '').replace(/(^|\s)@[\w.+-]+(@[\w.-]+)?/g, '$1').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
}

interface MonitorBits { id: string; name: string; state: DatadogState; priority: string; scope: string; monitorTags: string[]; message: string; site: string; since?: string; host?: string; link?: string; type?: string; query?: string }

/** One alert as the shared path keeps it (alertmanager.ts Alert), from what Datadog said of one monitor and group. */
function toAlert(b: MonitorBits): Alert {
  const scopeTags = normScope(b.scope).split(',').filter(Boolean);
  const labels: Record<string, string> = { ...tagLabels([b.monitorTags, scopeTags]) };
  if (b.host && !labels.host) labels.host = b.host.slice(0, 300);
  labels.alertname = b.name.slice(0, 300) || `Monitor ${b.id}`;
  labels.severity = ddSeverity(b.state, b.priority);
  labels.state = b.state;
  if (b.priority) labels.priority = b.priority;
  labels.monitor_id = b.id;
  const scope = normScope(b.scope);
  if (scope) labels.scope = scope.slice(0, 300);
  const annotations: Record<string, string> = {};
  const msg = plainMessage(b.message);
  if (msg) annotations.description = msg;
  if (b.type) annotations.monitor_type = b.type.slice(0, 60);
  if (b.query) annotations.query = b.query.slice(0, 1000);
  return { fingerprint: ddFingerprint(b.id, b.scope), labels, annotations, provider: 'datadog', link: b.link && /^https:\/\//.test(b.link) ? b.link : monitorUrl(b.site, b.id), ...(b.since ? { startsAt: b.since } : {}) };
}

const STATE: Record<string, DatadogState> = { alert: 'Alert', warn: 'Warn', 'no data': 'No Data' };
const stateOf = (v: unknown): DatadogState | undefined => STATE[String(v ?? '').toLowerCase()];
const iso = (sec: unknown) => (typeof sec === 'number' && sec > 0 ? new Date(sec * 1000).toISOString() : undefined);

/** Does an active downtime cover this group? A downtime of "*" covers all; one of host:a covers every group with host:a. */
function downtimeCovers(scopes: string[][], group: string): boolean {
  const parts = new Set(normScope(group).split(',').filter(Boolean));
  return scopes.some((s) => s.length === 0 || s.every((x) => parts.has(x)));
}

const MAX_ALERTS = 5000;

/**
 * The answer of GET /api/v1/monitor?group_states=…, checked: every monitor in one of `states` is an alert, a multi-alert
 * monitor one per group in those states. A muted monitor or group (an active downtime, or options.silenced) is left out,
 * as Alertmanager's silenced alerts are.
 */
export function parseMonitors(body: unknown, site: string, states: DatadogState[] = DEFAULT_STATES): Alert[] {
  if (!Array.isArray(body)) throw new Error('the answer is not a list of monitors: is this the Datadog API?');
  const want = new Set(states);
  const out: Alert[] = [];
  for (const x of body) {
    if (out.length >= MAX_ALERTS) break;
    if (!x || typeof x !== 'object') continue;
    const m = x as Record<string, unknown>;
    const id = cap(m.id, 20);
    if (!/^\d+$/.test(id)) continue;
    const overall = stateOf(m.overall_state);
    const opts = (m.options && typeof m.options === 'object' ? m.options : {}) as { silenced?: Record<string, unknown> };
    const silenced = opts.silenced && typeof opts.silenced === 'object' ? Object.keys(opts.silenced) : [];
    const downs = (Array.isArray(m.matching_downtimes) ? m.matching_downtimes : []).filter((d) => d && typeof d === 'object' && (d as { active?: unknown }).active === true)
      .map((d) => tagList((d as { scope?: unknown }).scope).filter((s) => s !== '*'));
    if (silenced.includes('*') || downtimeCovers(downs.filter((s) => s.length === 0), '')) continue;
    const base = { id, name: cap(m.name, 300), priority: priorityOf(m.priority), monitorTags: tagList(m.tags), message: cap(m.message, 4000), site, type: cap(m.type, 60), query: cap(m.query, 1000) };
    const groups = ((m.state as { groups?: unknown } | undefined)?.groups ?? {}) as Record<string, unknown>;
    const named = groups && typeof groups === 'object' && !Array.isArray(groups) ? Object.entries(groups).filter(([g]) => normScope(g)) : [];
    if (named.length) {
      for (const [g, v] of named.slice(0, 1000)) {
        const st = stateOf((v as { status?: unknown } | null)?.status);
        if (!st || !want.has(st) || silenced.includes(g) || downtimeCovers(downs, g)) continue;
        const gv = v as { last_triggered_ts?: unknown; last_nodata_ts?: unknown };
        out.push(toAlert({ ...base, state: st, scope: g, since: iso(st === 'No Data' ? gv.last_nodata_ts : gv.last_triggered_ts) ?? iso(gv.last_triggered_ts) }));
        if (out.length >= MAX_ALERTS) break;
      }
      continue;
    }
    if (!overall || !want.has(overall)) continue;
    const mod = cap(m.overall_state_modified, 40);
    out.push(toAlert({ ...base, state: overall, scope: '', ...(Number.isFinite(Date.parse(mod)) ? { since: new Date(Date.parse(mod)).toISOString() } : {}) }));
  }
  return out;
}

// ---------------------------------------------------------------- polling
/** Datadog said to wait (HTTP 429, or no calls left in this period): no call before `until`. */
export class DatadogRateLimited extends Error { constructor(readonly until: number, message: string) { super(message); } }
/** Datadog refused the keys (401, 403): polling slows down until the source changes. */
export class DatadogRefused extends Error {}

/** What the last read left for the next one: the ETag of a one-page answer and the alerts it said. */
export interface DdCache { etag?: string; alerts?: Alert[] }
export interface DdRead { alerts: Alert[]; notModified: boolean; cache: DdCache; /** No call before this, by the rate-limit headers (remaining 0). */ waitUntil?: number; calls: number }

const PAGE = 200;
const MAX_PAGES = 25;
const MAX_BYTES = 32 * 1024 * 1024;

/** The rate-limit headers of an answer: X-RateLimit-Remaining and X-RateLimit-Reset (seconds), or Retry-After. */
function rateOf(r: Response, now: number): { remaining?: number; resetAt?: number } {
  const rem = Number(r.headers.get('x-ratelimit-remaining'));
  const reset = Number(r.headers.get('x-ratelimit-reset') ?? r.headers.get('retry-after'));
  return { ...(r.headers.has('x-ratelimit-remaining') && Number.isFinite(rem) ? { remaining: rem } : {}), ...(Number.isFinite(reset) && reset > 0 ? { resetAt: now + Math.min(reset, 3600) * 1000 } : {}) };
}

async function ddGet(fetch: DdFetch, url: string, headers: Record<string, string>): Promise<Response> {
  try {
    return await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    throw new Error(`Datadog does not answer${code ? ` (${code})` : (e as Error).name === 'TimeoutError' ? ' in 20 s' : ''}`);
  }
}

/**
 * GET the monitors in the wanted states, page by page. The keys go only to the API host of the site, never with a
 * redirect. A one-page answer with an ETag is asked again with If-None-Match: a 304 keeps the last alerts. A 429 or no
 * calls left say when the next call may go (DatadogRateLimited, waitUntil).
 */
export async function fetchMonitors(fetch: DdFetch, auth: DatadogAuth, o: { states?: DatadogState[]; monitorTags?: string[]; cache?: DdCache; now?: () => number } = {}): Promise<DdRead> {
  const now = o.now ?? Date.now;
  const states = o.states?.length ? o.states : DEFAULT_STATES;
  const all: unknown[] = [];
  let etag: string | undefined;
  let waitUntil: number | undefined;
  let calls = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ group_states: states.map((s) => s.toLowerCase()).join(','), with_downtimes: 'true', page: String(page), page_size: String(PAGE) });
    if (o.monitorTags?.length) q.set('monitor_tags', o.monitorTags.join(','));
    const headers = { ...ddHeaders(auth), ...(page === 0 && o.cache?.etag && o.cache.alerts ? { 'If-None-Match': o.cache.etag } : {}) };
    const r = await ddGet(fetch, `${apiBase(auth.site)}/api/v1/monitor?${q}`, headers);
    calls++;
    const drop = async () => { try { await r.body?.cancel(); } catch { /* gone already */ } };
    const rate = rateOf(r, now());
    if (rate.remaining !== undefined && rate.remaining <= 0 && rate.resetAt) waitUntil = rate.resetAt;
    if (r.status === 429) { await drop(); const until = rate.resetAt ?? now() + 60_000; throw new DatadogRateLimited(until, `Datadog rate limit: no call before ${new Date(until).toISOString().slice(11, 19)} UTC`); }
    if (r.status === 304 && page === 0 && o.cache?.alerts) { await drop(); return { alerts: o.cache.alerts, notModified: true, cache: o.cache, ...(waitUntil ? { waitUntil } : {}), calls }; }
    if (r.status >= 300 && r.status < 400) { await drop(); throw new Error('Datadog answered with a redirect: check the site (core does not follow it with the keys)'); }
    if (r.status === 401 || r.status === 403) { await drop(); throw new DatadogRefused(`Datadog refused the keys (HTTP ${r.status}): the application key needs the scope monitors_read, and both keys the same site and organization`); }
    if (!r.ok) { await drop(); throw new Error(`Datadog answered HTTP ${r.status}`); }
    const text = await r.text();
    if (text.length > MAX_BYTES) throw new Error('the answer of Datadog is larger than 32 MB: narrow it with monitorTags');
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error('the answer of Datadog is not JSON'); }
    if (!Array.isArray(body)) throw new Error('the answer is not a list of monitors: is this the Datadog API?');
    if (page === 0) etag = r.headers.get('etag') ?? undefined;
    all.push(...body);
    if (body.length < PAGE) break;
    // a second page: the ETag of the first says nothing of the others
    etag = undefined;
  }
  const alerts = parseMonitors(all, auth.site, states);
  return { alerts, notModified: false, cache: etag ? { etag, alerts } : {}, ...(waitUntil ? { waitUntil } : {}), calls };
}

/** The Test of a connection: the API key (GET /api/v1/validate), then one page of monitors with the application key. */
export async function testDatadog(fetch: DdFetch, auth: DatadogAuth): Promise<string> {
  const base = apiBase(auth.site);
  const v = await ddGet(fetch, `${base}/api/v1/validate`, { 'DD-API-KEY': auth.apiKey, Accept: 'application/json' });
  if (v.status === 403 || v.status === 401) { await v.body?.cancel().catch(() => undefined); throw new DatadogRefused(`Datadog refused the API key (HTTP ${v.status}): is it a key of the site ${auth.site}?`); }
  if (!v.ok) { await v.body?.cancel().catch(() => undefined); throw new Error(`Datadog: the key check answered HTTP ${v.status}`); }
  const vj = await v.json().catch(() => ({})) as { valid?: unknown };
  if (vj.valid !== true) throw new DatadogRefused('Datadog: the API key is not valid');
  const m = await ddGet(fetch, `${base}/api/v1/monitor?page=0&page_size=100`, ddHeaders(auth));
  if (m.status === 401 || m.status === 403) { await m.body?.cancel().catch(() => undefined); throw new DatadogRefused(`Datadog: the API key works, the application key cannot read monitors (HTTP ${m.status}): give it the scope monitors_read`); }
  if (m.status === 429) { await m.body?.cancel().catch(() => undefined); throw new Error('Datadog: rate limited (HTTP 429); test again in a minute'); }
  if (!m.ok) { await m.body?.cancel().catch(() => undefined); throw new Error(`Datadog: reading monitors answered HTTP ${m.status}`); }
  const list = await m.json().catch(() => null) as unknown;
  if (!Array.isArray(list)) throw new Error('Datadog: the monitors answer is not a list');
  const firing = parseMonitors(list, auth.site).length;
  return `keys work on ${DATADOG_SITES[auth.site]?.title ?? auth.site} (${auth.site}); reads monitors: ${list.length}${list.length >= 100 ? '+' : ''} on the first page, ${firing} in Alert, Warn or No Data`;
}

// ---------------------------------------------------------------- the webhook (push)
/**
 * The body of a webhook of the Datadog Webhooks integration, with the payload of docs/datadog.md. One notification is one
 * alert: Triggered, Re-Triggered, Warn, No Data and Renotify fire; Recovered (or alert_type success) resolves. Anything
 * else (a muted or an unknown transition) is left out.
 */
export function parseDatadogWebhook(body: unknown, site = 'datadoghq.com'): { alerts: PushedAlert[] } {
  if (!body || typeof body !== 'object') throw new Error('the body is not a Datadog webhook (a JSON object, or a list of them)');
  const list = Array.isArray(body) ? body.slice(0, 100) : [body];
  const out: PushedAlert[] = [];
  for (const x of list) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const b = x as Record<string, unknown>;
    const id = cap(b.alert_id ?? b.monitor_id, 20);
    if (!/^\d+$/.test(id)) {
      if (list.length === 1) throw new Error('the webhook has no alert_id: use the payload of docs/datadog.md ("alert_id": "$ALERT_ID")');
      continue;
    }
    const transition = cap(b.alert_transition, 40);
    const type = cap(b.alert_type, 20).toLowerCase();
    const recovered = /recover/i.test(transition) || type === 'success';
    const nodata = /no ?data/i.test(transition);
    const warn = /warn/i.test(transition) || type === 'warning';
    if (!recovered && !nodata && !warn && !/trigger|renotif|alert/i.test(transition) && type !== 'error') continue;
    const state: DatadogState = nodata ? 'No Data' : warn ? 'Warn' : 'Alert';
    const title = cap(b.alert_title ?? b.title, 400).replace(/^\s*\[[^\]]*\]\s*/, '');
    const link = cap(b.link, 2000);
    let host = cap(b.hostname, 300);
    if (/^\$[A-Z_]+$/.test(host)) host = '';
    const date = Number(b.date ?? b.last_updated);
    const since = Number.isFinite(date) && date > 0 ? new Date(date > 1e12 ? date : date * 1000).toISOString() : undefined;
    // the monitor's own page: from the site of $LINK when it is a Datadog address, else the source's site
    let linkSite = site;
    try { const h = new URL(link).hostname; const s = datadogSite(h); if (s) linkSite = s; } catch { /* no link */ }
    const alert = toAlert({ id, name: title, state, priority: priorityOf(b.alert_priority ?? b.priority), scope: cap(b.alert_scope ?? b.scope, 2000).replace(/^\$[A-Z_]+$/, ''),
      monitorTags: tagList(b.tags).filter((t) => !/^\$/.test(t)), message: cap(b.body ?? b.event_msg ?? b.message, 4000), site: linkSite, ...(host ? { host } : {}), ...(since ? { since } : {}),
      ...(cap(b.alert_query, 1000) && !/^\$/.test(cap(b.alert_query, 1000)) ? { query: cap(b.alert_query, 1000) } : {}) });
    out.push({ status: recovered ? 'resolved' : 'firing', alert });
  }
  return { alerts: out };
}

/** The payload to paste into the Webhooks integration (docs/datadog.md): Datadog fills the $variables. */
export const DATADOG_WEBHOOK_PAYLOAD = {
  alert_id: '$ALERT_ID', alert_transition: '$ALERT_TRANSITION', alert_type: '$ALERT_TYPE', alert_priority: '$ALERT_PRIORITY', alert_title: '$ALERT_TITLE',
  alert_scope: '$ALERT_SCOPE', alert_query: '$ALERT_QUERY', hostname: '$HOSTNAME', tags: '$TAGS', body: '$EVENT_MSG', link: '$LINK', date: '$DATE', event_id: '$ID',
};
