/**
 * `dop server poller`: the pollers of core in a process (a pod, a compose service) of their own (SPEC §11.1.1).
 * `dop server receiver`: the Alertmanager webhook on its own address, forwarded to core.
 * Neither opens a database: core stays the only writer, and keeps every decision.
 */
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Io } from './commands.js';
import { parse } from './task.js';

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
Credential checks, the state of the waits, Slack, the flow scan and credential delivery stay in core.`;

export const RECEIVER_HELP = `dop server receiver: the Alertmanager webhook on an address of its own

usage:
  receiver --core <url> --token-file <file> [--listen 0.0.0.0:8772] [--rate <n/s>] [--burst <n>]
           [--rate-all <n/s>] [--burst-all <n>] [--max-body <bytes>]

  --rate, --burst          webhooks a second for one source, and at once (default 1 and 60)
  --rate-all, --burst-all  for all sources together (default 20 and 200)
  --max-body               the largest body taken (default and at most 1048576)
  Over a limit: 429 with Retry-After. It keeps nothing: run two replicas behind one Service if you like.

Takes only POST /api/sources/<name>/alertmanager (the source's own token, as on core) and forwards it to core's
internal API with a poller token that has the receiver role (api token add-poller <name> --receiver, or core's
DOP_POLLER_TOKEN_FILE). Nothing else is served there: no dashboard, no sign-in.`;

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
  const runner = new c.PollerRunner({ core, token, pod, groups: groups as never, only, log: (s) => io.err(s), ...(kube ? { kube, kubeFor: (agent) => c.inCluster(process.env, undefined, agent) } : {}) });
  const ac = new AbortController();
  const stop = () => ac.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  io.out(`dop server poller ${pod}: ${groups.join(', ')}${only.length ? ` (only ${only.join(', ')})` : ''} for ${core.replace(/\/\/[^@/]*@/, '//')}`);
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
  const c = await import('@devops-operator/core');
  const d = c.RECEIVER_DEFAULTS;
  const r = new c.WebhookReceiver({
    core, token, log: (s) => io.err(s),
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
    opts.signal?.addEventListener('abort', stop, { once: true });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await r.close();
  return 0;
}
