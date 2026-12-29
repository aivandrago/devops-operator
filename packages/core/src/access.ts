/**
 * Access from a chat (owner 2026-12-22): a person asks for access in words or with `/access` ("give dop read access to
 * github.com/acme/api"), and dop answers with an access card: what, at which level, how it connects, whether that
 * connection is there and works, and the Credential change that would grant it. Words never grant anything: the card's
 * Propose makes a proposal, and only Approve on that proposal puts it in force.
 *
 * A secret is never taken from a chat: the secret form (Connections → All sign-ins) stores it encrypted. A Credential whose
 * connection is not stored cannot work (it fails every probe with "no connection"), so a card proposes one only once
 * its connection is there.
 */
import type { Credential } from '@devops-operator/resources';
import { connectHref } from './connect-system.js';

export type AccessKind = 'repo' | 'org' | 'cloud' | 'cluster' | 'server' | 'mcp';
export type AccessProvider = 'github' | 'gitea' | 'gitlab' | 'bitbucket' | 'git' | 'aws' | 'gcloud' | 'azure' | 'kubernetes' | 'ssh' | 'mcp';
export type AccessLevel = 'read' | 'pr' | 'write';
export const ACCESS_LEVELS: AccessLevel[] = ['read', 'pr', 'write'];

/** What a person asked for, parsed from their words (or sent back by the card with a changed level). */
export interface AccessRequest {
  kind: AccessKind;
  provider: AccessProvider;
  /** The host of a repository or a server. */
  host?: string;
  /** owner/repo, an org, an account id, a cluster, a server, a tool server. */
  target: string;
  level: AccessLevel;
  /** The user on a server. */
  user?: string;
}

/** One way it connects; `href` opens the place to do it (the secret form, the App install page). */
export interface AccessOption {
  how: 'credential' | 'app' | 'token' | 'deploy-key' | 'role' | 'agent' | 'ssh' | 'toolserver';
  text: string;
  href?: string;
  external?: boolean;
  recommended?: boolean;
}

export interface AccessStatus {
  /** ok: stored and the last test passed · failing: the last test failed · untested: stored, never tested · none: not stored */
  state: 'ok' | 'failing' | 'untested' | 'none';
  connection?: string;
  credential?: string;
  note: string;
  /** The connection can be tested from the card (read-only). */
  testable: boolean;
}

export interface AccessProposal {
  kind: 'Credential';
  name: string;
  isNew: boolean;
  doc: Record<string, unknown>;
  why: string;
  changes: string[];
}

export interface AccessCard {
  request: AccessRequest;
  label: string;
  scope: string;
  level: { value: AccessLevel; text: string };
  options: AccessOption[];
  status: AccessStatus;
  /** The Credential change Propose makes; null when nothing is to change (it is granted already) or it cannot be made yet. */
  proposal: AccessProposal | null;
  /** Why Propose is off (no connection yet, nothing to change, this kind is set up on its own page). */
  blocked?: string;
  /** The access is in force already. */
  granted?: boolean;
}

export interface AccessConnection { name: string; provider: string; public: Record<string, string>; secretFields?: string[]; test?: { ok: boolean; at: number; note: string } }
export interface AccessCredential { name: string; workspace: string | null; spec: Credential['spec'] }

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SEG = /^[A-Za-z0-9_.-]{1,100}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export class AccessError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** "access" asked for in words: /access, or give / grant / add / need … access, or the Russian "доступ". */
export function isAccessAsk(text: string): boolean {
  const t = text.trim();
  // only words that ask for dop's own access: "why can the pod not access S3?" stays a question for the agent
  return /^\/access\b/i.test(t)
    || /\b(give|grant|add|allow|open)\s+(dop|you|the agent|agents?|it)\b[\s\S]{0,40}\baccess\b/i.test(t)
    || /\b(give|grant|add|allow|open)\s+(read|write|pr|pr-only|push)?\s*access\b[\s\S]{0,20}\b(for|to)\s+(dop|you|the agent)\b/i.test(t)
    || /\b(dop|you)\s+(need|needs|should get|gets?|may get)\b[\s\S]{0,30}\baccess\b/i.test(t)
    || /(^|[^\p{L}])(дай|дайте|выдай|выдайте|открой|откройте)(?![\p{L}])[\s\S]{0,30}доступ/iu.test(t);
}

const levelOf = (t: string): AccessLevel => (/\b(write|push|admin|merge|maintain)\b|запис/i.test(t) ? 'write' : /\b(prs?|pull[ -]?requests?|pr-only|pr only)\b|пулл?[ -]?реквест/i.test(t) ? 'pr' : 'read');

/** Words to a request; `missing` says what to name when the words do not say what. */
export function parseAccess(text: string, gitea: string[] = []): { request?: AccessRequest; missing?: string } {
  const t = text.trim().replace(/^\/access\b/i, ' ');
  const level = levelOf(t);
  const url = /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?/i.exec(t);
  if (url) {
    const host = url[1]!.toLowerCase();
    const owner = url[2]!;
    const repo = url[3]?.replace(/\.git$/i, '');
    const provider: AccessProvider = host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : host === 'bitbucket.org' ? 'bitbucket' : gitea.includes(host) ? 'gitea' : 'git';
    return { request: { kind: repo ? 'repo' : 'org', provider, host, target: repo ? `${owner}/${repo}` : owner, level } };
  }
  const aws = /\b(aws|amazon)\b/i.test(t);
  if (aws) {
    const id = /\b(\d{12})\b/.exec(t);
    return id ? { request: { kind: 'cloud', provider: 'aws', target: id[1]!, level } } : { missing: 'the AWS account id (12 digits)' };
  }
  const gcp = /\b(gcp|google cloud|gcloud)\b/i.exec(t);
  if (gcp) {
    const pr = /\bproject\s+([a-z][a-z0-9-]{4,29})\b/i.exec(t);
    return pr ? { request: { kind: 'cloud', provider: 'gcloud', target: pr[1]!, level } } : { missing: 'the Google Cloud project (project <id>)' };
  }
  const cl = /\bcluster\s+([A-Za-z0-9][\w.:/-]{0,99})/i.exec(t);
  if (cl) return { request: { kind: 'cluster', provider: 'kubernetes', target: cl[1]!, level } };
  const sv = /\b(?:server|host|machine|vm)\s+([a-z0-9][a-z0-9.-]{0,252})/i.exec(t);
  if (sv) {
    const user = /\bas\s+([a-z_][a-z0-9_-]{0,31})\b/i.exec(t);
    return { request: { kind: 'server', provider: 'ssh', host: sv[1]!.toLowerCase(), target: sv[1]!.toLowerCase(), level, ...(user ? { user: user[1]! } : {}) } };
  }
  const mcp = /\bmcp\b(?:\s+(?:tool|server|tools))?\s+([a-z0-9][a-z0-9_-]{0,62})/i.exec(t);
  if (mcp) return { request: { kind: 'mcp', provider: 'mcp', target: mcp[1]!.toLowerCase(), level } };
  return { missing: 'what: a repository (github.com/org/repo), an org, a cloud account (aws 123456789012), a cluster (cluster <name>), a server (server <host>) or an MCP tool (mcp <name>)' };
}

/** A request from outside (the card's Propose, a level changed on it): every field checked, nothing else kept. */
export function checkRequest(x: unknown): AccessRequest {
  if (!x || typeof x !== 'object') throw new AccessError(400, 'request: an object');
  const r = x as Record<string, unknown>;
  const kinds: AccessKind[] = ['repo', 'org', 'cloud', 'cluster', 'server', 'mcp'];
  const provs: AccessProvider[] = ['github', 'gitea', 'gitlab', 'bitbucket', 'git', 'aws', 'gcloud', 'azure', 'kubernetes', 'ssh', 'mcp'];
  if (!kinds.includes(r.kind as AccessKind)) throw new AccessError(400, `kind is one of ${kinds.join(', ')}`);
  if (!provs.includes(r.provider as AccessProvider)) throw new AccessError(400, `provider is one of ${provs.join(', ')}`);
  if (!ACCESS_LEVELS.includes(r.level as AccessLevel)) throw new AccessError(400, 'level is read, pr or write');
  const target = typeof r.target === 'string' ? r.target.trim() : '';
  const okTarget = r.kind === 'repo' ? /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(target) : r.kind === 'org' ? SEG.test(target) : r.kind === 'cloud' ? /^[a-z0-9][a-z0-9-]{0,62}$/.test(target) : /^[A-Za-z0-9][\w.:/-]{0,252}$/.test(target);
  if (!okTarget || target.split('/').some((x) => /^\.+$/.test(x))) throw new AccessError(400, 'target: owner/repo, an org, an account, a cluster, a server or a tool server');
  const host = typeof r.host === 'string' && r.host ? r.host.toLowerCase() : undefined;
  if (host !== undefined && !HOST.test(host)) throw new AccessError(400, 'host: a name such as git.example.com');
  const user = typeof r.user === 'string' && r.user ? r.user : undefined;
  if (user !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/i.test(user)) throw new AccessError(400, 'user: a login name');
  return { kind: r.kind as AccessKind, provider: r.provider as AccessProvider, ...(host ? { host } : {}), target, level: r.level as AccessLevel, ...(user ? { user } : {}) };
}

const LEVEL_TEXT: Record<AccessLevel, string> = {
  read: 'read: look only, nothing is changed',
  pr: 'PR only: pushes to its own branches and opens pull requests; a person merges',
  write: 'write: may change it; every use of the credential waits for an approval (mintTier W1)',
};
const PROVIDER_TYPES: Partial<Record<AccessProvider, Credential['spec']['type'][]>> = {
  github: ['github-app', 'github-token'], gitea: ['gitea-token'], gitlab: ['git-https'], git: ['git-https'], bitbucket: ['bitbucket-token'], ssh: ['ssh-key', 'ssh-ca'],
};
const CONN_PROVIDER: Record<string, string> = { 'github-app': 'github-app', 'github-token': 'github', 'gitea-token': 'gitea', 'git-https': 'git', 'bitbucket-token': 'bitbucket', 'ssh-key': 'ssh', 'ssh-ca': 'ssh' };
const hostOfUrl = (u: string | undefined) => { try { return u ? new URL(u).hostname.toLowerCase() : ''; } catch { return ''; } };
/** Does a connection belong to this host (a Gitea address, a Git host)? GitHub and Bitbucket are one host each. */
const connFits = (c: AccessConnection, r: AccessRequest) => (c.provider === 'gitea' ? hostOfUrl(c.public.url) === r.host : c.provider === 'git' ? (c.public.host ?? '').toLowerCase() === r.host : true);
const statusOf = (c: AccessConnection | undefined, credential?: string): AccessStatus => {
  if (!c) return { state: 'none', ...(credential ? { credential } : {}), note: 'not connected: no secret is stored for it yet', testable: false };
  const base = { connection: c.name, ...(credential ? { credential } : {}), testable: true };
  if (!c.test) return { ...base, state: 'untested', note: `connection ${c.name} is stored, never tested` };
  return c.test.ok ? { ...base, state: 'ok', note: `connection ${c.name} works: ${c.test.note}` } : { ...base, state: 'failing', note: `connection ${c.name} fails: ${c.test.note}` };
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'access';
const doc = (name: string, workspace: string, spec: Record<string, unknown>, level: AccessLevel, annotations: Record<string, string> = {}) => ({
  apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential',
  metadata: { name, workspace, annotations: { ...annotations, 'dop/access-level': level } }, spec,
});
const free = (base: string, taken: Set<string>) => { let n = slug(base); for (let i = 2; taken.has(n) || !NAME.test(n); i++) n = `${slug(base)}-${i}`; return n; };

function tokenHelp(r: AccessRequest): string {
  if (r.provider === 'github') {
    const perms = r.level === 'read' ? 'Contents: read, Metadata: read' : r.level === 'pr' ? 'Contents: read and write, Pull requests: read and write (protect the default branch)' : 'Contents: read and write, Pull requests: read and write';
    return `a fine-grained token for ${r.kind === 'repo' ? `only ${r.target}` : `the repositories of ${r.target} it needs`}, ${perms}, with an expiry`;
  }
  if (r.provider === 'gitea') return `an access token of a user that ${r.level === 'read' ? 'can only read' : 'may push branches'} ${r.target}; scopes ${r.level === 'read' ? 'read:repository, read:issue, read:user' : 'write:repository, read:issue, read:user'}`;
  return `a token or password that ${r.level === 'read' ? 'can only read' : 'may push to'} ${r.target}`;
}

/**
 * The card for a request in this workspace: the connection it would use and its state, the ways to connect, and the
 * Credential change Propose makes (an existing Credential of this workspace gains the repository, host or org;
 * otherwise a new one on the stored connection). Shared Credentials are only read.
 */
export function accessCard(r: AccessRequest, o: { workspace: string; credentials: AccessCredential[]; connections: AccessConnection[] }): AccessCard {
  const label = r.kind === 'repo' || r.kind === 'org' ? `${r.host ?? r.provider}/${r.target}` : r.kind === 'cloud' ? `${r.provider === 'aws' ? 'AWS account' : 'Google Cloud project'} ${r.target}` : r.kind === 'cluster' ? `cluster ${r.target}` : r.kind === 'server' ? `server ${r.target}${r.user ? ` as ${r.user}` : ''}` : `MCP tool server ${r.target}`;
  const level = { value: r.level, text: LEVEL_TEXT[r.level] };
  const scope = r.kind === 'repo' ? `only ${r.target}, nothing else of ${r.target.split('/')[0]}` : r.kind === 'org' ? `the repositories of ${r.target} the credential lists` : r.kind === 'server' ? `only ${r.target}${r.user ? ` as ${r.user}` : ''}` : `only ${r.target}`;
  const base = { request: r, label, scope, level };
  // set up on pages of their own: the card says where and makes no Credential
  if (r.kind === 'cloud') return { ...base, options: [{ how: 'role', recommended: true, text: r.provider === 'aws' ? `A role in account ${r.target} that dop assumes for each step (STS, minutes, revoked after): Connections → All sign-ins → Cloud accounts` : `A service account of ${r.target} that dop impersonates for each step: Connections → All sign-ins → Cloud accounts`, href: '#settings/cloud' }],
    status: { state: 'none', note: 'cloud accounts are connected on Connections → All sign-ins → Cloud accounts', testable: false }, proposal: null, blocked: 'a cloud account is added on Connections → All sign-ins → Cloud accounts (a role, never a key in the chat)' };
  if (r.kind === 'cluster') return { ...base, options: [{ how: 'agent', recommended: true, text: `The DOP Cluster Agent in ${r.target}: read-only (inventory, events, logs), it dials out, no kubeconfig is handed over`, href: '#settings/infrastructure/servers' }],
    status: { state: 'none', note: 'clusters join through the DOP Cluster Agent (Settings → Infrastructure → Servers & clusters → + Add cluster)', testable: false }, proposal: null, blocked: 'a cluster is added in Settings → Infrastructure → Servers & clusters (the DOP Cluster Agent)' };
  if (r.kind === 'mcp') return { ...base, options: [{ how: 'toolserver', recommended: true, text: `A ToolServer ${r.target}: each tool with its tier; an agent gets only the tools its Agent lists`, href: '#config/new/ToolServer' }],
    status: { state: 'none', note: 'an MCP tool server is a ToolServer resource', testable: false }, proposal: null, blocked: 'a tool server is added as a ToolServer (Settings → Add)' };

  const types = PROVIDER_TYPES[r.provider] ?? [];
  const mine = o.credentials.filter((c) => types.includes(c.spec.type));
  const conns = o.connections.filter((c) => types.some((t) => CONN_PROVIDER[t] === c.provider) && connFits(c, r));
  const connOf = (c: AccessCredential) => conns.find((x) => x.name === c.spec.source?.store);
  const covers = (c: AccessCredential) => (r.kind === 'server' ? (c.spec.hosts ?? []).some((x) => x.host === r.host && (!r.user || x.user === r.user))
    : r.kind === 'repo' ? (c.spec.repositories ?? []).some((x) => x === r.target || x === `${r.target.split('/')[0]}/*`) : (c.spec.repositories ?? []).some((x) => x === `${r.target}/*`));
  const fits = mine.filter((c) => !!connOf(c) && (r.provider !== 'gitea' && r.provider !== 'git' || connFits(connOf(c)!, r)));
  // prefer a GitHub App (short tokens, only the listed repositories) over a token; then the one that works
  const rank = (c: AccessCredential) => (c.spec.type === 'github-app' ? 0 : 1) * 10 + (connOf(c)?.test?.ok ? 0 : 1);
  const best = fits.sort((a, b) => rank(a) - rank(b))[0];
  const taken = new Set(o.credentials.map((c) => c.name));
  const options: AccessOption[] = [];
  if (best) options.push({ how: 'credential', recommended: true, text: `Use the Credential ${best.name} (${best.spec.type}) on connection ${best.spec.source?.store}`, href: `#config/Credential/${encodeURIComponent(best.name)}${best.workspace ? '' : '/shared'}` });
  const connName = conns[0]?.name ?? (r.provider === 'github' ? 'github' : r.provider === 'gitea' ? `gitea-${slug(r.host ?? 'gitea').split('-')[0]}` : r.provider === 'ssh' ? 'ssh' : `git-${slug(r.host ?? 'git').split('-')[0]}`);
  if (r.provider === 'github') {
    options.push({ how: 'app', recommended: !best, text: `A GitHub App installed on ${r.kind === 'repo' ? `only ${r.target}` : r.target}: agents get one-hour tokens, never the key`, href: 'https://github.com/settings/installations', external: true });
    options.push({ how: 'app', text: 'Store the App (App ID and private key) in the secret form', href: connectHref('github-app') });
  }
  if (r.kind === 'repo' && r.provider !== 'ssh') {
    const keys = r.provider === 'github' ? `https://github.com/${r.target}/settings/keys` : r.provider === 'gitlab' ? `https://gitlab.com/${r.target}/-/settings/repository` : r.provider === 'gitea' || r.provider === 'git' ? `https://${r.host}/${r.target}/settings/keys` : undefined;
    options.push({ how: 'deploy-key', text: `A deploy key on ${r.target} (${r.level === 'read' ? 'read-only' : 'with write access'}): the public half goes to the repository, the private half into the secret form (SSH key)`, ...(keys ? { href: keys, external: true } : {}) });
  }
  const provider = r.provider === 'gitea' ? 'gitea' : r.provider === 'github' ? 'github' : r.provider === 'bitbucket' ? 'bitbucket' : r.provider === 'ssh' ? 'ssh' : 'git';
  options.push({ how: r.provider === 'ssh' ? 'ssh' : 'token', recommended: !best && r.provider !== 'github', text: r.provider === 'ssh' ? `An SSH key of the user ${r.user ?? 'dop'} on ${r.target}: paste the private key into the secret form` : `Paste ${tokenHelp(r)} into the secret form, never into the chat`, href: connectHref(provider, connName) });

  if (best && covers(best)) return { ...base, options, status: statusOf(connOf(best), best.name), proposal: null, granted: true, blocked: `Credential ${best.name} lists ${r.kind === 'server' ? r.target : r.target} already` };
  const shared = mine.find((c) => !c.workspace && covers(c));
  if (shared) return { ...base, options, status: statusOf(o.connections.find((x) => x.name === shared.spec.source?.store), shared.name), proposal: null, granted: true, blocked: `the shared Credential ${shared.name} covers it already` };

  const why = `access from the chat: ${r.level === 'pr' ? 'PR-only' : r.level} access to ${label}`;
  const extra = r.level === 'write' ? { mintTier: 'W1' } : {};
  let proposal: AccessProposal;
  if (best && best.workspace) {
    const spec = { ...best.spec } as Record<string, unknown>;
    const changes: string[] = [];
    if (r.kind === 'server') { spec.hosts = [...(best.spec.hosts ?? []), { host: r.host!, user: r.user ?? 'dop' }]; changes.push(`hosts + ${r.user ?? 'dop'}@${r.host}`); }
    else { spec.repositories = [...(best.spec.repositories ?? []), r.kind === 'repo' ? r.target : `${r.target}/*`]; changes.push(`repositories + ${r.kind === 'repo' ? r.target : `${r.target}/*`}`); }
    if (r.level === 'write' && best.spec.mintTier !== 'W1') { spec.mintTier = 'W1'; changes.push('mintTier W1: each use waits for approval'); }
    proposal = { kind: 'Credential', name: best.name, isNew: false, doc: doc(best.name, best.workspace, spec, r.level), why, changes };
  } else {
    const conn = conns[0];
    const type: Credential['spec']['type'] = r.provider === 'github' ? (conn?.provider === 'github-app' ? 'github-app' : 'github-token') : r.provider === 'gitea' ? 'gitea-token' : r.provider === 'bitbucket' ? 'bitbucket-token' : r.provider === 'ssh' ? 'ssh-key' : 'git-https';
    const name = free(`${r.provider === 'ssh' ? 'ssh' : r.provider}-${r.kind === 'server' ? r.target.split('.')[0] : r.target.split('/')[0]}`, taken);
    const spec: Record<string, unknown> = { type, source: { store: conn?.name ?? connName }, ...extra,
      ...(type === 'github-app' && conn?.public.appId && /^\d+$/.test(conn.public.appId) ? { appId: Number(conn.public.appId) } : {}),
      ...(r.kind === 'server' ? { hosts: [{ host: r.host!, user: r.user ?? 'dop' }] } : { repositories: [r.kind === 'repo' ? r.target : `${r.target}/*`] }) };
    proposal = { kind: 'Credential', name, isNew: true, doc: doc(name, o.workspace, spec, r.level), why, changes: [`new Credential ${name} (${type}) on connection ${conn?.name ?? connName}`, r.kind === 'server' ? `hosts ${r.user ?? 'dop'}@${r.host}` : `repositories ${(spec.repositories as string[]).join(', ')}`] };
  }
  const st = best ? statusOf(connOf(best), best.name) : statusOf(conns[0]);
  // a Credential on a connection that is not stored fails every probe (the old "Credential/github — no connection"):
  // the secret first, then the proposal
  const blocked = st.state === 'none' ? `store the secret first (the secret form, connection ${connName}): a Credential without its connection cannot work` : undefined;
  return { ...base, options, status: st, proposal, ...(blocked ? { blocked } : {}) };
}

/** The request for a Credential a task could not use (a "no access" of a job): what it names, read level. */
export function requestOfCredential(c: AccessCredential | undefined, task: string): AccessRequest | null {
  if (!c) return null;
  const repo = c.spec.repositories?.find((x) => /^[^/*]+\/[^/*]+$/.test(x)) ?? /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#\d+$/.exec(task)?.[1];
  const lv: AccessLevel = c.spec.mintTier === 'W1' ? 'write' : 'read';
  if (c.spec.type === 'github-app' || c.spec.type === 'github-token') return repo ? { kind: 'repo', provider: 'github', host: 'github.com', target: repo, level: lv } : null;
  if (c.spec.type === 'ssh-key' && c.spec.hosts?.[0]) return { kind: 'server', provider: 'ssh', host: c.spec.hosts[0].host.toLowerCase(), target: c.spec.hosts[0].host.toLowerCase(), user: c.spec.hosts[0].user, level: lv };
  return null;
}

/** The secret kinds the redactor removed from a person's words (its [REDACTED:<kind>] marks), so the chat can refuse them. */
export function secretsIn(redacted: string, original: string): string[] {
  if (redacted === original) return [];
  return [...new Set([...redacted.matchAll(/\[REDACTED(?::([a-z-]+))?\]/g)].map((m) => m[1] ?? 'secret'))];
}
