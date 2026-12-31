/**
 * `dop link`'s scan (docs/link.md): what this laptop is signed in to, by NAME. Kube contexts, AWS profiles, gcloud
 * configurations, gh and glab hosts, the Hosts of ~/.ssh/config, and (listed, not offered in this version) the keys
 * in ~/.ssh and the registries Docker is signed in to.
 *
 * It reads the config files only, never runs a CLI and never keeps a value: a token, a key, a password or a
 * certificate in those files is not read into the result. Only the names below and short non-secret details (the
 * cluster and user names of a context, a region, an account) come out.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { linkId, type LinkCredential, type LinkTool } from '@devops-operator/core/link-kit';

export interface ScanItem extends LinkCredential {
  /** Where it was found, as ~/… (for the person; never sent). */
  from: string;
}
export interface LinkScan {
  items: ScanItem[];
  /** Found, but not offered through a link in this version (ssh keys, Docker registries): names only. */
  listed: { kind: string; name: string; from: string; why: string }[];
  /** Files that could not be read (permissions, a broken file): which, and why. */
  problems: string[];
}

export interface ScanEnv { home: string; env?: NodeJS.ProcessEnv }

const MAX = 2_000_000;
function read(p: string): string | undefined {
  try { const st = statSync(p); if (!st.isFile() || st.size > MAX) return undefined; return readFileSync(p, 'utf8'); } catch { return undefined; }
}
const tilde = (home: string, p: string) => (p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
const NAME = /^[A-Za-z0-9@][A-Za-z0-9_.@:/+=,-]{0,252}$/;

// ---------------------------------------------------------------- a very small YAML reader for the files below

interface Line { indent: number; text: string }
function lines(text: string): Line[] {
  const out: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    out.push({ indent: raw.length - raw.trimStart().length, text: raw.trim() });
  }
  return out;
}
/** The lines of a top-level key's block (`contexts:`), or none. */
function block(ls: Line[], key: string, indent = 0): Line[] {
  const i = ls.findIndex((l) => l.indent === indent && (l.text === `${key}:` || l.text.startsWith(`${key}: `)));
  if (i < 0) return [];
  const out: Line[] = [];
  for (const l of ls.slice(i + 1)) { if (l.indent <= indent && !l.text.startsWith('- ')) break; if (l.indent < indent) break; out.push(l); }
  return out;
}
const kv = (t: string): [string, string] | undefined => { const m = /^(?:-\s+)?([A-Za-z0-9_.@:/-]+|"[^"]+"|'[^']+'):\s*(.*)$/.exec(t); return m ? [unquote(m[1]!), unquote(m[2]!)] : undefined; };

/** kubeconfig: each context with its cluster and user (names only), and the current one. */
export function parseKubeconfig(text: string): { contexts: { name: string; cluster?: string; user?: string; namespace?: string }[]; current?: string } {
  // a kubeconfig in JSON (kubectl reads both)
  if (text.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(text) as { contexts?: { name?: unknown; context?: { cluster?: unknown; user?: unknown; namespace?: unknown } }[]; 'current-context'?: unknown };
      const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
      return { contexts: (j.contexts ?? []).flatMap((c) => (s(c?.name) ? [{ name: s(c.name)!, ...(s(c.context?.cluster) ? { cluster: s(c.context?.cluster)! } : {}), ...(s(c.context?.user) ? { user: s(c.context?.user)! } : {}), ...(s(c.context?.namespace) ? { namespace: s(c.context?.namespace)! } : {}) }] : [])), ...(s(j['current-context']) ? { current: s(j['current-context'])! } : {}) };
    } catch { return { contexts: [] }; }
  }
  const ls = lines(text);
  const cur = ls.find((l) => l.indent === 0 && l.text.startsWith('current-context:'));
  const out: { name: string; cluster?: string; user?: string; namespace?: string }[] = [];
  let item: Record<string, string> | undefined;
  let itemIndent = -1;
  const flush = () => { if (item?.name) out.push({ name: item.name, ...(item.cluster ? { cluster: item.cluster } : {}), ...(item.user ? { user: item.user } : {}), ...(item.namespace ? { namespace: item.namespace } : {}) }); item = undefined; };
  for (const l of block(ls, 'contexts')) {
    if (l.text.startsWith('- ')) { flush(); item = {}; itemIndent = l.indent + 2; const p = kv(l.text); if (p && p[1]) item[p[0]] = p[1]; continue; }
    if (!item) continue;
    const p = kv(l.text);
    if (!p) continue;
    if (l.indent === itemIndent && p[0] === 'name') item.name = p[1];
    // context: { cluster: a, user: b, namespace: c } (a flow mapping)
    else if (l.indent === itemIndent && p[0] === 'context' && p[1].startsWith('{')) {
      for (const part of p[1].replace(/^\{|\}$/g, '').split(',')) { const q = kv(part.trim()); if (q && ['cluster', 'user', 'namespace'].includes(q[0])) item[q[0]] = q[1]; }
    }
    else if (l.indent > itemIndent && ['cluster', 'user', 'namespace'].includes(p[0])) item[p[0]] = p[1];
  }
  flush();
  const current = cur ? unquote(cur.text.slice('current-context:'.length)) : '';
  return { contexts: out, ...(current ? { current } : {}) };
}

/** An INI file (~/.aws/config, gcloud's configurations): section → keys. Values of secret keys are never kept. */
export function parseIniNames(text: string, keep: string[]): { section: string; values: Record<string, string> }[] {
  const out: { section: string; values: Record<string, string> }[] = [];
  let cur: { section: string; values: Record<string, string> } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const s = /^\[([^\]]+)\]$/.exec(t);
    if (s) { cur = { section: s[1]!.trim(), values: {} }; out.push(cur); continue; }
    const m = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(t);
    if (cur && m && keep.includes(m[1]!.toLowerCase())) cur.values[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  return out;
}

/** ~/.ssh/config: the Host aliases without patterns, with their HostName, User and the key file's base name. */
export function parseSshConfig(text: string): { host: string; hostName?: string; user?: string; key?: string }[] {
  const out: { host: string; hostName?: string; user?: string; key?: string }[] = [];
  let cur: { host: string; hostName?: string; user?: string; key?: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const m = /^(\S+)\s*(?:=\s*|\s+)(.*)$/.exec(t);
    if (!m) continue;
    const k = m[1]!.toLowerCase(), v = unquote(m[2]!);
    if (k === 'host') { cur = v.split(/\s+/).filter((h) => !/[*?!]/.test(h) && NAME.test(h)).map((host) => ({ host })); out.push(...cur); }
    else if (k === 'match') cur = [];
    else for (const h of cur) {
      if (k === 'hostname' && !h.hostName) h.hostName = v;
      else if (k === 'user' && !h.user) h.user = v;
      else if (k === 'identityfile' && !h.key) h.key = v.split('/').pop()!;
    }
  }
  return out;
}

/** gh's hosts.yml: each host with its user (never oauth_token). */
export function parseGhHosts(text: string): { host: string; user?: string }[] {
  const ls = lines(text);
  return ls.filter((l) => l.indent === 0 && /:\s*$/.test(l.text)).map((l) => {
    const host = unquote(l.text.slice(0, -1));
    const user = block(ls, host).map((x) => kv(x.text)).find((p) => p && p[0] === 'user')?.[1];
    return { host, ...(user ? { user } : {}) };
  }).filter((h) => NAME.test(h.host));
}

/** glab's config.yml: the hosts under `hosts:` with their user (never token). */
export function parseGlabHosts(text: string): { host: string; user?: string }[] {
  const ls = lines(text);
  const hs = block(ls, 'hosts');
  if (!hs.length) return [];
  const ind = hs[0]!.indent;
  return hs.filter((l) => l.indent === ind && /:\s*$/.test(l.text)).map((l) => {
    const host = unquote(l.text.slice(0, -1));
    const user = block(hs, host, ind).map((x) => kv(x.text)).find((p) => p && p[0] === 'user')?.[1];
    return { host, ...(user ? { user } : {}) };
  }).filter((h) => NAME.test(h.host));
}

// ---------------------------------------------------------------- the scan

export function scanLaptop(o: ScanEnv): LinkScan {
  const env = o.env ?? {};
  const home = o.home;
  const items: ScanItem[] = [];
  const listed: LinkScan['listed'] = [];
  const problems: string[] = [];
  const add = (tool: LinkTool, name: string, from: string, detail?: string) => {
    if (!NAME.test(name)) { problems.push(`${tilde(home, from)}: ${tool} ${JSON.stringify(name.slice(0, 40))} has characters dop link does not pass on`); return; }
    if (items.some((x) => x.id === linkId(tool, name))) return;
    items.push({ id: linkId(tool, name), tool, name, from: tilde(home, from), ...(detail ? { detail } : {}) });
  };
  const exists = (p: string) => { try { return existsSync(p); } catch { return false; } };
  const readOr = (p: string) => { const t = read(p); if (t === undefined && exists(p)) problems.push(`${tilde(home, p)}: cannot be read`); return t; };

  // kubectl: $KUBECONFIG (its files, in order) or ~/.kube/config
  const kubeFiles = env.KUBECONFIG ? env.KUBECONFIG.split(delimiter).filter(Boolean) : [join(home, '.kube', 'config')];
  for (const f of kubeFiles) {
    const t = readOr(f);
    if (!t) continue;
    const k = parseKubeconfig(t);
    for (const c of k.contexts) add('kubectl', c.name, f, [c.cluster ? `cluster ${c.cluster}` : '', c.user ? `user ${c.user}` : '', c.namespace ? `namespace ${c.namespace}` : '', c.name === k.current ? 'current' : ''].filter(Boolean).join(', '));
  }

  // aws: the profiles of the config and the credentials file (names; region and whether it is SSO)
  const awsConfig = env.AWS_CONFIG_FILE || join(home, '.aws', 'config');
  const awsCreds = env.AWS_SHARED_CREDENTIALS_FILE || join(home, '.aws', 'credentials');
  const cfg = readOr(awsConfig);
  for (const s of cfg ? parseIniNames(cfg, ['region', 'sso_start_url', 'sso_session', 'role_arn', 'source_profile', 'credential_process']) : []) {
    const name = s.section === 'default' ? 'default' : s.section.startsWith('profile ') ? s.section.slice(8).trim() : undefined;
    if (!name) continue;
    const v = s.values;
    add('aws', name, awsConfig, [v.region ? v.region : '', v.sso_start_url || v.sso_session ? 'SSO' : '', v.role_arn ? 'assumes a role' : '', v.credential_process ? 'credential process' : ''].filter(Boolean).join(', '));
  }
  const cr = readOr(awsCreds);
  for (const s of cr ? parseIniNames(cr, ['region']) : []) add('aws', s.section, awsCreds, 'access key in the credentials file');

  // gcloud: the named configurations
  const gdir = env.CLOUDSDK_CONFIG || join(home, '.config', 'gcloud');
  const cdir = join(gdir, 'configurations');
  let gfiles: string[] = [];
  try { gfiles = readdirSync(cdir).filter((f) => f.startsWith('config_')).sort(); } catch { /* no gcloud */ }
  for (const f of gfiles) {
    const t = readOr(join(cdir, f));
    const core = t ? parseIniNames(t, ['account', 'project']).find((s) => s.section === 'core') : undefined;
    add('gcloud', f.slice('config_'.length), join(cdir, f), [core?.values.account ?? '', core?.values.project ? `project ${core.values.project}` : ''].filter(Boolean).join(', '));
  }

  // gh and glab: the hosts they are signed in to
  const ghFile = join(env.GH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'gh'), 'hosts.yml');
  const gh = readOr(ghFile);
  for (const h of gh ? parseGhHosts(gh) : []) add('gh', h.host, ghFile, h.user ? `as ${h.user}` : '');
  const glabDir = env.GLAB_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'glab-cli');
  const glabFile = join(glabDir, 'config.yml');
  const glab = readOr(glabFile);
  for (const h of glab ? parseGlabHosts(glab) : []) add('glab', h.host, glabFile, h.user ? `as ${h.user}` : '');

  // ssh: the Hosts of ~/.ssh/config (and the key files, listed only)
  const sshDir = join(home, '.ssh');
  const sshCfg = readOr(join(sshDir, 'config'));
  for (const h of sshCfg ? parseSshConfig(sshCfg) : []) add('ssh', h.host, join(sshDir, 'config'), [h.user || h.hostName ? `${h.user ? `${h.user}@` : ''}${h.hostName ?? h.host}` : '', h.key ? `key ${h.key}` : ''].filter(Boolean).join(', '));
  let keys: string[] = [];
  try { keys = readdirSync(sshDir).filter((f) => f.endsWith('.pub')).map((f) => f.slice(0, -4)).filter((f) => exists(join(sshDir, f))).sort(); } catch { /* no ~/.ssh */ }
  for (const k of keys) listed.push({ kind: 'ssh key', name: k, from: `~/.ssh/${k}`, why: 'a key is used by the Host that names it in ~/.ssh/config; dop never gets the key' });

  // docker: the registries it is signed in to (names only; not offered in this version)
  const dockerFile = join(env.DOCKER_CONFIG || join(home, '.docker'), 'config.json');
  const dk = read(dockerFile);
  if (dk) {
    try {
      const j = JSON.parse(dk) as { auths?: Record<string, unknown>; credHelpers?: Record<string, unknown> };
      for (const r of [...Object.keys(j.auths ?? {}), ...Object.keys(j.credHelpers ?? {})].filter((x, i, a) => a.indexOf(x) === i).sort()) listed.push({ kind: 'docker registry', name: r, from: tilde(home, dockerFile), why: 'not offered through a link in this version' });
    } catch { problems.push(`${tilde(home, dockerFile)}: not JSON`); }
  }
  return { items, listed, problems };
}
