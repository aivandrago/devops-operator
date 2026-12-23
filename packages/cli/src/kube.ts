/**
 * `dop kube`: what core needs in its own cluster to give workers a kubeconfig of a ServiceAccount
 * (Credential `type: kubeconfig`, `cluster: in-cluster`, SPEC §9.1.3).
 */
import type { Io } from './commands.js';
import { parse } from './task.js';

export const KUBE_HELP = `dop kube: kubeconfigs of ServiceAccounts in core's own cluster

usage:
  kube token-manifest <namespace>/<name> … [--service-account dop-core] [--namespace hypersurgery]
      the Role and RoleBinding that let core mint short tokens of exactly these ServiceAccounts
      (create on serviceaccounts/token, limited by resourceNames); pipe to kubectl apply -f -`;

export async function kube(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== 'token-manifest') { io.err(KUBE_HELP); return sub === undefined || sub === 'help' ? 0 : 2; }
  const f = parse(rest);
  if (!f.pos.length) { io.err(`name at least one ServiceAccount as <namespace>/<name>\n\n${KUBE_HELP}`); return 2; }
  const { tokenRequestManifest } = await import('@devops-operator/core');
  try {
    io.out(tokenRequestManifest(f.pos, f.f['service-account'] || undefined, f.f.namespace || undefined));
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
}
