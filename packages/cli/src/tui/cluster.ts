/**
 * `dop cluster …`: other clusters through the DOP Cluster Agent (SPEC §5.10.16), as the person this terminal is
 * signed in as.
 *
 *   dop cluster add <name> [--namespaces a,b] [--agent-url <url>] [--address <dop>]   a one-time code and the one kubectl command
 *   dop cluster list [--address <dop>]                             the clusters and their agents' state
 *   dop cluster remove <name> [--address <dop>]                    disconnect: the agent stops at its next call
 */
import { pickUrl, takeContext } from './contexts.js';
import { CredStore } from './creds.js';
import type { LoginIo } from './login.js';
import { Remote } from './remote.js';

export const CLUSTER_HELP = `  dop cluster add <name> [--namespaces a,b]
        a one-time code (30 minutes) and one kubectl command that installs the read-only
        DOP Cluster Agent in that cluster; Fleet shows it "connected" at its first hello.
        The same name again: a new key for that cluster.
        --agent-url <url>: where the agent reaches dop when that cluster has no internet
        (a tunnel: https://…, or http:// to a private address).
  dop cluster list            the clusters of this profile and their agents
  dop cluster remove <name>   disconnect a cluster (its agent stops)`;

const ago = (ms: number) => { const m = Math.round((Date.now() - ms) / 60_000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };

export async function cluster(argv: string[], io: LoginIo & { creds?: CredStore; env?: NodeJS.ProcessEnv }): Promise<number> {
  // --context <name> as every dop command; --address takes a context name or an address
  const tc = takeContext(argv);
  const [sub, ...rest] = tc.args;
  let address: string | undefined;
  let namespaces: string[] = [];
  let agentUrl: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--address' || a === '--url') address = rest[++i];
    else if (a === '--agent-url') agentUrl = rest[++i];
    else if (a === '--namespaces' || a === '-n') namespaces = (rest[++i] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    else if (a.startsWith('--namespaces=')) namespaces = a.slice('--namespaces='.length).split(',').map((x) => x.trim()).filter(Boolean);
    else if (a.startsWith('-')) { io.err(`dop cluster: unknown option ${a}`); return 2; }
    else pos.push(a);
  }
  if (!sub || sub === 'help' || sub === '--help') { io.out(CLUSTER_HELP); return sub ? 0 : 2; }
  const creds = io.creds ?? new CredStore();
  let url: string | undefined;
  try { url = pickUrl(creds, { ...(address ? { arg: address } : {}), ...(tc.context ? { context: tc.context } : {}), ...(io.env ? { env: io.env } : {}) }); } catch (e) { io.err(`dop cluster: ${(e as Error).message}`); return 2; }
  if (!url) { io.err('not signed in: dop login <address of dop>'); return 1; }
  let r: Remote;
  try { r = new Remote({ url, creds, ...(io.fetch ? { fetch: io.fetch } : {}) }); } catch (e) { io.err((e as Error).message); return 1; }
  try {
    if (sub === 'add') {
      const name = pos[0];
      if (!name || pos.length > 1) { io.err('usage: dop cluster add <name> [--namespaces a,b]'); return 2; }
      const x = await r.call<{ name: string; code: string; until: number; command: string }>('POST', '/api/clusters', { name, namespaces, ...(agentUrl ? { url: agentUrl } : {}) });
      io.out(`Cluster ${x.name}: run this once, with kubectl pointed at that cluster (the code works once, until ${new Date(x.until).toTimeString().slice(0, 5)}):\n\n  ${x.command}\n\nThe agent only reads (get, list, watch; never Secrets) and connects out to dop over HTTPS.\nSettings → Infrastructure → Servers & clusters shows "connected" when it says hello; dop cluster list shows it here.`);
      return 0;
    }
    if (sub === 'list' || sub === 'ls') {
      const x = await r.call<{ clusters: { name: string; state: string; lastSeen?: number; agent?: string; kubernetes?: string; namespaces: string[]; counts?: { nodes: number; ready: number; workloads: number; notReady: number } }[] }>('GET', '/api/clusters');
      if (!x.clusters.length) { io.out('no cluster yet: dop cluster add <name>'); return 0; }
      for (const c of x.clusters) {
        io.out(`${c.name.padEnd(20)} ${c.state.padEnd(10)} ${c.lastSeen ? `last call ${ago(c.lastSeen)}` : 'never called'}${c.counts ? `, ${c.counts.ready}/${c.counts.nodes} nodes ready, ${c.counts.workloads} workloads${c.counts.notReady ? `, ${c.counts.notReady} pods not ready` : ''}` : ''}${c.kubernetes ? `, ${c.kubernetes}` : ''}${c.namespaces.length ? `, namespaces ${c.namespaces.join(',')}` : ''}`);
      }
      return 0;
    }
    if (sub === 'remove' || sub === 'rm') {
      const name = pos[0];
      if (!name) { io.err('usage: dop cluster remove <name>'); return 2; }
      await r.call('DELETE', `/api/clusters/${encodeURIComponent(name)}`);
      io.out(`${name} disconnected: its agent stops at its next call. In that cluster: kubectl delete namespace dop-cluster-agent; kubectl delete clusterrole,clusterrolebinding dop-cluster-agent-read`);
      return 0;
    }
    io.err(`dop cluster: unknown command ${sub}\n\n${CLUSTER_HELP}`);
    return 2;
  } catch (e) { io.err((e as Error).message); return 1; }
}
