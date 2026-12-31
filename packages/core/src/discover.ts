/**
 * Discover (docs/discover.md, SPEC §5.19): what a person's own machine is already signed in to, found by reading their
 * config files, with no network and no model ($0).
 *
 * The one rule: dop never keeps a person's passwords, keys, tokens or second factors. The scanner reads config files
 * for NAMES only (hosts, profiles, accounts, contexts, servers, registries) and whether a secret is there, never its
 * value: a finding, a proposal, a log line or an API answer holds no secret. What it proposes CONNECTS to the sign-in
 * that is there (a `host-config` Credential: the CLI's own helper is asked at use time, see host-helper.ts), it does
 * not copy it.
 *
 * - `KNOWN_PATHS`: the config files and folders read, by tool. Only these are mounted into dop's container, read-only
 *   (`mountPlan`), never the whole home folder: no private key of ~/.ssh, no Claude transcript, no browser profile.
 * - `scanHost`: one pass over them; a parser per tool, each tolerant of a missing or broken file.
 * - `claudeMemory`: the person's CLAUDE.md files and Claude memory notes as candidate facts, after a secret scan.
 * - claude.ai connectors and the MCP servers no known file holds (plugins, other scopes): from what `claude mcp list`
 *   says (discover-claude.ts), names and hosts only, when the scan is given it; else the connector names in ~/.claude.json.
 *
 * A layout maps the person's paths into the container: the file `/Users/anna/.aws/config` is read at
 * `<root>/Users/anna/.aws/config`, so the same code reads the host (root '') and the container (root /host/root).
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseOne } from '@devops-operator/resources';
import { SYSTEMS, connectHref } from './connect-system.js';
import type { McpListEntry, McpListRun } from './discover-claude.js';
import { secretKinds } from './redact.js';
import { CONTAINER_ROOT, KNOWN_PATHS, claudeProjects, homePath, isDir, isFile, list, mountPlan, readText, seen, tilde, type HostLayout, type KnownPath, type Mount } from './discover-paths.js';

export { CONTAINER_ROOT, KNOWN_PATHS, claudeProjects, mountPlan, seen, type HostLayout, type KnownPath, type Mount };


export type DiscoverGroup = 'cloud' | 'kubernetes' | 'code' | 'trackers' | 'servers' | 'containers' | 'identity' | 'claude-mcp' | 'claude-connectors' | 'claude-permissions' | 'claude-memory';
export const GROUP_TITLES: Record<DiscoverGroup, string> = {
  cloud: 'Clouds', kubernetes: 'Kubernetes', code: 'Code hosting', trackers: 'Trackers and other CLIs', servers: 'Servers (SSH)',
  containers: 'Container registries', identity: 'Who you are', 'claude-mcp': 'Claude Code: MCP servers', 'claude-connectors': 'Claude Code: claude.ai connectors', 'claude-permissions': 'Claude Code: permissions',
  'claude-memory': 'Claude Code: instructions and memory',
};


// ---------------------------------------------------------------- findings

export const WARNING_CODES = ['admin', 'secret-in-file', 'keychain-only', 'oauth', 'static-keys', 'exec-plugin', 'needs-image', 'sse', 'env-ref', 'unreadable', 'claude-ai'] as const;
export type WarningCode = typeof WARNING_CODES[number];
export interface DiscoverWarning {
  code: WarningCode;
  text: string;
  /** What the person can do about it in dop. */
  action?: { label: string; href: string };
}

/** A resource discover would propose: shown first, proposed only when ticked, in force only when approved. */
export interface Draft {
  kind: 'Credential' | 'ToolServer' | 'CloudAccount' | 'Policy';
  name: string;
  /** The resource without workspace (the service sets it); never a secret value. */
  doc: Record<string, unknown>;
  label: string;
  /** Ticked when the page opens. */
  checked: boolean;
  /** Policy drafts: the permission rules to add (merged into the profile's Policy by the service). */
  rules?: Record<string, unknown>[];
  /** For a secret in a file: the other way (paste it into a dop connection). */
  alternative?: { label: string; href: string };
}

export interface Finding {
  /** Stable over scans: `<tool>:<what>:<name>`. */
  id: string;
  group: DiscoverGroup;
  tool: string;
  title: string;
  /** Detail lines: names only. */
  facts: string[];
  /** Where it was found, with ~ for the home folder. */
  file: string;
  warnings: DiscoverWarning[];
  drafts: Draft[];
  /** sha256 of the names-only content: a changed fingerprint is a changed finding. */
  fingerprint: string;
}

export interface Discovery {
  at: number;
  home: string;
  /** The known paths and whether each was there. */
  paths: { id: string; path: string; found: boolean }[];
  findings: Finding[];
  /** Lines for files that could not be read (broken YAML …): names only. */
  problems: string[];
}

// ---------------------------------------------------------------- small helpers

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** A resource name from anything: lower case, digits, dashes, at most 63. */
export function slug(...parts: string[]): string {
  const s = parts.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  const cut = s.slice(0, 63).replace(/-+$/, '');
  return cut || 'x';
}

/** INI as the AWS, gcloud and git CLIs write it. Values are returned to the parser, which keeps names only. */
export function parseIni(text: string): { section: string; keys: Record<string, string> }[] {
  const out: { section: string; keys: Record<string, string> }[] = [];
  let cur: { section: string; keys: Record<string, string> } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const s = /^\[(.+)\]$/.exec(line);
    if (s) { cur = { section: s[1]!.trim(), keys: {} }; out.push(cur); continue; }
    const kv = /^([^=]+?)\s*=\s*(.*)$/.exec(line);
    if (kv && cur) cur.keys[kv[1]!.trim().toLowerCase()] = kv[2]!.trim();
  }
  return out;
}

const SECRET_KEY = /(token|secret|passw(or)?d|pwd|api[_-]?key|apikey|auth|credential|private[_-]?key|session|cookie|bearer|signature|pat)$/i;
const SECRET_KEY_ANY = /(token|secret|passw(or)?d|api[_-]?key|apikey|credential|private[_-]?key|bearer)/i;
/** Does a config key hold a secret by its name? */
export const secretKey = (k: string) => SECRET_KEY.test(k) || SECRET_KEY_ANY.test(k);
/** Does a value look like a secret by its shape (a known token, a JWT, a long random string)? */
export function secretValue(v: string): boolean {
  const t = v.trim();
  if (!t || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(t)) return false; // ${VAR}: a reference to the environment
  if (secretKinds(t).length) return true;
  if (/^(gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-|ATATT|AKIA|ASIA|AIza|ya29\.|dop_v1_|npm_|pypi-)/.test(t)) return true;
  if (/^(Bearer|Basic|token)\s+\S{8,}/i.test(t)) return true;
  // long and random: letters and digits mixed, few separators
  return t.length >= 24 && !/\s/.test(t) && /[A-Za-z]/.test(t) && /[0-9]/.test(t) && !/^https?:\/\//.test(t) && !t.includes('/') && (t.match(/[-_.]/g)?.length ?? 0) < 6;
}

const ADMIN = /(^|[^a-z])(admin|administrator|administratoraccess|poweruser|power-user|fullaccess|full-access|owner|root|superuser|cluster-admin|breakglass|break-glass)([^a-z]|$)/i;
/** An admin-looking name: by its name only, never by asking the cloud. */
export const adminLooking = (...names: (string | undefined)[]) => names.some((n) => !!n && ADMIN.test(n));
const READONLY = /(read[-_ ]?only|readonly|viewonly|view[-_ ]?only|viewer|auditor|securityaudit|reader)/i;

/** A finding with its fingerprint (also for a scan sent from another machine: the fingerprint is made here again). */
export function finding(f: Omit<Finding, 'fingerprint'>): Finding {
  // the fingerprint: what is shown, never a value (there is none)
  return { ...f, fingerprint: sha(JSON.stringify([f.title, f.facts, f.warnings.map((w) => w.code), f.drafts.map((d) => [d.kind, d.name, d.doc])])) };
}

const API = 'dop.hypersurgery.dev/v1alpha1';
const credential = (name: string, ref: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ apiVersion: API, kind: 'Credential', metadata: { name }, spec: { type: 'host-config', fromHostConfig: ref, ...extra } });

const SIGN_IN_IN_DOP = (what: string) => ({ label: `Sign in inside dop once (${what})`, href: '#connect' });

// ---------------------------------------------------------------- the tools

function scanGh(l: HostLayout, out: Finding[], problems: string[]): void {
  const file = homePath(l, '.config/gh/hosts.yml');
  const text = readText(l, file);
  if (text === undefined) return;
  const p = parseOne(text);
  if (p.error || !p.doc) { problems.push(`${tilde(l, file)}: not YAML`); return; }
  for (const [host, raw] of Object.entries(p.doc as unknown as Record<string, unknown>)) {
    const v = (raw ?? {}) as Record<string, unknown>;
    const user = typeof v.user === 'string' ? v.user : undefined;
    const users = v.users && typeof v.users === 'object' ? Object.keys(v.users as object) : [];
    const inFile = typeof v.oauth_token === 'string' || Object.values((v.users ?? {}) as Record<string, Record<string, unknown>>).some((u) => u && typeof u.oauth_token === 'string');
    const warnings: DiscoverWarning[] = inFile ? [] : [{ code: 'keychain-only', text: 'gh keeps this token in the system keychain: a container cannot reach it. Sign in inside dop once, or run `gh auth login --insecure-storage` on your machine.', action: SIGN_IN_IN_DOP('GitHub') }];
    const name = slug('gh', host === 'github.com' ? '' : host, user ?? '');
    out.push(finding({
      id: `gh:host:${host}`, group: 'code', tool: 'gh', title: `GitHub CLI: ${host}${user ? ` as ${user}` : ''}`,
      facts: [`host ${host}`, ...(user ? [`user ${user}`] : []), ...(users.length > 1 ? [`users ${users.join(', ')}`] : []), `token: ${inFile ? 'in gh\'s own file (reachable, read by gh at use time)' : 'in the keychain'}`, ...(typeof v.git_protocol === 'string' ? [`git over ${v.git_protocol}`] : [])],
      file: tilde(l, file), warnings,
      drafts: [{ kind: 'Credential', name, label: `Credential ${name}: gh auth token for ${host}, at use time`, checked: inFile, doc: credential(name, { tool: 'gh', host, ...(user ? { account: user } : {}), readOnly: true }) }],
    }));
  }
}

function scanGcloud(l: HostLayout, out: Finding[], problems: string[]): void {
  const dir = homePath(l, '.config/gcloud');
  if (!isDir(l, dir)) return;
  const active = (readText(l, join(dir, 'active_config')) ?? 'default').trim() || 'default';
  const accounts = list(l, join(dir, 'legacy_credentials'));
  const signedIn = isFile(l, join(dir, 'credentials.db')) || accounts.length > 0;
  const adcText = readText(l, join(dir, 'application_default_credentials.json'));
  let adc: string | undefined;
  if (adcText !== undefined) {
    // only its type: the file holds a refresh token or a key
    try { const j = JSON.parse(adcText) as { type?: unknown }; adc = typeof j.type === 'string' ? j.type : 'unknown'; } catch { adc = 'unreadable'; }
  }
  const confs = list(l, join(dir, 'configurations')).filter((f) => f.startsWith('config_'));
  for (const f of confs) {
    const conf = f.slice('config_'.length);
    const text = readText(l, join(dir, 'configurations', f));
    if (text === undefined) { problems.push(`~/.config/gcloud/configurations/${f}: unreadable`); continue; }
    const ini = parseIni(text);
    const get = (sec: string, k: string) => ini.find((s) => s.section === sec)?.keys[k];
    const account = get('core', 'account');
    const project = get('core', 'project');
    const region = get('compute', 'region');
    const impersonate = get('auth', 'impersonate_service_account');
    const admin = adminLooking(account, impersonate);
    const name = slug('gcloud', conf);
    const warnings: DiscoverWarning[] = [];
    if (admin) warnings.push({ code: 'admin', text: `${account ?? impersonate} looks like an admin account by its name. dop uses it for reads; a viewer account (roles/viewer) is safer. Using it needs an approved step (mintTier W1).` });
    if (!signedIn) warnings.push({ code: 'keychain-only', text: 'No gcloud sign-in is stored in the config folder: run `gcloud auth login` on your machine, or sign in inside dop once.', action: SIGN_IN_IN_DOP('Google Cloud') });
    const id = `gcloud:config:${conf}`;
    out.push(finding({
      id, group: 'cloud', tool: 'gcloud', title: `Google Cloud: configuration ${conf}${conf === active ? ' (active)' : ''}`,
      facts: [...(account ? [`account ${account}`] : []), ...(project ? [`project ${project}`] : []), ...(region ? [`region ${region}`] : []), ...(impersonate ? [`impersonates ${impersonate}`] : []),
        `application default credentials: ${adc ? `present (${adc})` : 'none'}`],
      file: `~/.config/gcloud/configurations/${f}`, warnings,
      drafts: [{ kind: 'Credential', name, label: `Credential ${name}: gcloud auth print-access-token, at use time`, checked: signedIn && conf === active,
        doc: credential(name, { tool: 'gcloud', configuration: conf, ...(account ? { account } : {}), readOnly: true }, admin ? { mintTier: 'W1' } : {}) }],
    }));
  }
}

function scanAws(l: HostLayout, out: Finding[], problems: string[]): void {
  const cfgFile = homePath(l, '.aws/config');
  const credFile = homePath(l, '.aws/credentials');
  const cfg = readText(l, cfgFile);
  const creds = readText(l, credFile);
  if (cfg === undefined && creds === undefined) return;
  const sections = cfg !== undefined ? parseIni(cfg) : [];
  // the credentials file: which profiles have static keys there, never the keys
  const keyed = new Set<string>();
  for (const s of creds !== undefined ? parseIni(creds) : []) if (Object.keys(s.keys).some((k) => k === 'aws_access_key_id' || k === 'aws_secret_access_key')) keyed.add(s.section);
  const profiles = new Map<string, Record<string, string>>();
  const sso = new Map<string, Record<string, string>>();
  for (const s of sections) {
    if (s.section === 'default') profiles.set('default', s.keys);
    else if (s.section.startsWith('profile ')) profiles.set(s.section.slice(8).trim(), s.keys);
    else if (s.section.startsWith('sso-session ')) sso.set(s.section.slice(12).trim(), s.keys);
  }
  for (const k of keyed) if (!profiles.has(k)) profiles.set(k, {});
  for (const [name, s] of sso) {
    let host = '';
    try { host = s.sso_start_url ? new URL(s.sso_start_url).hostname : ''; } catch { /* not a URL */ }
    out.push(finding({ id: `aws:sso-session:${name}`, group: 'cloud', tool: 'aws', title: `AWS: SSO session ${name}`,
      facts: [...(host ? [`start ${host}`] : []), ...(s.sso_region ? [`region ${s.sso_region}`] : []), ...(s.sso_registration_scopes ? [`scopes ${s.sso_registration_scopes}`] : [])],
      file: tilde(l, cfgFile), warnings: [], drafts: [] }));
  }
  const readOnlyIn = (acct: string | undefined, except: string) => [...profiles.entries()].find(([n, p]) => n !== except && acct && (p.sso_account_id === acct || accountOf(p.role_arn) === acct) && READONLY.test(`${p.sso_role_name ?? ''} ${p.role_arn ?? ''} ${n}`))?.[0];
  for (const [name, p] of profiles) {
    const kind = p.sso_session || p.sso_start_url ? 'SSO' : p.role_arn ? 'assume role' : p.credential_process ? 'credential process' : keyed.has(name) ? 'static keys' : p.web_identity_token_file ? 'web identity' : 'settings only';
    const acct = p.sso_account_id ?? accountOf(p.role_arn);
    const role = p.sso_role_name ?? roleOf(p.role_arn);
    const admin = adminLooking(role, name, p.role_arn);
    const warnings: DiscoverWarning[] = [];
    if (admin) {
      const alt = readOnlyIn(acct, name);
      warnings.push({ code: 'admin', text: `${role ?? name} looks like an admin role by its name. dop only needs to read: ${alt ? `use the profile ${alt} (read-only) instead` : 'a read-only role (ReadOnlyAccess or ViewOnlyAccess) is safer'}. Using this one needs an approved step (mintTier W1).` });
    }
    if (kind === 'static keys') warnings.push({ code: 'static-keys', text: 'This profile has long-lived keys in ~/.aws/credentials. dop never copies them; at use time aws hands them out for one step only. An SSO or role profile is safer.' });
    const cname = slug('aws', name);
    const drafts: Draft[] = kind === 'settings only' ? [] : [{ kind: 'Credential', name: cname, label: `Credential ${cname}: aws configure export-credentials --profile ${name}, at use time`, checked: !admin && kind !== 'static keys',
      doc: credential(cname, { tool: 'aws', profile: name, readOnly: true }, { ...(p.region ? { region: p.region } : {}), ...(admin ? { mintTier: 'W1' } : {}) }) }];
    // a role profile in a region: the same role as a read-only cloud account by federation, once its trust allows dop
    if (p.role_arn && acct && /^arn:aws:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/.test(p.role_arn) && p.region && /^[a-z]{2}-[a-z]+-[0-9]$/.test(p.region) && !admin) {
      const an = slug('aws', name, 'account');
      drafts.push({ kind: 'CloudAccount', name: an, label: `CloudAccount ${an}: read-only by federation (the role must trust dop: Connections → All sign-ins → Cloud accounts → templates)`, checked: false,
        doc: { apiVersion: API, kind: 'CloudAccount', metadata: { name: an }, spec: { provider: 'aws', title: `AWS ${name}`, mode: 'read-only', aws: { accountId: acct, roleArn: p.role_arn, region: p.region } } } });
    }
    out.push(finding({
      id: `aws:profile:${name}`, group: 'cloud', tool: 'aws', title: `AWS: profile ${name}`,
      facts: [`sign-in: ${kind}`, ...(acct ? [`account ${acct}`] : []), ...(role ? [`role ${role}`] : []), ...(p.sso_session ? [`SSO session ${p.sso_session}`] : []), ...(p.source_profile ? [`from profile ${p.source_profile}`] : []), ...(p.region ? [`region ${p.region}`] : []), ...(p.mfa_serial ? ['MFA'] : [])],
      file: tilde(l, cfgFile), warnings, drafts,
    }));
  }
}
const accountOf = (arn?: string) => /^arn:aws[a-z-]*:iam::([0-9]{12}):/.exec(arn ?? '')?.[1];
const roleOf = (arn?: string) => /:role\/(.+)$/.exec(arn ?? '')?.[1]?.split('/').pop();

function scanKube(l: HostLayout, out: Finding[], problems: string[]): void {
  const file = homePath(l, '.kube/config');
  const text = readText(l, file);
  if (text === undefined) return;
  const p = parseOne(text);
  if (p.error || !p.doc) { problems.push(`${tilde(l, file)}: not YAML`); return; }
  const d = p.doc as unknown as { contexts?: { name: string; context?: { cluster?: string; user?: string; namespace?: string } }[]; clusters?: { name: string; cluster?: { server?: string } }[]; users?: { name: string; user?: Record<string, unknown> }[]; 'current-context'?: string };
  const server = (c?: string) => { const s = d.clusters?.find((x) => x.name === c)?.cluster?.server; try { return s ? new URL(s).host : undefined; } catch { return undefined; } };
  const userKind = (u?: Record<string, unknown>): string => {
    if (!u) return 'none';
    if (u.exec && typeof u.exec === 'object') return `exec plugin ${String((u.exec as { command?: unknown }).command ?? '?').split('/').pop()}`;
    if (u['auth-provider']) return `auth provider ${String((u['auth-provider'] as { name?: unknown }).name ?? '?')}`;
    if (u.token || u.tokenFile) return 'token';
    if (u['client-certificate-data'] || u['client-certificate']) return 'client certificate';
    if (u.username || u.password) return 'user and password';
    return 'none';
  };
  for (const c of d.contexts ?? []) {
    if (!c || typeof c.name !== 'string') continue;
    const u = d.users?.find((x) => x.name === c.context?.user);
    const kind = userKind(u?.user);
    const admin = adminLooking(c.context?.user, c.name);
    const warnings: DiscoverWarning[] = [];
    if (admin) warnings.push({ code: 'admin', text: `${c.context?.user ?? c.name} looks like a cluster admin by its name. dop reads with it; a user bound to the view role is safer. Using it needs an approved step (mintTier W1).` });
    if (kind.startsWith('exec plugin')) warnings.push({ code: 'exec-plugin', text: `The user signs in through ${kind.slice('exec plugin '.length)}: that CLI's own sign-in must be found too (aws or gcloud above).` });
    if (kind === 'token' || kind === 'client certificate' || kind === 'user and password') warnings.push({ code: 'secret-in-file', text: `~/.kube/config holds this user's ${kind}. dop never copies it into its state: kubectl reads it at use time, for one step.` });
    const name = slug('kube', c.name);
    out.push(finding({
      id: `kube:context:${c.name}`, group: 'kubernetes', tool: 'kubectl', title: `Kubernetes: context ${c.name}${d['current-context'] === c.name ? ' (current)' : ''}`,
      facts: [`cluster ${c.context?.cluster ?? '?'}${server(c.context?.cluster) ? ` at ${server(c.context?.cluster)}` : ''}`, `user ${c.context?.user ?? '?'} (${kind})`, ...(c.context?.namespace ? [`namespace ${c.context.namespace}`] : [])],
      file: tilde(l, file), warnings,
      drafts: [{ kind: 'Credential', name, label: `Credential ${name}: kubectl config view --minify --context ${c.name}, at use time`, checked: !admin && d['current-context'] === c.name,
        doc: credential(name, { tool: 'kubectl', context: c.name, readOnly: true }, admin ? { mintTier: 'W1' } : {}) }],
    }));
  }
}

/** A YAML or JSON config of another CLI: the names in it, and whether a secret is in the file. */
function names(doc: unknown, path: string[] = [], out: { names: string[]; secrets: string[] } = { names: [], secrets: [] }): { names: string[]; secrets: string[] } {
  if (out.names.length > 40) return out;
  if (Array.isArray(doc)) { doc.slice(0, 20).forEach((x, i) => names(x, [...path, String(i)], out)); return out; }
  if (doc && typeof doc === 'object') {
    for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        if (secretKey(k) || (typeof v === 'string' && secretValue(v))) { if (v !== '' && v !== false) out.secrets.push([...path, k].join('.')); continue; }
        if (/^(host|hostname|server|url|endpoint|user|username|login|workspace|project|key|context|name|org|organization|account|api_host|default_workspace|subscription)$/i.test(k) && typeof v === 'string' && v.length < 200) out.names.push(`${k} ${v}`);
      } else names(v, [...path, k], out);
    }
  }
  return out;
}

function scanOther(l: HostLayout, out: Finding[], problems: string[]): void {
  const others: { id: string; tool: string; title: string; group: DiscoverGroup; dir: string; files: string[]; href: string; what: string }[] = [
    { id: 'bkt', tool: 'bkt', title: 'Bitbucket CLI', group: 'code', dir: '.config/bkt', files: ['config.yml', 'config.yaml', 'config.json', 'hosts.yml'], href: connectHref('bitbucket'), what: 'Bitbucket' },
    { id: 'jira', tool: 'jira-cli', title: 'jira-cli', group: 'trackers', dir: '.config/.jira', files: ['.config.yml'], href: connectHref('jira'), what: 'Jira' },
    { id: 'glab', tool: 'glab', title: 'GitLab CLI', group: 'code', dir: '.config/glab-cli', files: ['config.yml'], href: connectHref('git'), what: 'GitLab' },
    { id: 'doctl', tool: 'doctl', title: 'DigitalOcean CLI', group: 'cloud', dir: '.config/doctl', files: ['config.yaml'], href: '#connect', what: 'DigitalOcean' },
  ];
  for (const o of others) {
    const k = KNOWN_PATHS.find((x) => x.id === o.id);
    for (const base of [o.dir, ...(k?.mac ? [k.mac] : [])]) {
      for (const f of o.files) {
        const file = homePath(l, join(base, f));
        const text = readText(l, file);
        if (text === undefined) continue;
        const p: { doc?: unknown; error?: string } = f.endsWith('.json') ? (() => { try { return { doc: JSON.parse(text) as unknown }; } catch { return { error: 'not JSON' }; } })() : parseOne(text);
        if (p.error) { problems.push(`${tilde(l, file)}: ${p.error === 'not JSON' ? 'not JSON' : 'not YAML'}`); continue; }
        const n = names(p.doc);
        const warnings: DiscoverWarning[] = n.secrets.length
          ? [{ code: 'secret-in-file', text: `${o.title} keeps a secret in this file (${n.secrets.slice(0, 3).join(', ')}). dop never reads it into its state: add a ${o.what} connection in dop (you paste it) if dop should use it.`, action: { label: `Add a ${o.what} connection`, href: o.href } }]
          : [{ code: 'keychain-only', text: `${o.title} keeps its token outside this file (the keychain or an environment variable): sign in inside dop once.`, action: SIGN_IN_IN_DOP(o.what) }];
        out.push(finding({ id: `${o.id}:config:${base}/${f}`, group: o.group, tool: o.tool, title: `${o.title}`, facts: n.names.slice(0, 12), file: tilde(l, file), warnings, drafts: [] }));
      }
    }
  }
  // Azure: subscriptions and users from azureProfile.json (never msal_token_cache)
  const az = homePath(l, '.azure/azureProfile.json');
  const azt = readText(l, az);
  if (azt !== undefined) {
    try {
      const j = JSON.parse(azt.replace(/^\uFEFF/, '')) as { subscriptions?: { name?: string; id?: string; isDefault?: boolean; user?: { name?: string; type?: string } }[] };
      for (const s of j.subscriptions ?? []) {
        if (!s.id) continue;
        out.push(finding({ id: `az:subscription:${s.id}`, group: 'cloud', tool: 'az', title: `Azure: subscription ${s.name ?? s.id}${s.isDefault ? ' (default)' : ''}`,
          facts: [`id ${s.id}`, ...(s.user?.name ? [`${s.user.type ?? 'user'} ${s.user.name}`] : [])], file: tilde(l, az),
          warnings: adminLooking(s.user?.name) ? [{ code: 'admin', text: `${s.user?.name} looks like an admin account by its name; a Reader role is safer.` }] : [], drafts: [] }));
      }
    } catch { problems.push('~/.azure/azureProfile.json: not JSON'); }
  }
}

function scanSsh(l: HostLayout, out: Finding[]): void {
  const file = homePath(l, '.ssh/config');
  const text = readText(l, file);
  if (text === undefined) return;
  let cur: { hosts: string[]; keys: Record<string, string> } | undefined;
  const blocks: { hosts: string[]; keys: Record<string, string> }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s*=?\s*(.*)$/.exec(line);
    if (!m) continue;
    const k = m[1]!.toLowerCase();
    if (k === 'host') { cur = { hosts: m[2]!.split(/\s+/).filter(Boolean), keys: {} }; blocks.push(cur); } else if (k === 'match') cur = undefined;
    else if (cur && ['hostname', 'user', 'port', 'proxyjump'].includes(k)) cur.keys[k] = m[2]!;
    else if (cur && k === 'identityfile') cur.keys.identityfile = 'yes';
  }
  for (const b of blocks) for (const h of b.hosts) {
    if (/[*?!]/.test(h)) continue;
    out.push(finding({ id: `ssh:host:${h}`, group: 'servers', tool: 'ssh', title: `SSH: ${h}`,
      facts: [...(b.keys.hostname ? [`address ${b.keys.hostname}`] : []), ...(b.keys.user ? [`user ${b.keys.user}`] : []), ...(b.keys.port ? [`port ${b.keys.port}`] : []), ...(b.keys.proxyjump ? [`through ${b.keys.proxyjump}`] : []), ...(b.keys.identityfile ? ['a key file is named (never read)'] : [])],
      file: tilde(l, file), warnings: [], drafts: [] }));
  }
}

function scanDocker(l: HostLayout, out: Finding[], problems: string[]): void {
  const file = homePath(l, '.docker/config.json');
  const text = readText(l, file);
  if (text === undefined) return;
  let j: { auths?: Record<string, { auth?: string; identitytoken?: string }>; credsStore?: string; credHelpers?: Record<string, string> };
  try { j = JSON.parse(text); } catch { problems.push(`${tilde(l, file)}: not JSON`); return; }
  const regs = new Set([...Object.keys(j.auths ?? {}), ...Object.keys(j.credHelpers ?? {})]);
  for (const r of regs) {
    const a = j.auths?.[r];
    const inFile = !!(a && (a.auth || a.identitytoken));
    const helper = j.credHelpers?.[r] ?? j.credsStore;
    out.push(finding({ id: `docker:registry:${r}`, group: 'containers', tool: 'docker', title: `Registry ${r}`,
      facts: [inFile ? 'sign-in: in config.json' : helper ? `sign-in: credential store ${helper}` : 'sign-in: none'],
      file: tilde(l, file), warnings: inFile ? [{ code: 'secret-in-file', text: 'config.json holds this registry\'s sign-in. dop never reads it; workers pull with their own pull secret.' }] : helper ? [{ code: 'keychain-only', text: `Docker keeps it in ${helper}, which a container cannot reach.` }] : [], drafts: [] }));
  }
}

function scanGit(l: HostLayout, out: Finding[]): void {
  const file = homePath(l, '.gitconfig');
  const text = readText(l, file);
  if (text === undefined) return;
  const ini = parseIni(text);
  const u = ini.find((s) => s.section === 'user')?.keys ?? {};
  const helper = ini.find((s) => s.section === 'credential')?.keys.helper;
  if (!u.name && !u.email && !helper) return;
  out.push(finding({ id: 'git:user', group: 'identity', tool: 'git', title: `git: ${u.name ?? '?'}${u.email ? ` <${u.email}>` : ''}`,
    facts: [...(u.name ? [`name ${u.name}`] : []), ...(u.email ? [`e-mail ${u.email}`] : []), ...(helper ? [`credential helper ${helper.split(/\s/)[0]}`] : [])], file: tilde(l, file), warnings: [], drafts: [] }));
}

// ---------------------------------------------------------------- Claude Code

interface McpEntry { type?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
/** Known MCP packages and the hosts they talk to: the egress allow-list proposal. */
const MCP_HOSTS: [RegExp, string[]][] = [
  [/github/i, ['api.github.com', 'github.com']],
  [/atlassian|jira|confluence/i, ['*.atlassian.net', 'api.atlassian.com']],
  [/slack/i, ['slack.com', '*.slack.com']],
  [/bitbucket/i, ['api.bitbucket.org', 'bitbucket.org']],
  [/gitlab/i, ['gitlab.com']],
  [/linear/i, ['api.linear.app']],
  [/sentry/i, ['sentry.io', '*.sentry.io']],
  [/aws/i, ['*.amazonaws.com']],
  [/gcp|google/i, ['*.googleapis.com']],
  [/kubernetes|k8s/i, []],
];
const OAUTH_HOSTS = /(^|\.)(atlassian\.com|slack\.com|linear\.app|notion\.com|sentry\.dev|githubcopilot\.com|figma\.com|asana\.com|stripe\.com|vercel\.com)$/;
/** A JSON path of a value in a file, as the Credential names it. */
type JPath = string[];

function mcpFindings(l: HostLayout, file: string, servers: Record<string, McpEntry>, base: JPath, scope: string, out: Finding[]): void {
  for (const [srv, e] of Object.entries(servers)) {
    if (!e || typeof e !== 'object') continue;
    const type = e.type ?? (e.url ? 'http' : 'stdio');
    const name = slug('mcp', srv);
    const warnings: DiscoverWarning[] = [];
    const drafts: Draft[] = [];
    const facts: string[] = [`scope ${scope}`, `transport ${type}`];
    // secret values in env and headers: by key name or shape; never the value
    const secretEnv = Object.entries(e.env ?? {}).filter(([k, v]) => typeof v === 'string' && v !== '' && (secretKey(k) || secretValue(v)) && !/^\$\{?[A-Za-z_]/.test(v));
    const refEnv = Object.entries(e.env ?? {}).filter(([, v]) => typeof v === 'string' && /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)).map(([k]) => k);
    const plainEnv = Object.keys(e.env ?? {}).filter((k) => !secretEnv.some(([s]) => s === k) && !refEnv.includes(k));
    const secretHdr = Object.entries(e.headers ?? {}).filter(([k, v]) => typeof v === 'string' && (secretKey(k) || /^authorization$/i.test(k) || secretValue(v)) && !/\$\{/.test(v));
    if (plainEnv.length) facts.push(`settings ${plainEnv.join(', ')}`);
    if (refEnv.length) { facts.push(`from your environment: ${refEnv.join(', ')}`); warnings.push({ code: 'env-ref', text: `${refEnv.join(', ')} come from your shell's environment, which dop does not see: add them as a connection in dop.`, action: { label: 'Add a connection', href: '#connect' } }); }
    let credName: string | undefined;
    const values: Record<string, JPath> = {};
    const keyOf = (k: string) => k.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^([0-9])/, '_$1').slice(0, 128);
    if (secretEnv.length || secretHdr.length) {
      for (const [k] of secretEnv) values[keyOf(k)] = [...base, srv, 'env', k];
      for (const k of plainEnv) if (secretEnv.length) values[keyOf(k)] = [...base, srv, 'env', k];
      for (const [k] of secretHdr) values[/^authorization$/i.test(k) ? 'AUTHORIZATION' : keyOf(k)] = [...base, srv, 'headers', k];
      credName = slug('mcp', srv, 'secret');
      const what = [...secretEnv.map(([k]) => k), ...secretHdr.map(([k]) => `header ${k}`)].join(', ');
      warnings.push({ code: 'secret-in-file', text: `${tilde(l, file)} holds a secret for this server in plain text (${what}). Default: dop references this file and key and reads it at use time, never into its state. Or move it into dop's secret store: you paste it, and then remove it from the file.` });
      drafts.push({ kind: 'Credential', name: credName, label: `Credential ${credName}: reference ${tilde(l, file)} → ${what} (read at use time)`, checked: true,
        doc: credential(credName, { tool: 'file', file: tilde(l, file), values }),
        alternative: { label: 'Move it to dop\'s secret store instead (you paste it)', href: '#connect' } });
    }
    const readTools = [{ name: 'get*', tier: 'R' }, { name: 'list*', tier: 'R' }, { name: 'search*', tier: 'R' }, { name: 'read*', tier: 'R' }, { name: 'describe*', tier: 'R' }, { name: '*', tier: 'W1' }];
    if (type === 'http' || type === 'sse' || e.url) {
      let host = '';
      try { host = new URL(e.url ?? '').hostname; } catch { /* no URL */ }
      facts.push(`address ${host || '?'}`);
      if (type === 'sse' || /\/sse\/?$/.test(e.url ?? '')) warnings.push({ code: 'sse', text: 'It uses the old SSE transport, which dop does not speak: the proposal uses its Streamable HTTP address (…/mcp); check it.' });
      if (!secretHdr.length && host && OAUTH_HOSTS.test(host)) warnings.push({ code: 'oauth', text: 'It signs in with OAuth in Claude Code. That sign-in stays there: sign in again in dop.', action: SIGN_IN_IN_DOP(srv) });
      let url = e.url ?? '';
      if (/\/sse\/?$/.test(url)) url = url.replace(/\/sse\/?$/, '/mcp');
      if (/^https?:\/\//.test(url)) {
        drafts.push({ kind: 'ToolServer', name, label: `ToolServer ${name}: ${host}, reads at R, everything else W1`, checked: true,
          doc: { apiVersion: API, kind: 'ToolServer', metadata: { name }, spec: { type: 'mcp-http', url, runsIn: 'core', ...(credName && secretHdr.length ? { credential: credName } : {}), tools: readTools } } });
      }
    } else if (e.command) {
      const cmd = [e.command, ...(Array.isArray(e.args) ? e.args.map(String) : [])];
      const bin = e.command.split('/').pop()!;
      facts.push(`runs ${bin}${e.args?.length ? ` ${pkgOf(e.args)}` : ''}`);
      const hay = `${srv} ${cmd.join(' ')}`;
      const hosts = [...new Set([...MCP_HOSTS.filter(([re]) => re.test(hay)).flatMap(([, h]) => h), ...Object.values(e.env ?? {}).flatMap((v) => { try { return /^https?:\/\//.test(v) ? [new URL(v).hostname] : []; } catch { return []; } })])];
      if (['npx', 'node', 'uvx', 'uv', 'python', 'python3', 'pipx', 'bunx', 'deno'].includes(bin)) warnings.push({ code: 'needs-image', text: `It runs with ${bin}: dop starts it in the sandbox toolbox container of the task, which needs ${bin} there (an image of the toolbox with it). Its traffic may reach only the hosts of the allow-list below.` });
      let image: string | undefined;
      let command = cmd;
      if (bin === 'docker') {
        // docker run … <image> [args]: dop runs the image itself, no Docker inside the sandbox
        const i = cmd.findIndex((x, n) => n > 1 && !x.startsWith('-') && !['-e', '--env', '-v', '--name', '--network'].includes(cmd[n - 1] ?? ''));
        image = i > 0 ? cmd[i] : undefined;
        command = i > 0 && cmd.length > i + 1 ? cmd.slice(i + 1) : ['/entrypoint'];
        warnings.push({ code: 'needs-image', text: `It runs a Docker image${image ? ` (${image})` : ''}: dop runs that image as the server's own container in the sandbox, without Docker inside it. Check its command.` });
      }
      drafts.push({ kind: 'ToolServer', name, label: `ToolServer ${name}: in the sandbox toolbox, egress only to ${hosts.length ? hosts.join(', ') : 'nothing'}`, checked: bin !== 'docker',
        doc: { apiVersion: API, kind: 'ToolServer', metadata: { name }, spec: { type: 'mcp-stdio', command, ...(image ? { image } : {}), runsIn: 'worker', ...(hosts.length ? { egress: hosts } : {}), ...(credName ? { credential: credName } : {}), tools: readTools } } });
      if (hosts.length) facts.push(`egress ${hosts.join(', ')}`);
    }
    out.push(finding({ id: `claude:mcp:${scope}:${srv}`, group: 'claude-mcp', tool: 'claude', title: `MCP server ${srv}`, facts, file: tilde(l, file), warnings, drafts }));
  }
}
/** The package an npx/uvx line starts, never a value. */
const pkgOf = (args: string[]) => args.find((a) => !a.startsWith('-') && !secretValue(a)) ?? '';


function scanClaude(l: HostLayout, out: Finding[], problems: string[], o: ScanOptions = {}): void {
  const file = homePath(l, '.claude.json');
  const t = readText(l, file, 50_000_000);
  /** claude.ai connectors Claude Code has connected once (names only): what is known without `claude mcp list`. */
  let connectors: string[] = [];
  if (t !== undefined) {
    try {
      const j = JSON.parse(t) as { mcpServers?: Record<string, McpEntry>; projects?: Record<string, { mcpServers?: Record<string, McpEntry> }>; claudeAiMcpEverConnected?: unknown };
      if (Array.isArray(j.claudeAiMcpEverConnected)) connectors = j.claudeAiMcpEverConnected.filter((x): x is string => typeof x === 'string' && /^claude\.ai\s+\S/.test(x) && x.length <= 120);
      mcpFindings(l, file, j.mcpServers ?? {}, ['mcpServers'], 'global', out);
      for (const [proj, v] of Object.entries(j.projects ?? {})) if (v?.mcpServers && Object.keys(v.mcpServers).length) mcpFindings(l, file, v.mcpServers, ['projects', proj, 'mcpServers'], `project ${tilde(l, proj)}`, out);
    } catch { problems.push('~/.claude.json: not JSON'); }
  }
  // the folder `dop discover` runs in is a project of Claude Code too, even before Claude Code ran there
  const projects = claudeProjects(l);
  for (const proj of o.cwd && o.cwd.startsWith('/') && !projects.includes(o.cwd) ? [...projects, o.cwd] : projects) {
    const mf = join(proj, '.mcp.json');
    const mt = readText(l, mf);
    if (mt === undefined) continue;
    try { mcpFindings(l, mf, (JSON.parse(mt) as { mcpServers?: Record<string, McpEntry> }).mcpServers ?? {}, ['mcpServers'], `project file ${tilde(l, mf)}`, out); } catch { problems.push(`${tilde(l, mf)}: not JSON`); }
  }
  // permissions: Bash rules become dop permission-rule proposals; the others are listed only
  for (const sf of [homePath(l, '.claude/settings.json'), ...claudeProjects(l).map((p) => join(p, '.claude/settings.json'))]) {
    const st = readText(l, sf);
    if (st === undefined) continue;
    let perms: { allow?: unknown[]; ask?: unknown[]; deny?: unknown[] };
    try { perms = ((JSON.parse(st) as { permissions?: typeof perms }).permissions) ?? {}; } catch { problems.push(`${tilde(l, sf)}: not JSON`); continue; }
    const rules = permissionRules(perms);
    if (!rules.mapped.length && !rules.skipped.length) continue;
    const scope = sf === homePath(l, '.claude/settings.json') ? 'global' : `project ${tilde(l, sf.slice(0, -'/.claude/settings.json'.length))}`;
    out.push(finding({ id: `claude:permissions:${scope}`, group: 'claude-permissions', tool: 'claude', title: `Claude Code permissions (${scope})`,
      facts: [...rules.mapped.map((r) => `${r.effect} ${r.command}`), ...(rules.skipped.length ? [`not mapped (no dop equivalent): ${rules.skipped.slice(0, 8).join(', ')}${rules.skipped.length > 8 ? ' …' : ''}`] : [])],
      file: tilde(l, sf), warnings: [],
      drafts: rules.mapped.length ? [{ kind: 'Policy', name: 'policy', label: `Add ${rules.mapped.length} permission rule${rules.mapped.length === 1 ? '' : 's'} to the profile's Policy (allow asks once per task; nothing runs by itself)`, checked: true, doc: {}, rules: rules.mapped }] : [] }));
  }
  listFindings(l, out, connectors, o.mcpList, problems);
}

// ---------------------------------------------------------------- what `claude mcp list` says

/** What dop offers instead of a claude.ai connector or an OAuth MCP server: its own connection of that system, if any. */
export interface DopCounterpart { title: string; href?: string; what: string }
const COUNTERPARTS: [RegExp, string][] = [
  [/slack/i, 'slack'], [/atlassian|jira|confluence/i, 'jira'], [/linear/i, 'linear'], [/github/i, 'github'], [/gitlab/i, 'gitlab'],
  [/bitbucket/i, 'bitbucket'], [/gitea/i, 'gitea'], [/alertmanager/i, 'alertmanager'], [/prometheus/i, 'prometheus'], [/datadog/i, 'datadog'],
];
export function dopCounterpart(service: string, host = ''): DopCounterpart {
  if (/^dop(\s+operator)?$/i.test(service.trim())) return { title: 'dop', what: 'it is dop itself (its MCP server, reached from claude.ai): nothing to connect' };
  const id = COUNTERPARTS.find(([re]) => re.test(service) || re.test(host))?.[1];
  const sys = id ? SYSTEMS.find((x) => x.id === id) : undefined;
  if (!sys) return { title: service, what: `dop has no ${service} connection yet (not supported yet)` };
  const what = sys.id === 'jira' ? `dop's Jira connection (an Atlassian API token): ${sys.line}` : sys.id === 'datadog' ? `dop's Datadog connection (an API key and an application key with monitors_read): ${sys.line}` : `dop's ${sys.title} connection: ${sys.line}`;
  return { title: sys.title, href: connectHref(sys.provider ?? sys.id), what };
}

function connectorFinding(service: string, host: string | undefined, file: string): Finding {
  const c = dopCounterpart(service, host);
  const text = `${service} is a claude.ai connector: its sign-in is held by claude.ai, not on this machine, so dop cannot reuse it. ${c.href ? `Sign in in dop instead: ${c.what}.` : `${c.what[0]!.toUpperCase()}${c.what.slice(1)}.`}`;
  return finding({
    id: `claude:connector:${service}`, group: 'claude-connectors', tool: 'claude', title: `claude.ai connector ${service}`,
    facts: ['a remote MCP server you connected in claude.ai, synced into Claude Code for your account', ...(host ? [`address ${host}`] : []),
      'the sign-in stays in claude.ai: dop cannot reuse it', `in dop: ${c.what}`],
    file, warnings: [{ code: 'claude-ai', text, ...(c.href ? { action: { label: `Connect ${c.title} in dop`, href: c.href } } : {}) }], drafts: [],
  });
}

/**
 * claude.ai connectors (from the list, else the names ~/.claude.json keeps) and the servers of the list that no known
 * file holds: a plugin's, or one of another scope. Names, transports and hosts only; a stdio server's command is not
 * read (its arguments can hold a value).
 */
function listFindings(l: HostLayout, out: Finding[], known: string[], run: McpListRun | undefined, problems: string[]): void {
  const entries: McpListEntry[] = run?.entries ?? [];
  if (run?.problem && !/not installed/.test(run.problem)) problems.push(run.problem);
  const svc = (name: string) => name.replace(/^claude\.ai\s+/, '').trim();
  const conn = new Map<string, string | undefined>();
  for (const e of entries) if (e.connector) conn.set(svc(e.name), e.host);
  for (const n of known) if (!conn.has(svc(n))) conn.set(svc(n), undefined);
  for (const [s, host] of conn) out.push(connectorFinding(s, host, entries.some((e) => e.connector && svc(e.name) === s) ? 'claude mcp list' : '~/.claude.json'));
  // servers of the list that the files above did not have
  const have = new Set(out.filter((f) => f.group === 'claude-mcp' && f.title.startsWith('MCP server ')).map((f) => f.title.slice('MCP server '.length)));
  for (const e of entries) {
    if (e.connector || e.status === 'not-configured') continue;
    const short = e.plugin ? e.name.split(':').slice(2).join(':') : e.name;
    const srv = e.plugin ? `${short} (plugin ${e.plugin})` : e.name;
    if (have.has(srv)) continue;
    have.add(srv);
    const scope = e.plugin ? `plugin ${e.plugin}` : 'another scope (claude mcp list)';
    if ((e.transport === 'http' || e.transport === 'sse') && e.url) { mcpFindings(l, 'claude mcp list', { [srv]: { type: e.transport, url: e.url } }, [], scope, out); continue; }
    out.push(finding({ id: `claude:mcp:${scope}:${srv}`, group: 'claude-mcp', tool: 'claude', title: `MCP server ${srv}`,
      facts: [`scope ${scope}`, `transport ${e.transport}`, ...(e.host ? [`address ${e.host}`] : []), e.transport === 'stdio' ? 'its command is not read (it can hold values): add it in dop as a tool server if agents need it' : 'no address dop can use as it is: add it in dop as a tool server if agents need it'],
      file: 'claude mcp list', warnings: [], drafts: [] }));
  }
}

/**
 * Claude Code's permission rules as dop permission rules (SPEC §5.10.17): only Bash(...) has an equivalent. An allow
 * becomes allow with run: once (a person still confirms once per task), never auto; ask and deny keep their meaning.
 */
export function permissionRules(p: { allow?: unknown[]; ask?: unknown[]; deny?: unknown[] }): { mapped: Record<string, unknown>[]; skipped: string[] } {
  const mapped: Record<string, unknown>[] = [];
  const skipped: string[] = [];
  const ids = new Set<string>();
  for (const effect of ['deny', 'ask', 'allow'] as const) {
    for (const raw of p[effect] ?? []) {
      if (typeof raw !== 'string') continue;
      const m = /^Bash\((.+)\)$/.exec(raw.trim());
      if (!m) { skipped.push(raw.trim().slice(0, 80)); continue; }
      let cmd = m[1]!.trim();
      // Claude's "kubectl get:*" and "kubectl get *" are both a prefix
      if (/:\*$/.test(cmd)) cmd = `${cmd.slice(0, -2).trim()} *`;
      if (!cmd || cmd === '*' || cmd.length > 300 || /[;&|`$<>]/.test(cmd.replace(/ \*$/, ''))) { skipped.push(raw.trim().slice(0, 80)); continue; }
      if (secretValue(cmd) || secretKinds(cmd).length) { skipped.push('(a rule that holds a secret)'); continue; }
      let id = slug('claude', effect, cmd.replace(/\*/g, 'any'));
      for (let n = 2; ids.has(id); n++) id = slug('claude', effect, cmd.replace(/\*/g, 'any')).slice(0, 58) + `-${n}`;
      ids.add(id);
      mapped.push({ id, effect, command: cmd, ...(effect === 'allow' ? { run: 'once' } : {}), note: 'from Claude Code settings.json (discover)' });
    }
  }
  return { mapped, skipped };
}

export interface ScanOptions {
  /** What `claude mcp list` said, run as the person (discover-claude.ts): connectors and servers no known file holds. */
  mcpList?: McpListRun;
  /** The folder `dop discover` runs in: its .mcp.json is read too. */
  cwd?: string;
}

/** One pass over the known paths of a person's machine: names only, no network (`claude mcp list` is run by the caller). */
export function scanHost(l: HostLayout, now = Date.now(), o: ScanOptions = {}): Discovery {
  const findings: Finding[] = [];
  const problems: string[] = [];
  const steps: [string, () => void][] = [
    ['gh', () => scanGh(l, findings, problems)], ['gcloud', () => scanGcloud(l, findings, problems)], ['aws', () => scanAws(l, findings, problems)],
    ['kube', () => scanKube(l, findings, problems)], ['other', () => scanOther(l, findings, problems)], ['ssh', () => scanSsh(l, findings)],
    ['docker', () => scanDocker(l, findings, problems)], ['git', () => scanGit(l, findings)], ['claude', () => scanClaude(l, findings, problems, o)],
  ];
  for (const [what, f] of steps) { try { f(); } catch (e) { problems.push(`${what}: ${(e as Error).message.slice(0, 200)}`); } }
  const memory = claudeMemoryFiles(l);
  if (memory.length) findings.push(finding({ id: 'claude:memory', group: 'claude-memory', tool: 'claude', title: `${memory.length} instruction and memory file${memory.length === 1 ? '' : 's'}`,
    facts: memory.slice(0, 12).map((m) => tilde(l, m)), file: '~/.claude', warnings: [], drafts: [] }));
  const paths = KNOWN_PATHS.map((k) => ({ id: k.id, path: `~/${k.path}`, found: existsSync(seen(l, homePath(l, k.path))) || (!!k.mac && existsSync(seen(l, homePath(l, k.mac)))) }));
  return { at: now, home: l.home, paths, findings, problems };
}

// ---------------------------------------------------------------- the mounts


// ---------------------------------------------------------------- Claude memory

/** The CLAUDE.md files and memory notes discover reads: ~/.claude/CLAUDE.md, each project's CLAUDE.md, ~/.claude/projects/<p>/memory/*.md. */
export function claudeMemoryFiles(l: HostLayout): string[] {
  const out: string[] = [];
  const g = homePath(l, '.claude/CLAUDE.md');
  if (isFile(l, g)) out.push(g);
  for (const p of claudeProjects(l)) if (isFile(l, join(p, 'CLAUDE.md'))) out.push(join(p, 'CLAUDE.md'));
  for (const d of list(l, homePath(l, '.claude/projects'))) {
    const md = homePath(l, `.claude/projects/${d}/memory`);
    for (const f of list(l, md)) if (f.endsWith('.md') && f !== 'MEMORY.md' && isFile(l, join(md, f))) out.push(join(md, f));
  }
  return out;
}

export type MemoryType = 'project' | 'reference' | 'feedback' | 'user' | 'instructions';
/** One piece of a memory file that could become knowledge; text already free of anything that looks secret. */
export interface MemoryCandidate {
  /** sha256 of the piece's text: the same piece is the same candidate on the next import, from any file. */
  hash: string;
  file: string;
  title: string;
  type: MemoryType;
  /** fact: a workspace fact; doc: a link to a document (a fact that names it); preference: the person's own, not the workspace's. */
  as: 'fact' | 'doc' | 'preference';
  text: string;
}
export interface MemorySkip { file: string; title: string; why: string }

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
/** Why a text must not be imported, if it must not: a secret shape, a password line, a private e-mail. Never the value. */
export function memorySecretWhy(text: string): string | undefined {
  const kinds = secretKinds(text);
  if (kinds.length) return `looks like a secret (${kinds.join(', ')})`;
  if (/\b(password|passwd|пароль|2fa|totp|otp|recovery code|seed phrase)\b\s*[:=]/i.test(text)) return 'looks like a secret (a password or second factor)';
  if (text.split(/\s+/).some((w) => secretValue(w.replace(/^[`'"(]+|[`'",.;:)]+$/g, '')))) return 'looks like a secret (a token-like string)';
  const m = EMAIL.exec(text);
  if (m && !/noreply|no-reply|example\.(com|org)/i.test(m[0])) return 'looks like a secret (a private e-mail address)';
  return undefined;
}

function frontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) { const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line); if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, '').trim(); }
  return { meta, body: text.slice(m[0].length) };
}

/** Split a Markdown text into its sections (## headings); a text without them is one section. */
function sections(body: string, title: string): { title: string; text: string }[] {
  const parts = body.split(/^##+\s+/m);
  const out: { title: string; text: string }[] = [];
  const head = parts[0]!.replace(/^#\s+.*$/m, '').trim();
  if (head) out.push({ title, text: head });
  for (const p of parts.slice(1)) {
    const nl = p.indexOf('\n');
    const t = (nl < 0 ? p : p.slice(0, nl)).trim();
    const x = (nl < 0 ? '' : p.slice(nl + 1)).trim();
    if (x) out.push({ title: `${title}: ${t}`, text: x });
  }
  return out;
}

/** The person's memory files as candidates; each piece that looks secret is dropped and listed (its file and why only). */
export function claudeMemory(l: HostLayout): { candidates: MemoryCandidate[]; skipped: MemorySkip[] } {
  const candidates: MemoryCandidate[] = [];
  const skipped: MemorySkip[] = [];
  for (const abs of claudeMemoryFiles(l)) {
    const text = readText(l, abs, 200_000);
    if (text === undefined) { skipped.push({ file: tilde(l, abs), title: abs.split('/').pop()!, why: 'unreadable or too large' }); continue; }
    const { meta, body } = frontmatter(text);
    const isMd = abs.endsWith('/CLAUDE.md');
    const t = (meta.type ?? '').toLowerCase();
    const type: MemoryType = isMd ? 'instructions' : t === 'project' || t === 'reference' || t === 'feedback' || t === 'user' ? t : 'project';
    const as: MemoryCandidate['as'] = type === 'feedback' || type === 'user' ? 'preference' : type === 'reference' ? 'doc' : 'fact';
    const name = meta.name || meta.description || abs.split('/').pop()!.replace(/\.md$/, '');
    const pieces = isMd ? sections(body, `CLAUDE.md (${tilde(l, abs.slice(0, -'/CLAUDE.md'.length))})`) : [{ title: name, text: `${meta.description && meta.description !== name ? `${meta.description}\n` : ''}${body.trim()}` }];
    for (const p of pieces) {
      const piece = p.text.trim();
      if (!piece) continue;
      const why = memorySecretWhy(piece) ?? memorySecretWhy(p.title);
      if (why) { skipped.push({ file: tilde(l, abs), title: p.title.slice(0, 120), why }); continue; }
      const cut = piece.length > 1800 ? `${piece.slice(0, 1800).replace(/\s+\S*$/, '')} …` : piece;
      const full = `${p.title}: ${cut}`.slice(0, 2000);
      candidates.push({ hash: sha(piece), file: tilde(l, abs), title: p.title.slice(0, 200), type, as, text: full });
    }
  }
  return { candidates, skipped };
}
