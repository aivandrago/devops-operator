/**
 * The host helper (docs/discover.md): the one process that sees the person's own config files, mounted read-only.
 *
 * - `scan` and `memory`: discover.ts over the mounted files; names only, and memory pieces after the secret scan.
 * - `resolve`: a host-config Credential at use time. It runs the CLI's own helper against the person's config, never
 *   anything else: `aws configure export-credentials`, `gcloud auth print-access-token`, `gh auth token`,
 *   `kubectl config view --minify --flatten`, or reads the named keys of ~/.claude.json or a project's .mcp.json. The
 *   result goes back to the broker for one step; nothing is written to dop's state, and the broker redacts it.
 *
 * On a laptop it runs as its own container (images/host-helper: the toolbox CLIs and Node), as the person's own user,
 * with the mounts of `up --discover` and a unix socket core reaches; core itself never mounts the person's files.
 * When core runs from source on the machine itself (docs/run-on-macos.md), `LocalHostHelper` runs in core.
 */
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Credential, HostConfigRef, SourceRef } from '@devops-operator/resources';
import { SourceGoneError, SourceUnreachableError, cliExec, homeOwnerProblem, scanCliSignIns, sourceSecret, type CliExec, type CliScan } from './cli-creds.js';
import type { MintContext, Minted, Minter } from './broker.js';
import { claudeMemory, claudeProjects, scanHost, seen, type Discovery, type HostLayout, type MemoryCandidate, type MemorySkip } from './discover.js';
import { McpListCache, runMcpList } from './discover-claude.js';
import type { ExecFn } from './minters.js';

export interface Resolved {
  env: Record<string, string>;
  files: Record<string, string>;
  /** Every value in env and files, for the redactor. */
  secrets: string[];
  expiresAt: number;
}

export interface HostHelper {
  scan(): Promise<Discovery>;
  memory(): Promise<{ candidates: MemoryCandidate[]; skipped: MemorySkip[] }>;
  resolve(ref: HostConfigRef): Promise<Resolved>;
  /** Ask the person's CLIs who they are signed in as (cli-creds.ts): metadata only; `skip`: sources denied before. */
  cliScan(o?: { skip?: string[] }): Promise<CliScan>;
  /** The value of a Credential's reference source (`cli`, `git-credential`, `netrc`), for one use. */
  secret(source: SourceRef, type: Credential['spec']['type']): Promise<{ value: string; expiresAt?: number }>;
  /** Who answers: the user the helper runs as, and (a person's helper) how many sign-ins they shared. */
  hello?(): Promise<HelperHello>;
}
export interface HelperHello { user: string; uid?: number; person?: boolean; shared?: number }

export class HostHelperError extends Error {
  constructor(readonly code: 'refused' | 'failed' | 'unavailable', message: string) { super(message); this.name = 'HostHelperError'; }
}

const MIN = 60_000;
/** Values a helper prints: trimmed, one line where one is expected. */
const line = (s: string) => s.trim().split(/\r?\n/)[0]!.trim();

export class LocalHostHelper implements HostHelper {
  constructor(private readonly o: {
    layout: HostLayout; exec: ExecFn; now?: () => number; tmp?: string; /** the CLI calls of cliScan and secret */ cli?: CliExec; /** their PATH (DOP_HOST_PATH) */ path?: string; cliTimeoutMs?: number;
    /** The uid this process runs as (tests simulate another one); `owner`: see homeOwnerProblem (strict in core, root in the helper container). */
    uid?: number; owner?: 'strict' | 'root';
    /** Ask `claude mcp list` too (claude.ai connectors, plugin servers), as this user, cached (discover-claude.ts). */
    claudeList?: boolean; claudeTimeoutMs?: number;
  }) {
    if (o.claudeList) {
      this.mcpList = new McpListCache(async () => {
        // this user's own home only, like every CLI call here; no answer is no list (the files still count)
        if (homeOwnerProblem(this.o.layout, { ...(this.o.uid !== undefined ? { uid: this.o.uid } : {}), mode: this.o.owner ?? 'strict' })) return { at: this.now(), entries: [], problem: 'claude mcp list: not this user\'s home folder' };
        const l = this.o.layout;
        const pass = Object.fromEntries(['USER', 'LOGNAME', 'CLAUDE_CONFIG_DIR'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
        return runMcpList({ exec: this.o.cli ?? cliExec, home: seen(l, l.home), path: this.cliPath(), timeoutMs: this.o.claudeTimeoutMs ?? 45_000, now: () => this.now(), ...(this.o.tmp ? { tmp: this.o.tmp } : {}), env: l.root ? {} : pass });
      }, 10 * 60_000, () => this.now());
    }
  }
  private readonly mcpList?: McpListCache;
  private cliPath(): string { return this.o.path ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'; }
  /** Sign-ins are only read from this user's own home folder: never another user's, not even as root. */
  private ownHome(): void {
    const why = homeOwnerProblem(this.o.layout, { ...(this.o.uid !== undefined ? { uid: this.o.uid } : {}), mode: this.o.owner ?? 'strict' });
    if (why) throw new HostHelperError('refused', why);
  }

  async hello(): Promise<HelperHello> {
    const uid = this.o.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
    let user = process.env.USER ?? '';
    try { user = userInfo().username || user; } catch { /* an arbitrary uid */ }
    return { user: user || `uid ${uid ?? '?'}`, ...(uid !== undefined ? { uid } : {}) };
  }

  async cliScan(o: { skip?: string[] } = {}): Promise<CliScan> {
    this.ownHome();
    return scanCliSignIns({ layout: this.o.layout, exec: this.o.cli ?? cliExec, path: this.cliPath(), timeoutMs: this.o.cliTimeoutMs ?? 10_000, skip: o.skip ?? [], now: this.now() });
  }

  async secret(source: SourceRef, type: Credential['spec']['type']): Promise<{ value: string; expiresAt?: number }> {
    this.ownHome();
    try {
      return await sourceSecret(source, type, { layout: this.o.layout, exec: this.o.cli ?? cliExec, path: this.cliPath(), timeoutMs: this.o.cliTimeoutMs ?? 20_000 });
    } catch (e) {
      if (e instanceof SourceGoneError) throw new HostHelperError('failed', e.message);
      if (e instanceof SourceUnreachableError) throw new HostHelperError('unavailable', e.message);
      throw e;
    }
  }
  private now(): number { return (this.o.now ?? Date.now)(); }
  private abs(rel: string): string { return seen(this.o.layout, join(this.o.layout.home, rel)); }

  async scan(): Promise<Discovery> {
    const mcpList = this.mcpList ? await this.mcpList.get() : undefined;
    return scanHost(this.o.layout, this.now(), mcpList ? { mcpList } : {});
  }
  async memory() { return claudeMemory(this.o.layout); }

  /** The environment of a helper call: HOME and the config paths of the person's files, nothing of core's own. */
  private env(extra: Record<string, string> = {}): Record<string, string> {
    return { HOME: seen(this.o.layout, this.o.layout.home), PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', ...extra };
  }

  private async run(argv: string[], env: Record<string, string>, what: string): Promise<string> {
    let r: Awaited<ReturnType<ExecFn>>;
    try { r = await this.o.exec(argv, env); } catch (e) { throw new HostHelperError('unavailable', `${argv[0]} is not available here (${(e as Error).message.slice(0, 120)}): the host helper image has the CLIs`); }
    if (r.code !== 0) {
      // the CLI's own words, cut; it prints no secret on a failure, and the broker redacts anyway
      const why = r.stderr.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
      throw new HostHelperError('failed', `${what}: ${why || `exit ${r.code}`}${/sso|token.*expired|login/i.test(why) ? ' (sign in again on your machine, then try again)' : ''}`);
    }
    return r.stdout;
  }

  async resolve(ref: HostConfigRef): Promise<Resolved> {
    const now = this.now();
    switch (ref.tool) {
      case 'aws': {
        if (!ref.profile) throw new HostHelperError('refused', 'aws: no profile');
        const out = await this.run(['aws', 'configure', 'export-credentials', '--profile', ref.profile, '--format', 'process'], this.env({
          AWS_CONFIG_FILE: this.abs('.aws/config'), AWS_SHARED_CREDENTIALS_FILE: this.abs('.aws/credentials'), AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '' }), `aws profile ${ref.profile}`);
        let j: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string };
        try { j = JSON.parse(out); } catch { throw new HostHelperError('failed', 'aws: export-credentials did not answer JSON'); }
        if (!j.AccessKeyId || !j.SecretAccessKey) throw new HostHelperError('failed', `aws profile ${ref.profile}: no credentials`);
        const exp = j.Expiration ? Date.parse(j.Expiration) : NaN;
        const env: Record<string, string> = { AWS_ACCESS_KEY_ID: j.AccessKeyId, AWS_SECRET_ACCESS_KEY: j.SecretAccessKey, ...(j.SessionToken ? { AWS_SESSION_TOKEN: j.SessionToken } : {}) };
        return { env, files: {}, secrets: [j.SecretAccessKey, ...(j.SessionToken ? [j.SessionToken] : [])], expiresAt: Number.isFinite(exp) ? Math.min(exp, now + 60 * MIN) : now + 15 * MIN };
      }
      case 'gcloud': {
        // gcloud writes its token cache and logs: it gets a copy of the config folder in a temporary folder of its own,
        // removed right after; the person's folder stays read-only and untouched
        const tmp = mkdtempSync(join(this.o.tmp ?? tmpdir(), 'dop-gcloud-'));
        try {
          cpSync(this.abs('.config/gcloud'), join(tmp, 'gcloud'), { recursive: true, filter: (src) => !/\/logs(\/|$)/.test(src) });
          const argv = ['gcloud', 'auth', 'print-access-token', ...(ref.account ? [ref.account] : []), ...(ref.configuration ? ['--configuration', ref.configuration] : []), '--quiet'];
          const tok = line(await this.run(argv, this.env({ CLOUDSDK_CONFIG: join(tmp, 'gcloud'), CLOUDSDK_CORE_DISABLE_PROMPTS: '1' }), `gcloud ${ref.configuration ?? ref.account ?? 'active configuration'}`));
          if (!tok) throw new HostHelperError('failed', 'gcloud printed no token');
          return { env: { CLOUDSDK_AUTH_ACCESS_TOKEN: tok, GOOGLE_OAUTH_ACCESS_TOKEN: tok }, files: {}, secrets: [tok], expiresAt: now + 45 * MIN };
        } finally { rmSync(tmp, { recursive: true, force: true }); }
      }
      case 'gh': {
        const host = ref.host ?? 'github.com';
        const tok = line(await this.run(['gh', 'auth', 'token', '--hostname', host, ...(ref.account ? ['--user', ref.account] : [])], this.env({ GH_CONFIG_DIR: this.abs('.config/gh'), GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' }), `gh ${host}`));
        if (!tok) throw new HostHelperError('failed', `gh ${host}: no token (signed in with the keychain? sign in inside dop once)`);
        return { env: host === 'github.com' ? { GH_TOKEN: tok } : { GH_ENTERPRISE_TOKEN: tok, GH_HOST: host }, files: {}, secrets: [tok], expiresAt: now + 60 * MIN };
      }
      case 'kubectl': {
        if (!ref.context) throw new HostHelperError('refused', 'kubectl: no context');
        const cfg = await this.run(['kubectl', 'config', 'view', '--minify', '--flatten', '--context', ref.context], this.env({ KUBECONFIG: this.abs('.kube/config') }), `kube context ${ref.context}`);
        const secrets = [...cfg.matchAll(/^\s*(?:token|client-key-data|client-certificate-data|password):\s*(\S+)/gm)].map((m) => m[1]!);
        return { env: { KUBECONFIG: '~/.dop/kube/config' }, files: { 'kube/config': cfg }, secrets: [cfg, ...secrets], expiresAt: now + 15 * MIN };
      }
      case 'file': {
        const abs = this.allowedFile(ref.file ?? '');
        let j: unknown;
        try { j = JSON.parse(readFileSync(seen(this.o.layout, abs), 'utf8')); } catch { throw new HostHelperError('failed', `${ref.file}: not readable as JSON`); }
        const env: Record<string, string> = {};
        for (const [k, path] of Object.entries(ref.values ?? {})) {
          let v: unknown = j;
          for (const p of path) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[p] : undefined;
          if (typeof v !== 'string' || !v) throw new HostHelperError('failed', `${ref.file}: ${path.join(' → ')} is not there any more (re-run discover)`);
          env[k] = v;
        }
        return { env, files: {}, secrets: Object.values(env).filter((v) => v.length >= 6), expiresAt: now + 15 * MIN };
      }
      default: throw new HostHelperError('refused', `unknown tool ${(ref as { tool: string }).tool}`);
    }
  }

  /** Only ~/.claude.json and the .mcp.json of a project Claude Code knows: never any other file of the machine. */
  private allowedFile(f: string): string {
    const l = this.o.layout;
    const abs = f.startsWith('~/') ? join(l.home, f.slice(2)) : f;
    if (abs === join(l.home, '.claude.json')) return abs;
    if (abs.endsWith('/.mcp.json') && claudeProjects(l).some((p) => join(p, '.mcp.json') === abs)) return abs;
    throw new HostHelperError('refused', `${f}: only ~/.claude.json and a project's .mcp.json are read`);
  }
}

// ---------------------------------------------------------------- over a unix socket

const MAX_BODY = 4 * 1024 * 1024;
function call(socketPath: string, path: string, body: unknown, timeoutMs: number, offline?: (code: string) => string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = http.request({ socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => { n += c.length; if (n > MAX_BODY) req.destroy(new Error('answer too large')); else chunks.push(c); });
      res.on('end', () => {
        let j: { error?: string; code?: HostHelperError['code'] } & Record<string, unknown>;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new HostHelperError('unavailable', 'the host helper answered no JSON')); }
        if (res.statusCode !== 200) return reject(new HostHelperError(j.code ?? 'failed', String(j.error ?? `host helper: ${res.statusCode}`)));
        resolve(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => { const code = (e as NodeJS.ErrnoException).code ?? e.message; reject(new HostHelperError('unavailable', offline ? offline(code) : `the host helper is not reachable (${code}): is it running? (up --discover)`)); });
    req.end(data);
  });
}

export class SocketHostHelper implements HostHelper {
  /** `offline`: the words when nothing answers on the socket (a person's helper: "helper offline"). */
  constructor(readonly socketPath: string, private readonly timeoutMs = 60_000, private readonly offline?: (code: string) => string) {}
  private call(path: string, body: unknown, ms = this.timeoutMs) { return call(this.socketPath, path, body, ms, this.offline); }
  async scan(): Promise<Discovery> { return await this.call('/scan', {}) as Discovery; }
  async memory() { return await this.call('/memory', {}) as { candidates: MemoryCandidate[]; skipped: MemorySkip[] }; }
  async resolve(ref: HostConfigRef): Promise<Resolved> { return await this.call('/resolve', { ref }) as Resolved; }
  async cliScan(o: { skip?: string[] } = {}): Promise<CliScan> { return await this.call('/cli-scan', { skip: o.skip ?? [] }, this.timeoutMs * 3) as CliScan; }
  async secret(source: SourceRef, type: Credential['spec']['type']): Promise<{ value: string; expiresAt?: number }> { return await this.call('/secret', { source, type }) as { value: string; expiresAt?: number }; }
  async hello(): Promise<HelperHello> { return await this.call('/hello', {}, 5_000) as HelperHello; }
}

/** A person's helper (`dop helper`), as core reaches it: its socket, and "helper offline" when nothing answers. */
export function personHelperClient(socketPath: string): SocketHostHelper {
  return new SocketHostHelper(socketPath, 30_000, (code) => `helper offline (${code}): the dop helper of the person who connected this sign-in does not run; it is unavailable until they start it again (dop helper, or dop helper --install)`);
}

/** The helper's server: five calls, JSON in and out; errors carry the CLI's words, never a value. It logs nothing of a body. */
export function hostHelperServer(h: HostHelper, log: (s: string) => void = () => undefined): http.Server {
  return http.createServer((req, res) => {
    const send = (status: number, body: unknown) => { const t = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(t); };
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > 64 * 1024) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      let b: { ref?: HostConfigRef; skip?: unknown; source?: SourceRef; type?: Credential['spec']['type'] };
      try { b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return send(400, { error: 'JSON body' }); }
      const at = Date.now();
      const done = (what: string, p: Promise<unknown>) => p.then((v) => { log(`${what}: ok in ${Date.now() - at} ms`); send(200, v); }, (e: unknown) => {
        const err = e instanceof HostHelperError ? e : new HostHelperError('failed', (e as Error).message);
        log(`${what}: ${err.code}`);
        send(err.code === 'refused' ? 403 : err.code === 'unavailable' ? 503 : 502, { error: err.message, code: err.code });
      });
      if (req.url === '/scan') return done('scan', h.scan());
      if (req.url === '/memory') return done('memory', h.memory());
      if (req.url === '/resolve' && b.ref && typeof b.ref === 'object') return done(`resolve ${String(b.ref.tool)}`, h.resolve(b.ref));
      if (req.url === '/cli-scan') return done('cli-scan', h.cliScan({ skip: Array.isArray(b.skip) ? b.skip.filter((x): x is string => typeof x === 'string').slice(0, 100) : [] }));
      if (req.url === '/hello') return h.hello ? done('hello', h.hello()) : send(404, { error: 'no hello here' });
      if (req.url === '/secret' && b.source && typeof b.source === 'object' && typeof b.type === 'string') return done(`secret ${b.source.cli ?? (b.source['git-credential'] ? 'git-credential' : b.source.netrc ? 'netrc' : '?')}`, h.secret(b.source, b.type));
      send(404, { error: 'scan, memory, resolve, cli-scan or secret' });
    });
  });
}

/** The broker's minter of host-config credentials: the helper resolves the reference, for this step only. */
export function hostConfigMinter(helper: () => HostHelper | undefined): Minter {
  return {
    type: 'host-config',
    async mint(ctx: MintContext): Promise<Minted> {
      const ref = ctx.spec.fromHostConfig;
      if (!ref) throw new Error(`${ctx.name}: a host-config credential needs fromHostConfig`);
      const h = helper();
      if (!h) throw new HostHelperError('unavailable', `${ctx.name}: no host helper runs here (start dop with up --discover, or DOP_HOST_HELPER)`);
      const r = await h.resolve(ref);
      return { env: { ...r.env, ...(ctx.spec.region && ref.tool === 'aws' ? { AWS_REGION: ctx.spec.region } : {}) }, files: r.files, secrets: r.secrets, expiresAt: r.expiresAt };
    },
  };
}

/** The Authorization header of an mcp-http server from a host-config reference: its AUTHORIZATION value, else its one value as a bearer token. */
export function hostHeader(helper: () => HostHelper | undefined): (ref: HostConfigRef) => Promise<string> {
  return async (ref) => {
    const h = helper();
    if (!h) throw new HostHelperError('unavailable', 'no host helper runs here (start dop with up --discover, or DOP_HOST_HELPER)');
    const r = await h.resolve(ref);
    const v = r.env.AUTHORIZATION ?? (Object.keys(r.env).length === 1 ? Object.values(r.env)[0] : undefined) ?? r.env.GH_TOKEN ?? r.env.CLOUDSDK_AUTH_ACCESS_TOKEN;
    if (!v) throw new HostHelperError('failed', 'the reference gives no single value to send as the Authorization header');
    return /^(Bearer|Basic|token)\s+/i.test(v) ? v : `Bearer ${v}`;
  };
}

/**
 * A command of the helper, run without a shell and without redaction (its stdout IS the credential, returned to the
 * broker, which redacts it from everything after). Only the fixed argv lists of LocalHostHelper.resolve come here.
 */
export const helperExec: ExecFn = (argv, env) => new Promise((resolve) => {
  execFile(argv[0]!, argv.slice(1), { env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 127) : 0;
    if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ code: 127, stdout: '', stderr: `${argv[0]}: not installed here` });
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

/**
 * The host helper this server uses, from DOP_HOST_HELPER: a unix socket (unix:///run/dop-host/helper.sock, or its
 * path), or `local` (in this process, the files at DOP_HOST_ROOT + DOP_HOST_HOME: core runs on the machine itself, or
 * a test with a fake home). Unset: none, and discover says how to start one.
 */
export function hostHelperFromEnv(env: NodeJS.ProcessEnv = process.env, exec: ExecFn = helperExec): HostHelper | undefined {
  const v = env.DOP_HOST_HELPER?.trim();
  if (!v || v === 'off') return undefined;
  // core on the person's machine (dop local up --native): Claude Code is asked too, unless DOP_CLAUDE_MCP_LIST=off
  if (v === 'local') return new LocalHostHelper({ layout: { root: env.DOP_HOST_ROOT ?? '', home: env.DOP_HOST_HOME ?? env.HOME ?? '/' }, exec, ...(env.DOP_HOST_PATH ? { path: env.DOP_HOST_PATH } : {}), claudeList: env.DOP_CLAUDE_MCP_LIST !== 'off' });
  return new SocketHostHelper(v.replace(/^unix:\/\//, ''));
}

/** The helper of a person (`dop helper`) that core asks for their sign-ins, from DOP_PERSON_HELPER (unix://<path>, or the path). */
export function personHelperFromEnv(env: NodeJS.ProcessEnv = process.env): SocketHostHelper | undefined {
  const v = env.DOP_PERSON_HELPER?.trim();
  if (!v || v === 'off') return undefined;
  return personHelperClient(v.replace(/^unix:\/\//, ''));
}
