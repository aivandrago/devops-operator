/** The tools core runs itself, for an agent: the ToolServers of type kubernetes, gitea, postgres, mysql, sqlite and monitoring that it was granted. */
import type { Decision } from '@devops-operator/policy';
import { globMatch, type Agent, type ToolServer } from '@devops-operator/resources';
import { GITEA_WRITE_TOOLS, giteaTools, type GiteaFetch, type GiteaLogin } from './gitea.js';
import type { KubeApi } from './k8s.js';
import { narrowRepositories } from './agent-tools.js';
import { kubeTools, type KubeTarget } from './k8s-tools.js';
import type { AgentTool, Gate } from './model.js';
import type { DbContext, DbService } from './db-service.js';
import type { MonitoringService } from './monitoring.js';

export interface ReadDeps {
  /** The cluster core runs in. */
  kube?: KubeApi;
  /** Other clusters through their DOP Cluster Agent (ToolServer kubernetes with `cluster`); who asks, for the audit. */
  clusters?: { has(name: string): boolean; kube(name: string, who?: { by: string; task?: string; chat?: string }): KubeApi };
  /** The login of a gitea-token Credential of this workspace. */
  gitea?: (credential: string, usedFor: string) => GiteaLogin;
  giteaFetch?: GiteaFetch;
  /** Database ToolServers: sql_query (reads at once, changes as proposals a person approves). */
  db?: DbService;
  /** Monitoring ToolServers: PromQL, LogQL and Grafana reads; nothing without a stored monitoring connection. */
  monitoring?: MonitoringService;
}

/**
 * The chat: its gitea writes are decided again inside the tool (`gate`, strict) and a write that needs a person becomes
 * an approval card (`ask`). Elsewhere the caller's gate decides the call.
 */
export interface ReadWrites { gate: Gate; ask: (server: string, tool: string, d: Decision, argv: string[], input: Record<string, string>) => string }

export function readTools(agent: Agent['spec'], servers: Record<string, ToolServer['spec']>, deps: ReadDeps, redact: (s: string) => string, ctx?: DbContext, writes?: ReadWrites): AgentTool[] {
  const granted = (type: ToolServer['spec']['type']) => (agent.tools ?? []).map((t) => t.server).find((n) => servers[n]?.type === type);
  const kubes = [...new Set((agent.tools ?? []).map((t) => t.server).filter((n) => servers[n]?.type === 'kubernetes'))];
  const gitea = granted('gitea');
  const who = ctx ? { by: ctx.by, ...(ctx.task ? { task: ctx.task } : {}), ...(ctx.chat ? { chat: ctx.chat } : {}) } : undefined;
  const targets: KubeTarget[] = kubes.map((n) => {
    const c = servers[n]!.cluster;
    if (!c) return { server: n, label: 'own', ...(deps.kube ? { kube: deps.kube } : {}) };
    return { server: n, label: c, remote: true, ...(deps.clusters?.has(c) ? { kube: deps.clusters.kube(c, who) } : {}) };
  });
  return [
    ...(targets.length ? kubeTools({ server: kubes[0]!, redact, targets }) : []),
    ...(gitea ? giteaTools({
      server: gitea, redact, ...(deps.giteaFetch ? { fetch: deps.giteaFetch } : {}),
      writes: giteaWrites(agent, gitea, servers[gitea]!),
      ...(writes ? { gate: writes.gate, ask: (tool: string, d: Decision, argv: string[], input: Record<string, string>) => writes.ask(gitea, tool, d, argv, input) } : {}),
      login: () => { if (!deps.gitea) throw new Error('this install has no stored connections'); return narrowLogin(deps.gitea(servers[gitea]!.credential!, `ToolServer ${gitea}`), (agent.tools ?? []).find((t) => t.server === gitea)?.repositories); },
    }) : []),
    ...(deps.db && ctx ? deps.db.tools(agent, ctx) : []),
    ...(deps.monitoring ? deps.monitoring.tools(agent, ctx) : []),
  ];
}

/** The gitea write tools to offer: those the ToolServer declares and the agent's allow list selects. */
export function giteaWrites(agent: Agent['spec'], server: string, spec: ToolServer['spec']): string[] {
  const allow = (agent.tools ?? []).find((t) => t.server === server)?.allow ?? [];
  return GITEA_WRITE_TOOLS.filter((n) => spec.tools.some((t) => t.name === n || globMatch(t.name, n)) && allow.some((a) => globMatch(a, n)));
}

/** A gitea login narrowed to a grant's repositories (Agent spec.tools[].repositories): reads and writes only there. */
export function narrowLogin(l: GiteaLogin, only: string[] | undefined): GiteaLogin {
  if (!only?.length) return l;
  return { ...l, repositories: narrowRepositories(l.repositories, only)!, writeRepositories: narrowRepositories(l.writeRepositories ?? [], only)! };
}
