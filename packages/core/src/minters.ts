/**
 * Minters for the credential broker (SPEC §9.1.3): aws-sts and github-app.
 * Both are code paths with injectable I/O (a command runner, fetch), so they are tested without a cloud.
 */
import { createSign } from 'node:crypto';
import type { Lease } from '@devops-operator/state';
import type { MintContext, Minted, Minter } from './broker.js';
import { parseDuration } from './watches.js';
import { readOnlyGit } from '@devops-operator/resources';
import { pushGuard } from './cli-creds.js';

export type ExecFn = (argv: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Root secret of aws-sts: `ACCESS_KEY_ID:SECRET` or JSON `{ "accessKeyId", "secretAccessKey" }`. */
export function parseAwsRoot(root: string): { id: string; secret: string } {
  const t = root.trim();
  if (t.startsWith('{')) {
    const j = JSON.parse(t) as { accessKeyId?: string; secretAccessKey?: string };
    if (j.accessKeyId && j.secretAccessKey) return { id: j.accessKeyId, secret: j.secretAccessKey };
  } else {
    const i = t.indexOf(':');
    if (i > 0) return { id: t.slice(0, i), secret: t.slice(i + 1) };
  }
  throw new Error('the aws-sts root must be "ACCESS_KEY_ID:SECRET" or JSON with accessKeyId and secretAccessKey');
}

const sessionName = (task: string) => task.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
const roleName = (arn: string) => arn.split(':role/')[1]!.split('/').pop()!;
const ttlSeconds = (ttl: string | undefined, max = 3600) => Math.min(Math.max(Math.round(parseDuration(ttl ?? '1h') / 1000), 900), max);

/**
 * aws-sts: AssumeRole with the task key as the session name, narrowed by the credential's session policy.
 * Revoke: an inline deny on the role for this session only (`aws:userid` ends with `:<task>`). STS has no per-session
 * revoke; the deny is what AWS documents for it. The deny names the task, so it never touches other sessions.
 */
export function awsSts(exec: ExecFn): Minter {
  const env = (root: string, region?: string) => {
    const k = parseAwsRoot(root);
    return { AWS_ACCESS_KEY_ID: k.id, AWS_SECRET_ACCESS_KEY: k.secret, AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '', ...(region ? { AWS_REGION: region } : {}) };
  };
  return {
    type: 'aws-sts',
    async mint(ctx: MintContext): Promise<Minted> {
      const { spec, task } = ctx;
      if (!spec.roleArn) throw new Error(`${ctx.name}: aws-sts needs roleArn`);
      const seconds = ttlSeconds(spec.ttl);
      const argv = ['aws', 'sts', 'assume-role', '--role-arn', spec.roleArn, '--role-session-name', sessionName(task), '--duration-seconds', String(seconds), '--output', 'json'];
      if (spec.sessionPolicy) argv.push('--policy', spec.sessionPolicy);
      const r = await exec(argv, env(await ctx.root(), spec.region));
      if (r.code !== 0) throw new Error(`assume-role failed: ${r.stderr.trim().slice(0, 300)}`);
      const c = (JSON.parse(r.stdout) as { Credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string; Expiration: string } }).Credentials;
      const expiresAt = Date.parse(c.Expiration);
      return {
        env: { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken, ...(spec.region ? { AWS_REGION: spec.region } : {}) },
        // credential_process output for tools that read a profile
        files: { 'aws/credential_process.json': JSON.stringify({ Version: 1, AccessKeyId: c.AccessKeyId, SecretAccessKey: c.SecretAccessKey, SessionToken: c.SessionToken, Expiration: c.Expiration }) },
        secrets: [c.SecretAccessKey, c.SessionToken],
        expiresAt,
        revoke: { roleArn: spec.roleArn, session: sessionName(task), policyName: `devops-operator-revoke-${sessionName(task)}`, region: spec.region },
      };
    },
    async revoke(l: Lease, _secret, root): Promise<string> {
      const rv = l.revoke as { roleArn: string; session: string; policyName: string; region?: string };
      const doc = JSON.stringify({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Deny', Action: '*', Resource: '*', Condition: { StringLike: { 'aws:userid': `*:${rv.session}` } } }],
      });
      const r = await exec(['aws', 'iam', 'put-role-policy', '--role-name', roleName(rv.roleArn), '--policy-name', rv.policyName, '--policy-document', doc], env(await root(), rv.region));
      if (r.code !== 0) throw new Error(`put-role-policy failed: ${r.stderr.trim().slice(0, 300)}`);
      return `inline deny ${rv.policyName} on ${roleName(rv.roleArn)} for session ${rv.session}`;
    },
  };
}

// ---------------------------------------------------------------- github-app

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** The App JWT (RS256, 9 minutes) that GitHub accepts for /app endpoints. */
export function appJwt(appId: number, pem: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem);
  return `${head}.${body}.${b64url(sig)}`;
}

const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

/**
 * github-app: an installation token for exactly the repositories the credential lists (globs are expanded against
 * the installation's repositories first). Revoke: DELETE /installation/token with the token itself (kept in memory).
 */
export function githubApp(fetchFn: FetchFn, api = 'https://api.github.com'): Minter {
  const call = async (method: string, path: string, auth: string, body?: unknown) => {
    const res = await fetchFn(`${api}${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
    return res.status === 204 ? undefined : res.json();
  };
  return {
    type: 'github-app',
    async mint(ctx: MintContext): Promise<Minted> {
      const { spec } = ctx;
      if (!spec.appId) throw new Error(`${ctx.name}: github-app needs appId`);
      if (!spec.repositories?.length) throw new Error(`${ctx.name}: github-app needs repositories (the token is never for the whole installation)`);
      const jwt = `Bearer ${appJwt(spec.appId, await ctx.root(), ctx.now())}`;
      let inst = spec.installationId;
      if (!inst) {
        const all = (await call('GET', '/app/installations', jwt)) as { id: number }[];
        if (all.length !== 1) throw new Error(`${ctx.name}: the App has ${all.length} installations; set installationId`);
        inst = all[0]!.id;
      }
      let names = spec.repositories.filter((r) => !r.includes('*')).map((r) => r.split('/').pop()!);
      if (spec.repositories.some((r) => r.includes('*'))) {
        // a short-lived listing token, revoked at once, to expand the globs
        const tmp = (await call('POST', `/app/installations/${inst}/access_tokens`, jwt, { permissions: { metadata: 'read' } })) as { token: string };
        try {
          // GitHub gives at most 100 a page: read every page, or a glob misses repositories past the first hundred
          const all: { name: string }[] = [];
          for (let page = 1; page <= 50; page++) {
            const r = (await call('GET', `/installation/repositories?per_page=100${page > 1 ? `&page=${page}` : ''}`, `token ${tmp.token}`)) as { total_count?: number; repositories: { name: string }[] };
            all.push(...r.repositories);
            if (r.repositories.length < 100 || all.length >= (r.total_count ?? 0)) break;
          }
          const res = spec.repositories.filter((r) => r.includes('*')).map((r) => glob(r.split('/').pop()!));
          names = [...new Set([...names, ...all.map((r) => r.name).filter((n) => res.some((re) => re.test(n)))])];
        } finally {
          await call('DELETE', '/installation/token', `token ${tmp.token}`).catch(() => undefined);
        }
      }
      if (!names.length) throw new Error(`${ctx.name}: no installation repository matches ${spec.repositories.join(', ')}`);
      const t = (await call('POST', `/app/installations/${inst}/access_tokens`, jwt, { repositories: names.sort() })) as { token: string; expires_at: string };
      return {
        env: { GH_TOKEN: t.token, GITHUB_TOKEN: t.token, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: 'store --file=~/.dop/git/credentials' },
        files: { 'git/credentials': `https://x-access-token:${t.token}@github.com\n` },
        secrets: [t.token],
        expiresAt: Date.parse(t.expires_at),
        revoke: { installation: inst, repositories: names },
        revokeSecret: t.token,
      };
    },
    async revoke(_l: Lease, token): Promise<string> {
      if (!token) throw new Error('the token is gone (restart); it expires within the hour');
      await call('DELETE', '/installation/token', `token ${token}`);
      return 'installation token deleted';
    },
  };
}

// ---------------------------------------------------------------- git hosts: GitHub (token), Bitbucket, any other

/** Git reads `git/credentials` for this host only. Several git credentials of one agent are merged in the grant. */
function gitAccess(host: string, username: string, password: string, spec?: MintContext['spec']): { env: Record<string, string>; files: Record<string, string> } {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `credential.https://${host}.helper`, GIT_CONFIG_VALUE_0: 'store --file=~/.dop/git/credentials', GIT_TERMINAL_PROMPT: '0' };
  // a credential by reference (docs/cli-credentials.md) is read-only in git until a person lists repositories to push to
  if (spec && readOnlyGit(spec.source)) {
    let n = 1;
    for (const [k, v] of pushGuard(host, spec.writeRepositories ?? [])) { env[`GIT_CONFIG_KEY_${n}`] = k; env[`GIT_CONFIG_VALUE_${n}`] = v; n++; }
    env.GIT_CONFIG_COUNT = String(n);
  }
  return { env, files: { 'git/credentials': `https://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}\n` } };
}

/** A token a person made cannot be narrowed or revoked by us: it leaves the worker with the task. */
const STATIC_NOTE = 'the worker and its copy are gone; a token made by a person stays valid until they revoke it';
const staticLease = (ctx: MintContext) => ctx.now() + ttlSeconds(ctx.spec.ttl, 12 * 3600) * 1000;

/** github-token: a personal access token for git and gh. Prefer github-app: one hour, only the listed repositories. */
export function githubToken(): Minter {
  return {
    type: 'github-token',
    async mint(ctx) {
      const token = (await ctx.root()).trim();
      const g = gitAccess('github.com', 'x-access-token', token, ctx.spec);
      return { env: { ...g.env, GH_TOKEN: token, GITHUB_TOKEN: token }, files: g.files, secrets: [token], expiresAt: staticLease(ctx) };
    },
    async revoke() { return STATIC_NOTE; },
  };
}

/**
 * Root of bitbucket-token: JSON `{ "email"?, "token" }` (an Atlassian API token), JSON `{ "username", "token" }` (an
 * app password, as git's credential helper keeps it), or the bare repository / workspace access token.
 */
export function parseBitbucketRoot(root: string): { email?: string; username?: string; token: string } {
  const t = root.trim();
  if (!t.startsWith('{')) return { token: t };
  const j = JSON.parse(t) as { email?: string; username?: string; token?: string };
  if (!j.token) throw new Error('the bitbucket-token root needs a token');
  return { token: j.token, ...(j.email ? { email: j.email } : {}), ...(j.username && !j.email ? { username: j.username } : {}) };
}

const curlQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** bitbucket-token: git over HTTPS, and a curl config that the toolbox's `bb` reads, so the token is never an argument. */
export function bitbucketToken(): Minter {
  return {
    type: 'bitbucket-token',
    async mint(ctx) {
      const { email, username, token } = parseBitbucketRoot(await ctx.root());
      const g = gitAccess('bitbucket.org', email ? 'x-bitbucket-api-token-auth' : username ?? 'x-token-auth', token, ctx.spec);
      const user = email ?? username;
      const curl = user ? `user = ${curlQuote(`${user}:${token}`)}\n` : `header = ${curlQuote(`Authorization: Bearer ${token}`)}\n`;
      return {
        env: g.env, files: { ...g.files, 'bitbucket/curlrc': curl },
        secrets: [token, encodeURIComponent(token), ...(user ? [Buffer.from(`${user}:${token}`).toString('base64')] : [])], expiresAt: staticLease(ctx),
      };
    },
    async revoke() { return STATIC_NOTE; },
  };
}

/** git-https: user name and token for one Git host (GitLab, Gitea, your own). Root: JSON `{ host, username, token }`. */
export function gitHttps(): Minter {
  return {
    type: 'git-https',
    async mint(ctx) {
      let j: { host?: string; username?: string; token?: string };
      try { j = JSON.parse(await ctx.root()) as typeof j; } catch { throw new Error(`${ctx.name}: the git-https root is JSON with host, username and token`); }
      if (!j.host || !j.username || !j.token || !/^[A-Za-z0-9.-]+(:\d+)?$/.test(j.host)) throw new Error(`${ctx.name}: the git-https root needs host, username and token`);
      return { ...gitAccess(j.host, j.username, j.token, ctx.spec), secrets: [j.token, encodeURIComponent(j.token)], expiresAt: staticLease(ctx) };
    },
    async revoke() { return STATIC_NOTE; },
  };
}

/** Add one credential's env and files to a grant: git settings of several hosts are kept side by side, not overwritten. */
export function mergeGrant(into: { env: Record<string, string>; files: Record<string, string> }, env: Record<string, string>, files: Record<string, string>): void {
  const { GIT_CONFIG_COUNT: count, ...rest } = env;
  const base = Number(into.env.GIT_CONFIG_COUNT ?? 0);
  for (const [k, v] of Object.entries(rest)) {
    const m = /^(GIT_CONFIG_(?:KEY|VALUE)_)(\d+)$/.exec(k);
    into.env[m ? `${m[1]}${base + Number(m[2])}` : k] = v;
  }
  if (count) into.env.GIT_CONFIG_COUNT = String(base + Number(count));
  for (const [k, v] of Object.entries(files)) into.files[k] = k === 'git/credentials' ? (into.files[k] ?? '') + v : v;
}
