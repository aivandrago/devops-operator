/** The tools core runs itself, for an agent: the ToolServers of type kubernetes, gitea, postgres, mysql, sqlite and monitoring that it was granted. */
import type { Agent, ToolServer } from '@devops-operator/resources';
import { giteaTools, type GiteaFetch, type GiteaLogin } from './gitea.js';
import type { KubeApi } from './k8s.js';
import { kubeTools, type KubeTarget } from './k8s-tools.js';
import type { AgentTool } from './model.js';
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

export function readTools(agent: Agent['spec'], servers: Record<string, ToolServer['spec']>, deps: ReadDeps, redact: (s: string) => string, ctx?: DbContext): AgentTool[] {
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
      login: () => { if (!deps.gitea) throw new Error('this install has no stored connections'); return deps.gitea(servers[gitea]!.credential!, `ToolServer ${gitea}`); },
    }) : []),
    ...(deps.db && ctx ? deps.db.tools(agent, ctx) : []),
    ...(deps.monitoring ? deps.monitoring.tools(agent, ctx) : []),
  ];
}
