/**
 * `dop server poller`: the pollers of core in a process (a pod, a compose service) of their own (SPEC §11.1.1).
 * `dop server receiver`: the Alertmanager webhook on its own address, forwarded to core.
 * Neither opens a database: core stays the only writer, and keeps every decision.
 */
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Io } from './commands.js';
import { parse } from './task.js';

/** The version a Node poller or receiver sends in its heartbeat: `node-<dop version>`, beside the Go pollers' `go-<version>`. */
export const nodeVersion = (v: string): string => `node-${v}`;

export const POLLER_HELP = `dop server poller: run core's pollers in a process of their own (DOP_POLLERS=external on core)

usage:
  poller --core <url> --token-file <file> [--group intakes|sources|checks|all] [--only <id,…>] [--pod <name>] [--ws <profile>]

  --core        core's internal API, e.g. http://core:8771 (serve --internal-listen), or its one address
  --token-file  a poller token: core's DOP_POLLER_TOKEN_FILE, or one from "api token add-poller <name>"
  --group       which pollers: intakes (Jira, Linear, Gitea tickets and comments), sources (Alertmanager reads and
                the operators in the cluster), checks (the looks of the waits: CI checks, ticket status, HTTP, DNS),
                or all (default); several with commas
  --only        only these pollers, by their id on the Pollers page (intake:jira:platform, source:alerts, watch:http…)
  --pod         the name shown on the Pollers page (default: HOSTNAME, the pod's name)
  --ws          the profile, when core serves several on one address

It asks core for its assignment with a heartbeat (every 15 s), reads those services and pushes what it read to core.
With DOP_POLLER_EGRESS=proxy on core, every call goes through core's egress proxy, to the hosts of its assignment only.
Credential checks, the state of the waits, Slack, the flow scan and credential delivery stay in core.

DOP_POLLERS_CLUSTER=on (with DOP_STORE_CLUSTER, the store cluster's addresses, and DOP_KURWA_ADDON): before a poller
runs, this process takes its lease in the store cluster and marks its period once, and pushes only while it holds the
lease. The cluster away: core decides alone, as without it.`;

export const RECEIVER_HELP = `dop server receiver: the Alertmanager webhook on an address of its own

usage:
  receiver --core <url> --token-file <file> [--listen 0.0.0.0:8772] [--rate <n/s>] [--burst <n>]
           [--rate-all <n/s>] [--burst-all <n>] [--max-body <bytes>] [--pod <name>]

  --rate, --burst          webhooks a second for one source, and at once (default 1 and 60)
  --rate-all, --burst-all  for all sources together (default 20 and 200)
  --max-body               the largest body taken (default and at most 1048576)
  --pod                    the name core shows on Health (default: HOSTNAME, the pod's name)
  Over a limit: 429 with Retry-After. It keeps nothing: run two replicas behind one Service if you like.
  A heartbeat every 15 s tells core it is there (Health). Core refusing its token ends the receiver (exit 1).

Takes only POST /api/sources/<name>/alertmanager (the source's own token, as on core) and forwards it to core's
internal API with a poller token that has the receiver role (api token add-poller <name> --receiver, or core's
DOP_POLLER_TOKEN_FILE). Nothing else is served there: no dashboard, no sign-in.`;

/**
 * The store cluster's client for the pollers (DOP_POLLERS_CLUSTER=on), or undefined: off, or it cannot be opened (then
 * the pollers run as without it, and say so). Names carry the profile's prefix as core's mirror has them.
 */
export async function pollerCluster(io: Io, ws: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<{ client: import('@devops-operator/core').PollerCluster; ns: string } | undefined> {
  if ((env.DOP_POLLERS_CLUSTER ?? 'off') !== 'on') return undefined;
  try {
    const st = await import('@devops-operator/state');
    const cfg = st.clusterConfig(env);
    const { createRequire } = await import('node:module');
    const mod = createRequire(import.meta.url)(st.clusterClientPath(env)) as { open(o: Record<string, unknown>): Promise<import('@devops-operator/core').PollerCluster>; clusterFeatures?: string[] };
    if ((cfg.tls && !(mod.clusterFeatures ?? []).includes('tls')) || (cfg.token && !(mod.clusterFeatures ?? []).includes('token'))) throw new Error('this store module\'s cluster client has no TLS or token: TLS or a token was asked for');
    const client = await mod.open({ cluster: cfg.addrs, timeoutMs: Math.min(cfg.timeoutMs, 2000), retryMs: cfg.timeoutMs, ...(cfg.tls ? { tls: cfg.tls } : {}), ...(cfg.token ? { token: cfg.token } : {}) });
    const ns = cfg.ns === 'none' || !ws ? '' : `${ws.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}.`;
    return { client, ns };
  } catch (e) {
    io.err(`DOP_POLLERS_CLUSTER=on: the store cluster cannot be opened (${String((e as Error).message).split('\n')[0]}); core decides alone`);
    return undefined;
  }
}

function readToken(file: string | undefined, io: Io): string | undefined {
  const f = file || process.env.DOP_POLLER_TOKEN_FILE;
  if (!f) { io.err('--token-file <file> is needed'); return undefined; }
  if (!existsSync(f)) { io.err(`no token file ${f}`); return undefined; }
  const t = readFileSync(f, 'utf8').trim();
  if (t.length < 32) { io.err(`the token in ${f} is too short`); return undefined; }
  return t;
}

function coreUrl(core: string | undefined, ws: string | undefined, io: Io): string | undefined {
  const c = core || process.env.DOP_CORE;
  if (!c || !/^https?:\/\/[^/\s]+(\/[^\s]*)?$/.test(c)) { io.err('--core http(s)://host:port'); return undefined; }
  return `${c.replace(/\/+$/, '')}${ws ? `/w/${ws}` : ''}`;
}

export async function poller(args: string[], io: Io, opts: { signal?: AbortSignal } = {}): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(POLLER_HELP); return 0; }
  const core = coreUrl(fl.f.core, fl.f.ws, io);
  if (!core) return 2;
  const group = fl.f.group ?? 'all';
  const c = await import('@devops-operator/core');
  const groups = group === 'all' ? c.POLLER_GROUPS : group.split(',').map((g) => g.trim()).filter(Boolean);
  const bad = groups.filter((g) => !c.POLLER_GROUPS.includes(g as never));
  if (bad.length || !groups.length) {
    io.err(`--group is ${c.POLLER_GROUPS.join(', ')} or all${bad.includes('probes') ? ' (credential checks stay in core: they mint with every root secret)' : ''}`);
    return 2;
  }
  const only = fl.f.only ? fl.f.only.split(',').map((x) => x.trim()).filter(Boolean) : [];
  const pod = fl.f.pod || process.env.HOSTNAME || hostname();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(pod)) { io.err('--pod: letters, digits, . _ - (at most 63)'); return 2; }
  const token = readToken(fl.f['token-file'], io);
  if (!token) return 2;
  const kube = c.inCluster();
  // through core's egress proxy (DOP_POLLER_EGRESS=proxy) the Kubernetes API is tunnelled too
  const cl = await pollerCluster(io, fl.f.ws);
  const runner = new c.PollerRunner({ core, token, pod, groups: groups as never, only, version: nodeVersion(c.buildInfo().version), log: (s) => io.err(s), ...(kube ? { kube, kubeFor: (agent) => c.inCluster(process.env, undefined, agent) } : {}), ...(cl ? { cluster: cl.client, clusterNs: cl.ns } : {}) });
  const ac = new AbortController();
  const stop = () => ac.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  io.out(`dop server poller ${pod}: ${groups.join(', ')}${only.length ? ` (only ${only.join(', ')})` : ''} for ${core.replace(/\/\/[^@/]*@/, '//')}${cl ? ` · leases in the store cluster (${cl.ns || 'no prefix'})` : ''}`);
  try {
    await runner.serve(ac.signal);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try { await cl?.client.close?.(); } catch { /* closed */ }
  }
}

export async function receiver(args: string[], io: Io, opts: { signal?: AbortSignal; onListen?: (port: number) => void } = {}): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(RECEIVER_HELP); return 0; }
  const core = coreUrl(fl.f.core, fl.f.ws, io);
  if (!core) return 2;
  const [host, portS] = (fl.f.listen ?? '127.0.0.1:8772').split(/:(?=\d+$)/);
  const port = Number(portS);
  if (!host || !Number.isInteger(port)) { io.err('--listen host:port'); return 2; }
  const token = readToken(fl.f['token-file'], io);
  if (!token) return 2;
  const num = (k: string): number | undefined => (fl.f[k] === undefined ? undefined : Number(fl.f[k]));
  const bad = ['rate', 'burst', 'rate-all', 'burst-all', 'max-body'].filter((k) => fl.f[k] !== undefined && !(Number(fl.f[k]) > 0));
  if (bad.length) { io.err(`--${bad.join(', --')}: a number above 0`); return 2; }
  const pod = fl.f.pod || process.env.HOSTNAME || hostname();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(pod)) { io.err('--pod: letters, digits, . _ - (at most 63)'); return 2; }
  const c = await import('@devops-operator/core');
  const d = c.RECEIVER_DEFAULTS;
  // a refused token of its own ends the receiver (SPEC §5.22.7): a restart does not fix it, and a pod that keeps
  // answering 502 while it looks ready hides the gap
  let refused: string | undefined;
  let endNow: (() => void) | undefined;
  const r = new c.WebhookReceiver({
    core, token, pod, version: nodeVersion(c.buildInfo().version), log: (s) => io.err(s), onRefused: (why) => { refused = why; endNow?.(); },
    limits: {
      perSource: { perSec: num('rate') ?? d.perSource.perSec, burst: num('burst') ?? d.perSource.burst },
      global: { perSec: num('rate-all') ?? d.global.perSec, burst: num('burst-all') ?? d.global.burst },
      ...(num('max-body') ? { maxBytes: num('max-body')! } : {}),
    },
  });
  const a = await r.listen(port, host);
  io.out(`dop server receiver: webhooks on http://${host}:${a.port}/api/sources/<name>/alertmanager, forwarded to core`);
  opts.onListen?.(a.port);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    endNow = stop;
    if (refused) return stop();
    opts.signal?.addEventListener('abort', stop, { once: true });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await r.close();
  return refused ? 1 : 0;
}

export const KNOWLEDGE_WORKER_HELP = `dop server knowledge-worker: score knowledge items in a process of its own (DOP_KNOWLEDGE_WORKER=external on core)

usage:
  knowledge-worker --core <url> --token-file <file> [--pod <name>] [--ws <profile>]

  --core        core's internal API, e.g. http://core:8771 (serve --internal-listen)
  --token-file  the knowledge worker's token: core's DOP_KNOWLEDGE_TOKEN_FILE, or "api token add-poller <name> --knowledge"
  --pod         the name shown in Health (default: HOSTNAME)
  --ws          the profile, when core serves several on one address

A heartbeat every 15 s gives it the new or changed knowledge items, what to look at for each (a pull request, a
commit, a tag, a file) and the read-only sign-in of exactly those repositories. It looks with GET requests only and
pushes what it found; core adds the rest (who said it, independent sources, conflicts, its own settings) and writes the
score. It opens no database, calls no model and writes nowhere. Silent for 3 heartbeats: the items wait in core.`;

export async function knowledgeWorker(args: string[], io: Io, opts: { signal?: AbortSignal } = {}): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(KNOWLEDGE_WORKER_HELP); return 0; }
  const core = coreUrl(fl.f.core, fl.f.ws, io);
  if (!core) return 2;
  const pod = fl.f.pod || process.env.HOSTNAME || hostname();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(pod)) { io.err('--pod: letters, digits, . _ - (at most 63)'); return 2; }
  const token = readToken(fl.f['token-file'] || process.env.DOP_KNOWLEDGE_TOKEN_FILE, io);
  if (!token) return 2;
  const c = await import('@devops-operator/core');
  const runner = new c.KnowledgeRunner({ core, token, pod, log: (s) => io.err(s), version: c.buildInfo().version });
  const ac = new AbortController();
  const stop = () => ac.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  io.out(`dop server knowledge-worker ${pod} for ${core.replace(/\/\/[^@/]*@/, '//')}`);
  try {
    await runner.serve(ac.signal);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
