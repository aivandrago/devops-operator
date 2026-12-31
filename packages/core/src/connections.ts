/**
 * The services a work profile connects to (SPEC §9.1.5): their fields, how a stored connection becomes the root secret
 * a connector or minter reads, and a read-only test call per service.
 *
 * A test sends the credential only to the service it belongs to, never follows a redirect with it, and reports the
 * status and the account name, never the request.
 */
import { createHash, createHmac, createPrivateKey, createSign } from 'node:crypto';
import type { Credential } from '@devops-operator/resources';
import { appJwt } from './minters.js';
import { publicLineOf } from './ssh-keys.js';
import { MonError, limitsProblem, monGet, nodeHttp, parseProm, type MonHttp, type MonLogin } from './monitoring.js';
import { DATADOG_SITES, DatadogRefused, datadogSite, testDatadog } from './datadog.js';

export type ConnFetch = (url: string, init?: RequestInit) => Promise<Response>;
type Fields = Record<string, string>;
export type CredentialType = Credential['spec']['type'];

export interface ConnectionField {
  name: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  /** A key or a JSON document: several lines. */
  multiline?: boolean;
  placeholder?: string;
  help?: string;
}

export interface Provider {
  id: string;
  title: string;
  /** Who uses it: core itself (tickets, chat, the model) or agents in their workers. */
  usedBy: 'core' | 'agents' | 'stored';
  /** monitoring: read-only numbers and logs for core and agents (SPEC §5.10.15), shown as a group of its own. */
  group?: 'monitoring';
  what: string;
  fields: ConnectionField[];
  /** Credential types that may read this connection. */
  types: CredentialType[];
  /** Public facts read from the values, e.g. which kind of key it is. */
  facts?(f: Fields): Fields;
  /** What is wrong with the values, if anything. */
  check?(f: Fields): string | undefined;
  /** The root secret in the form the connector or minter expects. */
  root(f: Fields): string;
  /**
   * One read-only call; returns who the credential is, throws when the service refuses it. `ctx.repositories`: the
   * repositories the Credentials and Intakes on this connection name (Gitea tests with one when it cannot read its user).
   */
  test(f: Fields, fetch: ConnFetch, now: () => number, ctx?: { repositories?: string[] }): Promise<string>;
}

const https = (v: string) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(v);
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d+)?$/;
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

class RefusedError extends Error {}

async function call(fetch: ConnFetch, url: string, init: RequestInit, what: string): Promise<Record<string, unknown>> {
  let r: Response;
  try {
    r = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new Error(`${what}: no answer${cause ? ` (${cause})` : (e as Error).name === 'TimeoutError' ? ' in 15 s' : ''}`);
  }
  if (r.status >= 300 && r.status < 400) throw new Error(`${what}: answered with a redirect; check the address`);
  if (r.status === 401 || r.status === 403) throw new RefusedError(`${what}: the credential was refused (HTTP ${r.status})`);
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status}`);
  try { return (await r.json()) as Record<string, unknown>; } catch { throw new Error(`${what}: the answer is not JSON; check the address`); }
}
const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : '');
/** One Gitea repository, `owner/name` (no wildcard). */
const GITEA_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isPrivateKey(pem: string): boolean { try { createPrivateKey(pem); return true; } catch { return false; } }

/** A signed GET to STS (SigV4), so the test needs no aws CLI. */
export function stsRequest(id: string, secret: string, nowMs: number): { url: string; headers: Record<string, string> } {
  const host = 'sts.us-east-1.amazonaws.com';
  const query = 'Action=GetCallerIdentity&Version=2011-06-15';
  const amz = new Date(nowMs).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amz.slice(0, 8);
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const mac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();
  const canonical = ['GET', '/', query, `host:${host}\nx-amz-date:${amz}\n`, 'host;x-amz-date', sha('')].join('\n');
  const scope = `${day}/us-east-1/sts/aws4_request`;
  const key = mac(mac(mac(mac(`AWS4${secret}`, day), 'us-east-1'), 'sts'), 'aws4_request');
  const signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n')).digest('hex');
  return { url: `https://${host}/?${query}`, headers: { 'X-Amz-Date': amz, Accept: 'application/json', Authorization: `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=host;x-amz-date, Signature=${signature}` } };
}

interface ServiceAccount { client_email: string; private_key: string; project_id?: string }
export function parseServiceAccount(json: string): ServiceAccount | undefined {
  try {
    const j = JSON.parse(json) as Partial<ServiceAccount> & { type?: string };
    return j.type === 'service_account' && j.client_email && j.private_key && isPrivateKey(j.private_key) ? (j as ServiceAccount) : undefined;
  } catch { return undefined; }
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
function googleAssertion(sa: ServiceAccount, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 30;
  const body = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 600 }))}`;
  return `${body}.${b64(createSign('RSA-SHA256').update(body).sign(sa.private_key))}`;
}

const form = (o: Record<string, string>): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
const asJson = (o: unknown, headers: Record<string, string>): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(o) });

/** An OAuth refusal comes as HTTP 400 `invalid_grant` / `invalid_client`. */
async function oauth(fetch: ConnFetch, url: string, init: RequestInit, what: string): Promise<void> {
  try { await call(fetch, url, init, what); } catch (e) {
    if (/HTTP 400$/.test((e as Error).message)) throw new RefusedError(`${what}: the credential was refused (HTTP 400)`);
    throw e;
  }
}

export const PROVIDERS: Provider[] = [
  {
    id: 'aws', title: 'AWS', usedBy: 'agents', types: ['aws-sts'],
    what: 'The access key of an IAM user that may only sts:AssumeRole. Agents get a short session of the role, never this key.',
    fields: [
      { name: 'accessKeyId', label: 'Access key ID', placeholder: 'AKIA…' },
      { name: 'secretAccessKey', label: 'Secret access key', secret: true },
    ],
    check: (f) => (/^(AKIA|ASIA)[A-Z0-9]{12,}$/.test(f.accessKeyId!) ? undefined : 'the access key ID starts with AKIA'),
    root: (f) => JSON.stringify({ accessKeyId: f.accessKeyId, secretAccessKey: f.secretAccessKey }),
    async test(f, fetch, now) {
      const r = stsRequest(f.accessKeyId!, f.secretAccessKey!, now());
      const j = await call(fetch, r.url, { headers: r.headers }, 'AWS') as { GetCallerIdentityResponse?: { GetCallerIdentityResult?: { Arn?: string } } };
      return str(j.GetCallerIdentityResponse?.GetCallerIdentityResult?.Arn) || 'accepted';
    },
  },
  {
    id: 'azure', title: 'Azure', usedBy: 'stored', types: ['azure-sp'],
    what: 'A service principal (app registration) with a client secret.',
    fields: [
      { name: 'tenantId', label: 'Tenant ID' }, { name: 'clientId', label: 'Client (application) ID' },
      { name: 'subscriptionId', label: 'Subscription ID', optional: true }, { name: 'clientSecret', label: 'Client secret', secret: true },
    ],
    check: (f) => (/^[A-Za-z0-9.-]+$/.test(f.tenantId!) ? undefined : 'the tenant ID is a GUID or a domain'),
    root: (f) => JSON.stringify(f),
    async test(f, fetch) {
      await oauth(fetch, `https://login.microsoftonline.com/${f.tenantId}/oauth2/v2.0/token`, form({ grant_type: 'client_credentials', client_id: f.clientId!, client_secret: f.clientSecret!, scope: 'https://management.azure.com/.default' }), 'Azure');
      return `service principal ${f.clientId}`;
    },
  },
  {
    id: 'gcloud', title: 'Google Cloud', usedBy: 'stored', types: ['gcp-impersonation'],
    what: 'The JSON key of a service account.',
    fields: [{ name: 'serviceAccountJson', label: 'Service account key (JSON)', secret: true, multiline: true }],
    check: (f) => (parseServiceAccount(f.serviceAccountJson!) ? undefined : 'paste the whole JSON key file of a service account'),
    root: (f) => f.serviceAccountJson!,
    async test(f, fetch, now) {
      const sa = parseServiceAccount(f.serviceAccountJson!)!;
      await oauth(fetch, 'https://oauth2.googleapis.com/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: googleAssertion(sa, now()) }), 'Google Cloud');
      return sa.client_email;
    },
  },
  {
    id: 'jira', title: 'Jira', usedBy: 'core', types: ['atlassian-token'],
    what: 'Tickets of this profile. Use a bot account of its own, so its comments are not yours.',
    fields: [
      { name: 'site', label: 'Site', placeholder: 'https://acme.atlassian.net' }, { name: 'email', label: 'Account e-mail' },
      { name: 'token', label: 'API token', secret: true },
    ],
    check: (f) => (https(f.site!) ? undefined : 'the site is https://<name>.atlassian.net, without a path'),
    root: (f) => `${f.email}:${f.token}`,
    async test(f, fetch) {
      const j = await call(fetch, `${f.site}/rest/api/3/myself`, { headers: { Authorization: basic(f.email!, f.token!), Accept: 'application/json' } }, 'Jira');
      return str(j.displayName) || 'accepted';
    },
  },
  {
    id: 'linear', title: 'Linear', usedBy: 'core', types: ['linear-token'],
    what: 'Tickets of this profile, the same way as Jira.',
    fields: [{ name: 'token', label: 'Personal API key', secret: true, placeholder: 'lin_api_…' }],
    root: (f) => f.token!,
    async test(f, fetch) {
      const j = await call(fetch, 'https://api.linear.app/graphql', asJson({ query: '{ viewer { name } organization { name } }' }, { Authorization: linearAuth(f.token!) }), 'Linear') as { data?: { viewer?: { name?: string }; organization?: { name?: string } }; errors?: unknown[] };
      if (j.errors?.length || !j.data?.viewer) throw new RefusedError('Linear: the credential was refused');
      return [str(j.data.viewer.name), str(j.data.organization?.name)].filter(Boolean).join(', ');
    },
  },
  {
    id: 'slack', title: 'Slack', usedBy: 'core', types: ['slack-bot'],
    what: 'The bot of this profile: its bot token, and the app token for Socket Mode.',
    fields: [
      { name: 'botToken', label: 'Bot token', secret: true, placeholder: 'xoxb-…' },
      { name: 'appToken', label: 'App token (Socket Mode)', secret: true, placeholder: 'xapp-…' },
    ],
    check: (f) => (!f.botToken!.startsWith('xoxb-') ? 'the bot token starts with xoxb-' : !f.appToken!.startsWith('xapp-') ? 'the app token starts with xapp-' : undefined),
    root: (f) => JSON.stringify({ botToken: f.botToken, appToken: f.appToken }),
    async test(f, fetch) {
      const ask = async (method: string, token: string, which: string) => {
        const j = await call(fetch, `https://slack.com/api/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }, 'Slack') as { ok?: boolean; error?: string; user?: string; team?: string };
        if (!j.ok) throw new RefusedError(`Slack: the ${which} was refused (${str(j.error)})`);
        return j;
      };
      const who = await ask('auth.test', f.botToken!, 'bot token');
      await ask('apps.connections.open', f.appToken!, 'app token');
      return [str(who.user), str(who.team)].filter(Boolean).join(', ');
    },
  },
  {
    id: 'github', title: 'GitHub (token)', usedBy: 'agents', types: ['github-token'],
    what: 'A fine-grained personal access token. Agents get the token itself for the step, so give it only the repositories they need. A GitHub App is safer.',
    fields: [{ name: 'token', label: 'Token', secret: true, placeholder: 'github_pat_…' }],
    root: (f) => f.token!,
    async test(f, fetch) {
      const j = await call(fetch, 'https://api.github.com/user', { headers: { Authorization: `Bearer ${f.token}`, Accept: 'application/vnd.github+json' } }, 'GitHub');
      return str(j.login) || 'accepted';
    },
  },
  {
    id: 'github-app', title: 'GitHub App', usedBy: 'agents', types: ['github-app'],
    what: 'Agents get a one-hour token for only the repositories the Credential lists, never the private key.',
    fields: [{ name: 'appId', label: 'App ID' }, { name: 'privateKey', label: 'Private key (PEM)', secret: true, multiline: true }],
    check: (f) => (!/^\d+$/.test(f.appId!) ? 'the App ID is a number' : !isPrivateKey(f.privateKey!) ? 'paste the whole .pem file, with its BEGIN and END lines' : undefined),
    root: (f) => f.privateKey!,
    async test(f, fetch, now) {
      const j = await call(fetch, 'https://api.github.com/app', { headers: { Authorization: `Bearer ${appJwt(Number(f.appId), f.privateKey!, now())}`, Accept: 'application/vnd.github+json' } }, 'GitHub');
      return str(j.name) || 'accepted';
    },
  },
  {
    id: 'bitbucket', title: 'Bitbucket Cloud', usedBy: 'agents', types: ['bitbucket-token'],
    what: 'An Atlassian API token with Bitbucket scopes (give the e-mail), or a repository / workspace access token (leave the e-mail empty). Agents get it for the step.',
    fields: [
      { name: 'workspace', label: 'Workspace', placeholder: 'acme' }, { name: 'email', label: 'Atlassian e-mail', optional: true, help: 'only for an API token' },
      { name: 'username', label: 'User name', optional: true, help: 'only for an app password (instead of the e-mail)' },
      { name: 'token', label: 'Token', secret: true },
    ],
    check: (f) => (/^[A-Za-z0-9_.-]+$/.test(f.workspace!) ? undefined : 'the workspace is the first part of the repository address'),
    root: (f) => JSON.stringify({ ...(f.email ? { email: f.email } : f.username ? { username: f.username } : {}), token: f.token }),
    async test(f, fetch) {
      await call(fetch, `https://api.bitbucket.org/2.0/repositories/${f.workspace}?pagelen=1`, { headers: { Authorization: f.email ? basic(f.email, f.token!) : f.username ? basic(f.username, f.token!) : `Bearer ${f.token}`, Accept: 'application/json' } }, 'Bitbucket');
      return `workspace ${f.workspace}`;
    },
  },
  {
    id: 'git', title: 'Git over HTTPS', usedBy: 'agents', types: ['git-https'],
    what: 'Any other Git server: GitLab, Gitea, your own. Agents get it for the step, for this host only.',
    fields: [
      { name: 'host', label: 'Host', placeholder: 'git.example.com' }, { name: 'username', label: 'User name' },
      { name: 'token', label: 'Password or token', secret: true },
      { name: 'testRepo', label: 'Repository for the test', optional: true, placeholder: 'team/project.git', help: 'a private one: a public one answers without a credential' },
    ],
    check: (f) => (!HOST.test(f.host!) ? 'the host is a name such as git.example.com' : f.testRepo && !/^[\w./~-]+$/.test(f.testRepo) ? 'the repository is a path such as team/project.git' : undefined),
    root: (f) => JSON.stringify({ host: f.host, username: f.username, token: f.token }),
    async test(f, fetch) {
      if (!f.testRepo) throw new Error('Git has no account page: fill in "Repository for the test" to check the credential');
      const url = `https://${f.host}/${f.testRepo.replace(/^\/+/, '')}/info/refs?service=git-upload-pack`;
      let r: Response;
      try { r = await fetch(url, { headers: { Authorization: basic(f.username!, f.token!) }, redirect: 'manual', signal: AbortSignal.timeout(15_000) }); } catch { throw new Error(`Git: ${f.host} does not answer`); }
      await r.body?.cancel();
      if (r.status === 401 || r.status === 403) throw new RefusedError(`Git: the credential was refused (HTTP ${r.status})`);
      if (r.status !== 200) throw new Error(`Git: HTTP ${r.status} for ${f.testRepo}`);
      return `can read ${f.testRepo}`;
    },
  },
  {
    id: 'gitea', title: 'Gitea', usedBy: 'core', types: ['gitea-token'],
    what: 'Reads repositories, pull requests, issues and CI of your Gitea server for agents, and takes tickets from its issues. Core holds the token, agents never get it. For reading: a user of its own that can only read, a token with read scopes only (repository, issue, user). For an Intake: a second connection whose token may also write issues.',
    fields: [
      { name: 'url', label: 'Address', placeholder: 'https://gitea.example.com' },
      { name: 'token', label: 'Access token', secret: true, help: 'Gitea → Settings → Applications; read for repository, issue and user (write for issue when an Intake uses it)' },
      { name: 'testRepo', label: 'Repository for the test', optional: true, placeholder: 'owner/name', help: 'only needed when the token has no user scope and no Credential or Intake on it names a repository' },
    ],
    check: (f) => (!https(f.url!) ? 'the address is https://host, without a path' : f.testRepo && !GITEA_REPO.test(f.testRepo) ? 'the repository is owner/name' : undefined),
    root: (f) => JSON.stringify({ url: f.url, token: f.token }),
    async test(f, fetch, _now, ctx) {
      const headers = { Authorization: `token ${f.token}`, Accept: 'application/json' };
      try {
        const me = await call(fetch, `${f.url}/api/v1/user`, { headers }, 'Gitea');
        return `${str(me.login) || 'accepted'}${me.is_admin ? ' (an administrator: use a user that can only read)' : ''}`;
      } catch (e) {
        // a token with repository scope but no read:user gets 403 here: that is enough for reading, so test a repository
        if (!(e instanceof RefusedError && /HTTP 403/.test(e.message))) throw e;
        const repo = [f.testRepo, ...(ctx?.repositories ?? [])].find((r): r is string => !!r && GITEA_REPO.test(r));
        if (!repo) throw new RefusedError('Gitea: the token cannot read its own user (HTTP 403: no read:user scope) and no repository is named to test with; fill in "Repository for the test", or give the token read:user');
        const [owner, name] = repo.split('/') as [string, string];
        try {
          await call(fetch, `${f.url}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { headers }, 'Gitea');
        } catch (e2) {
          throw new RefusedError(`Gitea: the token cannot read its own user (HTTP 403), nor the repository ${repo}: ${(e2 as Error).message.replace(/^Gitea: /, '')}`);
        }
        return `works for ${repo} (token cannot read its own user; that is fine)`;
      }
    },
  },
  {
    id: 'alertmanager', title: 'Alertmanager', usedBy: 'core', types: ['alertmanager-auth'],
    what: 'A Prometheus Alertmanager. Core reads its firing alerts (API v2) and shows them in Settings → Infrastructure and the Inbox; it never silences or acknowledges one. A user and password (basic auth) or a bearer token, or neither when the address needs no sign-in.',
    fields: [
      { name: 'url', label: 'Address', placeholder: 'https://alertmanager.example.com', help: 'with a path when it is served under one, e.g. https://monitor.example.com/alertmanager' },
      { name: 'user', label: 'User', optional: true, help: 'basic auth' },
      { name: 'password', label: 'Password', secret: true, optional: true, help: 'basic auth' },
      { name: 'token', label: 'Bearer token', secret: true, optional: true, help: 'instead of user and password' },
    ],
    check: (f) => alertmanagerCheck(f),
    root: (f) => JSON.stringify({ url: f.url!.replace(/\/+$/, ''), ...(f.user ? { user: f.user, password: f.password } : {}), ...(f.token ? { token: f.token } : {}) }),
    async test(f, fetch) {
      const base = f.url!.replace(/\/+$/, '');
      const j = await call(fetch, `${base}/api/v2/status`, { headers: { Accept: 'application/json', ...alertmanagerHeaders(f) } }, 'Alertmanager') as { versionInfo?: { version?: unknown }; cluster?: { status?: unknown } };
      if (!j.versionInfo && !j.cluster) throw new Error('Alertmanager: the answer is not an Alertmanager status; check the address');
      return [`Alertmanager ${str(j.versionInfo?.version) || '(version unknown)'}`, str(j.cluster?.status) ? `cluster ${str(j.cluster?.status)}` : ''].filter(Boolean).join(', ');
    },
  },
  {
    id: 'datadog', title: 'Datadog', usedBy: 'core', types: ['datadog-auth'],
    what: 'Datadog: core reads its monitors in Alert, Warn or No Data (GET /api/v1/monitor) and shows them in the Inbox as alerts; it never mutes, edits or resolves a monitor. An API key and an application key of the same organization; give the application key only the scope monitors_read (docs/datadog.md).',
    fields: [
      { name: 'site', label: 'Site', placeholder: 'datadoghq.com', help: 'where your Datadog lives: datadoghq.com (US1), us3.datadoghq.com, us5.datadoghq.com, datadoghq.eu, ap1.datadoghq.com, ap2.datadoghq.com or ddog-gov.com; the address of your Datadog page works too' },
      { name: 'apiKey', label: 'API key', secret: true, help: 'Organization settings → API keys' },
      { name: 'appKey', label: 'Application key', secret: true, help: 'Organization settings → Application keys: a scoped key with monitors_read only' },
    ],
    check: (f) => (!datadogSite(f.site) ? `the site is one of ${Object.keys(DATADOG_SITES).join(', ')}` : !/^[A-Za-z0-9]{16,64}$/.test(f.apiKey ?? '') ? 'the API key is 32 letters and digits' : !/^[A-Za-z0-9_-]{16,128}$/.test(f.appKey ?? '') ? 'the application key is 40 letters and digits' : undefined),
    facts: (f) => ({ site: datadogSite(f.site) ?? f.site ?? '' }),
    root: (f) => JSON.stringify({ site: datadogSite(f.site), apiKey: f.apiKey, appKey: f.appKey }),
    async test(f, fetch) {
      try { return await testDatadog(fetch, { site: datadogSite(f.site)!, apiKey: f.apiKey!, appKey: f.appKey! }); } catch (e) { throw e instanceof DatadogRefused ? new RefusedError(e.message) : e; }
    },
  },
  {
    id: 'database', title: 'Database login', usedBy: 'core', types: ['db-login'],
    what: 'A PostgreSQL or MySQL login core queries a database with (ToolServer postgres or mysql, tool sql_query). Core holds it, agents never get it. Give a read-only user for reads (PostgreSQL: GRANT pg_read_all_data; MySQL: GRANT SELECT) and, only when approved changes are wanted, a user that may write; without a read user, reads use the main user inside a read-only transaction.',
    fields: [
      { name: 'user', label: 'User', help: 'the user approved changes run as; the only user when there is no read user' },
      { name: 'password', label: 'Password', secret: true, optional: true, help: 'empty with a client certificate' },
      { name: 'readUser', label: 'Read-only user', optional: true, help: 'reads (tier R) run as this user, e.g. dop_ro' },
      { name: 'readPassword', label: 'Password of the read-only user', secret: true, optional: true },
      { name: 'ca', label: 'CA certificate (PEM)', optional: true, multiline: true, help: 'the CA the server certificate is checked against; empty: the system CAs' },
      { name: 'clientCert', label: 'Client certificate (PEM)', optional: true, multiline: true },
      { name: 'clientKey', label: 'Client key (PEM)', secret: true, optional: true, multiline: true },
    ],
    check: (f) => dbLoginCheck(f),
    root: (f) => JSON.stringify(Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== ''))),
    async test(f) {
      // the address is in the ToolServer, not here: the first sql_query is the real test
      return `stored for ${f.user}${f.readUser ? ` (reads as ${f.readUser})` : ''}; the first query of a database ToolServer that uses it tests it`;
    },
  },
  {
    id: 'claude', title: 'Claude', usedBy: 'core', types: ['anthropic-api'],
    what: 'An API key (billed per token), or the token of `claude setup-token` for your own subscription. The ModelConfig route says which one this profile uses.',
    fields: [{ name: 'key', label: 'API key or subscription token', secret: true, placeholder: 'sk-ant-…' }],
    facts: (f) => ({ route: claudeRoute(f.key!) }),
    check: (f) => (f.key!.startsWith('sk-ant-') ? undefined : 'the key starts with sk-ant-'),
    root: (f) => f.key!,
    async test(f, fetch) {
      if (claudeRoute(f.key!) === 'subscription') throw new Error('a subscription token has no free test call: the first ticket shows whether it works');
      await call(fetch, 'https://api.anthropic.com/v1/models?limit=1', { headers: { 'x-api-key': f.key!, 'anthropic-version': '2023-06-01' } }, 'Claude');
      return 'API key accepted';
    },
  },
  {
    id: 'model-endpoint', title: 'Own model endpoint', usedBy: 'core', types: ['model-api'],
    what: 'The API key or bearer token of your own model server (vLLM --api-key, LiteLLM, an OpenAI-compatible gateway). Its address and models are in a ModelProvider (Settings → AI → Models); a server without sign-in needs no connection.',
    fields: [{ name: 'key', label: 'API key or bearer token', secret: true }],
    check: (f) => (/^[\x21-\x7e]{8,4096}$/.test(f.key!) ? undefined : 'the key is 8 or more printable characters, no spaces'),
    root: (f) => f.key!,
    async test() { return 'stored; Settings → AI → Models → Check tests it against its ModelProvider'; },
  },
  {
    id: 'ssh', title: 'SSH key', usedBy: 'core', types: ['ssh-key', 'ssh-ca'],
    what: 'A private key core signs in to servers with (an ssh ToolServer), or the key of an SSH CA. Made here or pasted; never shown again.',
    fields: [{ name: 'privateKey', label: 'Private key', secret: true, multiline: true, placeholder: '-----BEGIN OPENSSH PRIVATE ' + 'KEY-----', help: 'unencrypted (no passphrase): it is stored encrypted here' }],
    check: (f) => { try { publicLineOf(f.privateKey!); } catch (e) { return (e as Error).message; } return /ENCRYPTED|bcrypt/.test(f.privateKey!) || sshKeyEncrypted(f.privateKey!) ? 'the key has a passphrase: store an unencrypted key (it is encrypted here)' : undefined; },
    facts: (f) => { const p = publicLineOf(f.privateKey!, 'devops-operator'); return { publicKey: p.publicKey, fingerprint: p.fingerprint }; },
    root: (f) => f.privateKey!,
    async test(f) { const p = publicLineOf(f.privateKey!); return `a ${p.type} key, ${p.fingerprint}; it is tested by a command on a host (ssh_run)`; },
  },
  {
    id: 'jenkins', title: 'Jenkins', usedBy: 'stored', types: ['jenkins-token'],
    what: 'A Jenkins user and its API token.',
    fields: [{ name: 'url', label: 'Address', placeholder: 'https://jenkins.example.com' }, { name: 'user', label: 'User' }, { name: 'token', label: 'API token', secret: true }],
    check: (f) => (/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/.test(f.url!) ? undefined : 'the address is http(s)://host, with a path if Jenkins has one'),
    root: (f) => JSON.stringify(f),
    async test(f, fetch) {
      const j = await call(fetch, `${f.url!.replace(/\/+$/, '')}/me/api/json?tree=fullName`, { headers: { Authorization: basic(f.user!, f.token!) } }, 'Jenkins');
      return str(j.fullName) || f.user!;
    },
  },
  {
    id: 'webhook-secret', title: 'Webhook secret', usedBy: 'core', types: [],
    what: 'The secret a push webhook is signed with (GitHub, Gitea). Put the same value in the webhook of the repository; name this connection in the knowledge base\'s knowledge.webhookSecret.',
    fields: [{ name: 'secret', label: 'Secret', secret: true, placeholder: 'a long random string, e.g. openssl rand -hex 32' }],
    check: (f) => (String(f.secret ?? '').length >= 16 ? undefined : 'use at least 16 characters'),
    root: (f) => f.secret!,
    async test() { return 'stored: it is checked by the next signed webhook'; },
  },
  {
    // My sign-ins (person-signins.ts): the OAuth 2.0 (3LO) app people connect their own Jira with; no Credential reads it
    id: 'jira-oauth-app', title: 'Jira sign-in app (OAuth 2.0)', usedBy: 'core', types: [],
    what: 'The OAuth 2.0 (3LO) app of the Atlassian developer console that lets each person connect their own Jira (My sign-ins), so what they send from dop is posted under their name. Scopes write:jira-work, read:jira-user, offline_access; callback <dashboard address>/signin-callback/jira.',
    fields: [{ name: 'clientId', label: 'Client ID' }, { name: 'clientSecret', label: 'Secret', secret: true }],
    check: (f) => (/^[A-Za-z0-9_-]{8,128}$/.test(f.clientId!) ? undefined : 'the client ID is letters, digits, - and _'),
    root: (f) => JSON.stringify(f),
    // a code no one was given: Atlassian answers invalid_grant to a known app, access_denied or invalid_client to a wrong one
    async test(f, fetch) { return appTest(fetch, 'https://auth.atlassian.com/oauth/token', asJson({ grant_type: 'authorization_code', client_id: f.clientId, client_secret: f.clientSecret, code: 'dop-test', redirect_uri: 'https://localhost/signin-callback/jira' }, { Accept: 'application/json' }), 'Atlassian', /invalid_grant/); },
  },
  {
    id: 'slack-oauth-app', title: 'Slack sign-in app (user tokens)', usedBy: 'core', types: [],
    what: 'The client ID and secret of this workspace\'s Slack app (Basic Information → App Credentials), so each person can connect their own Slack (My sign-ins) and replies they send go out under their name. User token scopes chat:write, users:read; redirect URL <dashboard address>/signin-callback/slack.',
    fields: [{ name: 'clientId', label: 'Client ID', placeholder: '1234567890.1234567890' }, { name: 'clientSecret', label: 'Client secret', secret: true }],
    check: (f) => (/^\d+\.\d+$/.test(f.clientId!) ? undefined : 'the client ID is two numbers with a dot between them'),
    root: (f) => JSON.stringify(f),
    // a code no one was given: Slack answers invalid_code to a known app, invalid_client_id or bad_client_secret to a wrong one
    async test(f, fetch) { return appTest(fetch, 'https://slack.com/api/oauth.v2.access', form({ client_id: f.clientId!, client_secret: f.clientSecret!, code: 'dop-test' }), 'Slack', /invalid_code|code_already_used/); },
  },
];

/** A sign-in app's client id and secret, tried with a code that does not exist: `good` is the answer of a known app. */
async function appTest(fetch: ConnFetch, url: string, init: RequestInit, what: string, good: RegExp): Promise<string> {
  let r: Response;
  try { r = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) }); } catch { throw new Error(`${what}: no answer`); }
  let j: { error?: string } = {};
  try { j = (await r.json()) as { error?: string }; } catch { /* below */ }
  const err = String(j.error ?? '');
  if (good.test(err)) return 'the client ID and secret are accepted; a person connects with My sign-ins';
  if (/invalid_client|bad_client_secret|access_denied|unauthorized_client/.test(err) || r.status === 401) throw new RefusedError(`${what}: the client ID or secret was refused (${err || `HTTP ${r.status}`})`);
  throw new Error(`${what}: answered ${err || `HTTP ${r.status}`}`);
}

const DB_USER = /^[A-Za-z0-9_][A-Za-z0-9_.@$-]{0,62}$/;
function dbLoginCheck(f: Fields): string | undefined {
  if (!DB_USER.test(f.user ?? '')) return 'the user is letters, digits and _ . @ $ -';
  if (f.readUser && !DB_USER.test(f.readUser)) return 'the read-only user is letters, digits and _ . @ $ -';
  if (f.readPassword && !f.readUser) return 'a read-only password needs the read-only user';
  if (!f.password && !f.clientCert) return 'a password or a client certificate';
  if (!!f.clientCert !== !!f.clientKey) return 'the client certificate and its key go together';
  if (f.clientKey && !isPrivateKey(f.clientKey)) return 'the client key is not a PEM private key';
  for (const [k, v] of [['ca', f.ca], ['clientCert', f.clientCert]] as const) if (v && !/-----BEGIN CERTIFICATE-----/.test(v)) return `${k === 'ca' ? 'the CA' : 'the client certificate'} is not a PEM certificate`;
  return undefined;
}

/** An OpenSSH key whose private part is encrypted (cipher other than none). */
function sshKeyEncrypted(k: string): boolean {
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END/.exec(k);
  if (!m) return false;
  const b = Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64');
  const o = 'openssh-key-v1\0'.length;
  const n = b.readUInt32BE(o);
  return b.subarray(o + 4, o + 4 + n).toString() !== 'none';
}

// ---------------------------------------------------------------- monitoring (SPEC §5.10.15)
/** The HTTP client of the monitoring tests: node's, so a CA and a client certificate work; replaced in tests. */
let monHttp: MonHttp = nodeHttp;
export function setMonitoringHttp(h: MonHttp | undefined): void { monHttp = h ?? nodeHttp; }

const MON_AUTH: ConnectionField[] = [
  { name: 'user', label: 'User', optional: true, help: 'basic auth' },
  { name: 'password', label: 'Password', secret: true, optional: true, help: 'basic auth' },
  { name: 'token', label: 'Bearer token', secret: true, optional: true, help: 'instead of user and password' },
  { name: 'ca', label: 'CA certificate (PEM)', optional: true, multiline: true, help: 'the CA the server certificate is checked against; empty: the system CAs' },
  { name: 'clientCert', label: 'Client certificate (PEM)', optional: true, multiline: true, help: 'mTLS' },
  { name: 'clientKey', label: 'Client key (PEM)', secret: true, optional: true, multiline: true, help: 'mTLS' },
];
const MON_LIMITS: ConnectionField[] = [
  { name: 'allow', label: 'Allowed queries', optional: true, multiline: true, placeholder: '^sum\\(rate\\(http_requests_total', help: 'one regular expression per line; a query must match one. Empty: any query' },
  { name: 'maxRange', label: 'Longest time range', optional: true, placeholder: '7d', help: 'one query covers at most this much, e.g. 6h, 7d (the default), 30d' },
  { name: 'perMinute', label: 'Queries a minute', optional: true, placeholder: '30', help: 'from dop to this server, all agents together (default 30)' },
];
const MON_LINES: ConnectionField = { name: 'maxLines', label: 'Log lines per query', optional: true, placeholder: '200', help: 'at most this many lines go to an agent (default 200)' };

function monitoringCheck(f: Fields): string | undefined {
  const bad = alertmanagerCheck(f);
  if (bad) return bad;
  if (!!f.clientCert !== !!f.clientKey) return 'the client certificate and its key go together';
  if (f.clientKey && !isPrivateKey(f.clientKey)) return 'the client key is not a PEM private key';
  for (const [k, v] of [['ca', f.ca], ['clientCert', f.clientCert]] as const) if (v && !/-----BEGIN CERTIFICATE-----/.test(v)) return `${k === 'ca' ? 'the CA' : 'the client certificate'} is not a PEM certificate`;
  if ((f.ca || f.clientCert) && !/^https:/.test(f.url!)) return 'a CA or a client certificate needs an https address';
  for (const k of ['prometheusUid', 'lokiUid']) if (f[k] && !/^[A-Za-z0-9._-]{1,64}$/.test(f[k]!)) return 'a datasource uid is letters, digits and . _ -';
  return limitsProblem(f);
}
const monRoot = (f: Fields) => JSON.stringify({ ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== '')), url: f.url!.replace(/\/+$/, '') });
const monLogin = (f: Fields): MonLogin => JSON.parse(monRoot(f)) as MonLogin;
const isPromScalar = (j: unknown) => { try { return parseProm(j).resultType === 'scalar'; } catch { return false; } };

async function promTest(base: string, l: MonLogin, what: string): Promise<string> {
  const j = await monGet(monHttp, l, `${base}/api/v1/query?query=1`, what, { timeoutMs: 15_000 });
  if (!isPromScalar(j)) throw new Error(`${what}: the answer is not a PromQL result; check the address (Thanos, VictoriaMetrics and Mimir: the address of their Prometheus API)`);
  let version = '';
  try { const b = await monGet(monHttp, l, `${base}/api/v1/status/buildinfo`, what, { timeoutMs: 5_000 }); version = typeof b?.data?.version === 'string' ? b.data.version.slice(0, 40) : ''; } catch { /* Thanos, Mimir and others may not have it */ }
  return `PromQL works${version ? ` (version ${version})` : ''}`;
}
async function lokiTest(base: string, l: MonLogin, what: string): Promise<string> {
  const j = await monGet(monHttp, l, `${base}/loki/api/v1/labels`, what, { timeoutMs: 15_000 });
  if (!Array.isArray(j?.data)) throw new Error(`${what}: the answer is not a Loki label list; check the address`);
  return `LogQL works (${j.data.length} labels)`;
}
const refused = (e: unknown) => { const m = (e as Error).message; return /refused the sign-in/.test(m) ? new RefusedError(m) : new Error(m); };

function monitoringProviders(): Provider[] {
  const url = (placeholder: string): ConnectionField => ({ name: 'url', label: 'Address', placeholder, help: 'with a path when it is served under one' });
  return [
    {
      id: 'prometheus', title: 'Prometheus-compatible', usedBy: 'core', group: 'monitoring', types: ['monitoring-auth'],
      what: 'Prometheus, Thanos, VictoriaMetrics or Mimir: its PromQL HTTP API. Core queries it, read-only, so agents back their claims with numbers and verify a change by measuring again. Nothing is written to it. Optional.',
      fields: [url('https://prometheus.example.com'), ...MON_AUTH, ...MON_LIMITS],
      check: monitoringCheck, root: monRoot,
      async test(f) { try { return await promTest(monLogin(f).url, monLogin(f), 'Prometheus'); } catch (e) { throw e instanceof MonError ? refused(e) : e; } },
    },
    {
      id: 'loki', title: 'Loki', usedBy: 'core', group: 'monitoring', types: ['monitoring-auth'],
      what: 'Grafana Loki: log lines by LogQL, read-only. Lines are capped and secrets in them are redacted before an agent sees them. Optional.',
      fields: [url('https://loki.example.com'), ...MON_AUTH, ...MON_LIMITS, MON_LINES],
      check: monitoringCheck, root: monRoot,
      async test(f) { try { return await lokiTest(monLogin(f).url, monLogin(f), 'Loki'); } catch (e) { throw e instanceof MonError ? refused(e) : e; } },
    },
    {
      id: 'grafana', title: 'Grafana', usedBy: 'core', group: 'monitoring', types: ['monitoring-auth'],
      what: 'Grafana: PromQL and LogQL through its datasource proxy, and its dashboards and annotations, read-only. Use a service account with the Viewer role. Optional.',
      fields: [url('https://grafana.example.com'),
        { name: 'prometheusUid', label: 'Prometheus datasource uid', optional: true, help: 'Connections → Data sources → the datasource: the last part of its address' },
        { name: 'lokiUid', label: 'Loki datasource uid', optional: true },
        ...MON_AUTH, ...MON_LIMITS, MON_LINES],
      check: monitoringCheck, root: monRoot,
      async test(f) {
        const l = monLogin(f);
        try {
          const j = await monGet(monHttp, l, `${l.url}/api/search?limit=1`, 'Grafana', { timeoutMs: 15_000 });
          if (!Array.isArray(j)) throw new Error('Grafana: the answer is not a search result; check the address');
          const parts = ['Grafana answers'];
          if (l.prometheusUid) parts.push(await promTest(`${l.url}/api/datasources/proxy/uid/${encodeURIComponent(l.prometheusUid)}`, l, 'Grafana (Prometheus datasource)'));
          if (l.lokiUid) parts.push(await lokiTest(`${l.url}/api/datasources/proxy/uid/${encodeURIComponent(l.lokiUid)}`, l, 'Grafana (Loki datasource)'));
          return parts.join('; ');
        } catch (e) { throw e instanceof MonError ? refused(e) : e; }
      },
    },
  ];
}

// listed before the database login, after the declarations they need
PROVIDERS.splice(PROVIDERS.findIndex((p) => p.id === 'database'), 0, ...monitoringProviders());

/** Plain http carries a password or token only inside the own cluster or the own machine. */
function alertmanagerCheck(f: Fields): string | undefined {
  let u: URL;
  try { u = new URL(f.url!); } catch { return 'the address is http(s)://host, with a path if it has one'; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || !/^https?:\/\/[^/@\s?#]+(\/[^@\s?#]*)?$/.test(f.url!)) return 'the address is http(s)://host, with a path if it has one, without a user, a query or a #';
  if (!!f.user !== !!f.password) return 'basic auth needs both the user and the password';
  if (f.token && f.user) return 'a bearer token or a user and password, not both';
  const local = /\.svc(\.cluster\.local)?$/.test(u.hostname) || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if ((f.user || f.token) && u.protocol !== 'https:' && !local) return 'a password or token goes only over https (plain http only to a *.svc address in the cluster, or to this machine)';
  return undefined;
}

/** The Authorization header for an Alertmanager connection: basic auth, a bearer token, or none. */
export function alertmanagerHeaders(a: { user?: string; password?: string; token?: string }): Record<string, string> {
  return a.token ? { Authorization: `Bearer ${a.token}` } : a.user ? { Authorization: basic(a.user, a.password ?? '') } : {};
}

export const provider = (id: string): Provider | undefined => PROVIDERS.find((p) => p.id === id);

/** A personal API key goes as it is; an OAuth access token as Bearer. */
export const linearAuth = (token: string) => (token.startsWith('lin_api_') ? token : `Bearer ${token}`);

/** `claude setup-token` makes sk-ant-oat…; everything else bills per token. */
export const claudeRoute = (key: string): 'subscription' | 'api' => (key.startsWith('sk-ant-oat') ? 'subscription' : 'api');

/** Split a form into public and secret fields, checked. Unknown fields are refused, so nothing lands unencrypted by a typo. */
export function splitFields(p: Provider, input: Record<string, unknown>): { public: Fields; secret: Fields } {
  const out = { public: {} as Fields, secret: {} as Fields };
  const known = new Set(p.fields.map((x) => x.name));
  for (const k of Object.keys(input)) if (!known.has(k)) throw new Error(`${p.title} has no field "${k}"`);
  for (const fl of p.fields) {
    const raw = input[fl.name];
    const v = typeof raw === 'string' ? raw.trim().replace(/\r\n/g, '\n') : '';
    if (!v) { if (fl.optional) continue; throw new Error(`${fl.label} is needed`); }
    if (!fl.multiline && /[\n\r\0]/.test(v)) throw new Error(`${fl.label} is one line`);
    if (v.length > 32 * 1024) throw new Error(`${fl.label} is too long`);
    out[fl.secret ? 'secret' : 'public'][fl.name] = fl.multiline ? `${v}\n` : v;
  }
  const bad = p.check?.({ ...out.public, ...out.secret });
  if (bad) throw new Error(`${p.title}: ${bad}`);
  Object.assign(out.public, p.facts?.({ ...out.public, ...out.secret }));
  return out;
}
