/**
 * The real execution path (SPEC §4, §9.1.2): credentials through the host keyring bridge and the broker, commands in a
 * worker container per task, the worker's traffic through the egress proxy in core. Without these, commands of R steps
 * run on the core host with no credentials (development and dry-run only), and doctor says so.
 */
import { existsSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Broker, EgressProxy, WorkerPool } from '@devops-operator/core';
import type { Catalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import type { Io } from './commands.js';

export const TOOLBOX_DEFAULT = 'ghcr.io/aivandrago/devops-operator-toolbox:latest';

export const EXECUTION_HELP = `  --keyring <socket>          the host keyring bridge (default: its own default path; env DOP_KEYRING)
  --docker <socket|url>       Docker for worker containers, best the docker-proxy socket (env DOP_DOCKER)
  --toolbox <image>           the workers' image, pin it by digest (env DOP_TOOLBOX; default ${TOOLBOX_DEFAULT})
  --worker-network <name>     the workers' Docker network, internal, with core on it (env DOP_WORKER_NETWORK; default none)
  --egress <host:port>        run the egress proxy in core on this address (env DOP_EGRESS)
  --egress-url <url>          the proxy as workers reach it, e.g. http://core:3128 (env DOP_EGRESS_URL)`;

/** Where the bridge listens when nobody says: the same rule as the bridge's own default (keyring/main.go). */
export function defaultKeyringSocket(env: NodeJS.ProcessEnv = process.env): string {
  const run = env.XDG_RUNTIME_DIR || join(tmpdir(), `devops-operator-${process.getuid?.() ?? 0}`);
  return join(run, 'devops-operator', 'keyring.sock');
}

export interface ExecutionConfig {
  keyring: string;
  /** Said explicitly (flag or env), so a missing socket is an error, not a quiet fallback. */
  keyringExplicit: boolean;
  docker?: string;
  toolbox: string;
  network: string;
  egress?: { listen: { host: string; port: number }; url: string };
}

export function executionConfig(f: Record<string, string>, env: NodeJS.ProcessEnv = process.env): ExecutionConfig | string {
  const keyringExplicit = !!(f.keyring || env.DOP_KEYRING);
  const keyring = f.keyring || env.DOP_KEYRING || defaultKeyringSocket(env);
  const docker = f.docker || env.DOP_DOCKER || undefined;
  const toolbox = f.toolbox || env.DOP_TOOLBOX || TOOLBOX_DEFAULT;
  const network = f['worker-network'] || env.DOP_WORKER_NETWORK || 'none';
  const listen = f.egress || env.DOP_EGRESS || undefined;
  const url = f['egress-url'] || env.DOP_EGRESS_URL || undefined;
  if (!!listen !== !!url) return '--egress and --egress-url go together: where the proxy listens, and how workers reach it';
  let egress: ExecutionConfig['egress'];
  if (listen && url) {
    const m = /^(.*):(\d+)$/.exec(listen);
    if (!m) return `--egress is host:port, not "${listen}"`;
    try { new URL(url); } catch { return `--egress-url is a URL, not "${url}"`; }
    egress = { listen: { host: m[1] || '0.0.0.0', port: Number(m[2]) }, url };
  }
  if (egress && !docker) return '--egress is for workers: give --docker too';
  return { keyring, keyringExplicit, ...(docker ? { docker } : {}), toolbox, network, ...(egress ? { egress } : {}) };
}

export interface Execution {
  broker?: Broker;
  workers?: WorkerPool;
  egress?: EgressProxy;
  /** One line per part, for the start banner and doctor. */
  summary: string[];
  /** Late binding: the operator exists after the broker and the workers. */
  onEgressDenied?: (d: { task?: string; workspace?: string; host: string; port: number; why: string }) => void;
  close(): Promise<void>;
}

export async function execution(cfg: ExecutionConfig, o: { workspace: string; store: StateStore; catalogue: Catalogue }, io: Io): Promise<Execution | undefined> {
  const core = await import('@devops-operator/core');
  const x: Execution = { summary: [], close: async () => undefined };
  const servers: http.Server[] = [];

  if (existsSync(cfg.keyring)) {
    const redact = core.makeRedactor();
    x.broker = new core.Broker({
      store: o.store, catalogue: o.catalogue, workspace: o.workspace, redact,
      keyring: new core.SocketKeyring(cfg.keyring),
      minters: [
        core.githubApp((url, init) => fetch(url, init)),
        core.awsSts(async (argv, env) => {
          const r = await core.runArgv(argv, { redact, env });
          return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
        }),
      ],
    });
    x.summary.push(`credentials: through the keyring bridge at ${cfg.keyring}`);
  } else if (cfg.keyringExplicit) {
    io.err(`no keyring bridge at ${cfg.keyring}: start devops-operator-keyring on the host (see keyring/README.md)`);
    return undefined;
  } else x.summary.push('credentials: none (no keyring bridge): steps that need a credential stop');

  if (cfg.docker) {
    const docker = cfg.docker.startsWith('http') ? new core.DockerApi({ url: cfg.docker }) : new core.DockerApi({ socketPath: cfg.docker.replace(/^unix:\/\//, '') });
    if (cfg.egress) {
      x.egress = new core.EgressProxy({ onDenied: (d) => x.onEgressDenied?.(d) });
      servers.push(await x.egress.listen(cfg.egress.listen));
      x.summary.push(`egress: proxy on ${cfg.egress.listen.host}:${cfg.egress.listen.port}, workers use ${cfg.egress.url}`);
    } else x.summary.push('egress: none: workers reach nothing outside');
    x.workers = new core.WorkerPool({
      docker, workspace: o.workspace, image: cfg.toolbox, network: cfg.network,
      ...(x.egress && cfg.egress ? { egress: { proxy: x.egress, url: cfg.egress.url } } : {}),
    });
    x.summary.push(`workers: ${cfg.toolbox} on network ${cfg.network}, through ${cfg.docker}`);
  } else x.summary.push('workers: none: commands run on this host, with no credentials (dry-run and development only)');

  x.close = async () => { await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))); };
  return x;
}
