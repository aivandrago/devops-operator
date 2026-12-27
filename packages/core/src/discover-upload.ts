/**
 * A discover scan sent from the person's own machine (docs/discover.md §6): `dop discover --send`, or the JSON of
 * `dop discover --json` dropped on Sources → Discover. A dop that runs elsewhere (a cluster, a server) cannot read the
 * person's config files, and it should not: the scan runs on their machine and only its names come here.
 *
 * What arrives is not trusted. `cleanScan` keeps the shape `scanHost` makes and nothing else: known groups, kinds and
 * warning codes, bounded lengths, links inside the dashboard only, resources of the four kinds discover proposes with
 * this API version. A finding with any string that looks like a secret value (a token, a key, a long random string)
 * is dropped whole and named in `problems`: a secret never reaches the state, a page or a log. Fingerprints are made
 * here again. The drafts then take the usual path: proposals, the tiers and approvals of this profile.
 */
import { secretKinds } from './redact.js';
import { GROUP_TITLES, WARNING_CODES, finding, type DiscoverGroup, type DiscoverWarning, type Discovery, type Draft, type Finding } from './discover.js';

export class ScanError extends Error {}

const API = 'dop.hypersurgery.dev/v1alpha1';
const KINDS = ['Credential', 'ToolServer', 'CloudAccount', 'Policy'] as const;
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Links of a warning or a draft: a page of this dashboard, never another address or a script. */
const HREF = /^#[A-Za-z0-9/_?=&.,:%+-]{0,200}$/;
const MAX = { findings: 500, facts: 40, warnings: 20, drafts: 20, rules: 400, paths: 200, problems: 100, text: 600, depth: 8 };

type Doc = Record<string, unknown>;
const isObj = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = MAX.text): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);
const need = (v: unknown, what: string, max?: number): string => { const s = str(v, max); if (s === undefined) throw new ScanError(what); return s; };

/** Every string of a value (keys too) with where it is ("drafts.0.doc.spec"), depth-bounded; throws on a deeper or a non-JSON value. */
function strings(v: unknown, out: [string, string][], at = '', depth = 0): [string, string][] {
  if (depth > MAX.depth) throw new ScanError('nested too deep');
  if (typeof v === 'string') out.push([v, at]);
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, out, at ? `${at}.${i}` : String(i), depth + 1));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) { out.push([k, at]); strings(x, out, at && /^[A-Za-z][A-Za-z0-9]{0,30}$/.test(k) ? `${at}.${k}` : /^[A-Za-z][A-Za-z0-9]{0,30}$/.test(k) ? k : `${at}.*`, depth + 1); }
  else if (v !== null && typeof v !== 'number' && typeof v !== 'boolean') throw new ScanError('not JSON data');
  return out;
}
const ASSIGN = /\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?(?=[^\s"',;]*[0-9!@#$%^&*+/])[^\s"',;]{6,}/i;
const PREFIX = /(^|[^A-Za-z0-9])(gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-|ATATT|AKIA|ASIA|AIza|ya29\.|dop_v1_|npm_|pypi-)[A-Za-z0-9_-]{8,}/;
/**
 * Does a string hold a secret value? A known token shape anywhere in it (redact.ts patterns, known prefixes), or a
 * word that is long and random: 32+ characters of mixed case and digits, or 40+ hex digits. Names, ids, UUIDs, paths
 * and sentences pass: scanHost never puts a value here, this is the second check for a scan from elsewhere.
 */
export function looksSecret(s: string): boolean {
  // "password=…" counts when the value is not a plain word: a label like "Credential mcp-jira-secret: reference …" is a name
  if (secretKinds(s).some((k) => k !== 'assignment') || PREFIX.test(s) || ASSIGN.test(s)) return true;
  return s.split(/[\s,;:()"'`=\[\]{}<>|→]+/).some((w) => (w.length >= 32 && /[a-z]/.test(w) && /[A-Z]/.test(w) && /[0-9]/.test(w) && !/^https?/.test(w) && (w.match(/[/.-]/g)?.length ?? 0) < 4)
    || /^[0-9a-f]{40,}$/i.test(w));
}
/** Where in a value a string longer than a name, or one that looks like a secret, is ('' when none). */
function secretAt(v: unknown): string | undefined {
  const hit = strings(v, []).find(([s]) => s.length > MAX.text || looksSecret(s));
  return hit ? hit[1] || 'the finding' : undefined;
}
const secretIn = (v: unknown): boolean => secretAt(v) !== undefined;

function link(v: unknown): { label: string; href: string } | undefined {
  if (!isObj(v)) return undefined;
  const label = str(v.label, 120);
  const href = str(v.href, 201);
  return label && href && HREF.test(href) ? { label, href } : undefined;
}

function warning(v: unknown): DiscoverWarning {
  if (!isObj(v) || !WARNING_CODES.includes(v.code as never)) throw new ScanError('a warning of an unknown kind');
  const a = link(v.action);
  return { code: v.code as DiscoverWarning['code'], text: need(v.text, 'a warning without its text'), ...(a ? { action: a } : {}) };
}

function draft(v: unknown): Draft {
  if (!isObj(v) || !KINDS.includes(v.kind as never)) throw new ScanError('a proposal of a kind discover does not make');
  const kind = v.kind as Draft['kind'];
  const name = need(v.name, 'a proposal without a name', 63);
  if (!NAME.test(name)) throw new ScanError(`the name ${name.slice(0, 63)} is not a resource name`);
  let doc: Doc = {};
  let rules: Doc[] | undefined;
  if (kind === 'Policy') {
    if (!Array.isArray(v.rules) || !v.rules.length || v.rules.length > MAX.rules || !v.rules.every(isObj)) throw new ScanError('permission rules: a list of rules');
    rules = (v.rules as Doc[]).map((r) => ({ ...r }));
  } else {
    if (!isObj(v.doc) || v.doc.apiVersion !== API || v.doc.kind !== kind || !isObj(v.doc.metadata) || v.doc.metadata.name !== name || !isObj(v.doc.spec)) throw new ScanError(`${kind} ${name}: not a resource of this kind and name`);
    // the service sets the workspace; nothing else of metadata is taken
    doc = { apiVersion: API, kind, metadata: { name }, spec: structuredClone(v.doc.spec) };
  }
  const alt = link(v.alternative);
  return { kind, name, doc, label: need(v.label, `${kind} ${name}: no label`), checked: v.checked === true, ...(rules ? { rules } : {}), ...(alt ? { alternative: alt } : {}) };
}

function one(v: unknown): Finding {
  if (!isObj(v)) throw new ScanError('a finding is not an object');
  const id = need(v.id, 'a finding without an id', 200);
  if (!(typeof v.group === 'string' && v.group in GROUP_TITLES)) throw new ScanError(`${id}: an unknown group`);
  const list = <T>(x: unknown, max: number, f: (y: unknown) => T, what: string): T[] => {
    if (x === undefined) return [];
    if (!Array.isArray(x) || x.length > max) throw new ScanError(`${id}: ${what}`);
    return x.map(f);
  };
  const f = {
    id, group: v.group as DiscoverGroup, tool: need(v.tool, `${id}: no tool`, 40), title: need(v.title, `${id}: no title`, 200),
    facts: list(v.facts, MAX.facts, (y) => need(y, `${id}: a detail that is not text`), 'too many details'),
    file: need(v.file, `${id}: no file`, 300),
    warnings: list(v.warnings, MAX.warnings, warning, 'too many warnings'),
    drafts: list(v.drafts, MAX.drafts, draft, 'too many proposals'),
  };
  const at = secretAt(f);
  if (at !== undefined) throw new ScanError(`${id}: a value looks like a secret (in ${at})`);
  return finding(f);
}

/**
 * The scan as dop keeps it, or a ScanError saying why not. Findings that fail are dropped one by one and named in
 * `problems`; a scan that is not a scan at all (no findings list, too many) is refused whole.
 */
export function cleanScan(raw: unknown, now: number): Discovery {
  const v = isObj(raw) && isObj(raw.scan) ? raw.scan : raw;
  if (!isObj(v) || !Array.isArray(v.findings)) throw new ScanError('not a discover scan: the JSON of `dop discover --json` has a findings list');
  if (v.findings.length > MAX.findings) throw new ScanError(`at most ${MAX.findings} findings`);
  const findings: Finding[] = [];
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const x of v.findings) {
    try {
      const f = one(x);
      if (ids.has(f.id)) { problems.push(`${f.id}: twice, the second dropped`); continue; }
      ids.add(f.id);
      findings.push(f);
    } catch (e) {
      // the reason only: never the value that failed
      problems.push(`dropped ${e instanceof ScanError ? e.message : 'a finding that could not be read'}`);
    }
  }
  const paths = Array.isArray(v.paths) ? v.paths.slice(0, MAX.paths).filter(isObj).map((p) => ({ id: str(p.id, 40) ?? '', path: str(p.path, 300) ?? '', found: p.found === true })).filter((p) => p.id && p.path && !secretIn(p)) : [];
  for (const p of Array.isArray(v.problems) ? v.problems.slice(0, MAX.problems) : []) { const s = str(p); if (s && !secretIn(s)) problems.push(s); }
  const home = str(v.home, 300);
  const at = typeof v.at === 'number' && Number.isFinite(v.at) && v.at > 0 ? Math.min(v.at, now) : now;
  return { at, home: home && !secretIn(home) ? home : '~', paths, findings, problems };
}
