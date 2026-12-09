/**
 * Checks that go beyond one document's schema: references between resources, workspace scoping, and per-type required fields.
 * A broken reference makes the referring resource Invalid, so it is never used half-configured.
 */
import type { Catalogue, Entry } from './loader.js';
import type { Agent, Credential, Intake, Kind, ModelConfig, Playbook, Source, ToolServer, Workspace } from './kinds.js';
import { allowSelects } from './glob.js';
import { canonicalJson, sha256 } from './hash.js';

const REQUIRED_BY_CREDENTIAL: Record<Credential['spec']['type'], (keyof Credential['spec'])[]> = {
  'aws-sts': ['roleArn', 'source'],
  'gcp-impersonation': ['serviceAccount', 'source'],
  'github-app': ['appId', 'source'],
  'bitbucket-token': ['source'],
  'atlassian-token': ['source'],
  'slack-bot': ['source'],
  'ssh-key': ['source', 'hosts', 'knownHosts'],
  'ssh-ca': ['source', 'hosts'],
  kubeconfig: ['cluster'],
  'anthropic-api': ['source'],
};

/** Credentials that only core may hold: task agents never receive them (SPEC §9.1.3). */
const CORE_ONLY: Credential['spec']['type'][] = ['atlassian-token', 'slack-bot', 'anthropic-api'];

export function checkReferences(cat: Catalogue, readRelative: (rel: string) => string | undefined): void {
  const ready = cat.entries.filter((e) => e.status === 'Ready' && e.resource);

  // A resource in workspace W sees W's resources and the shared ones. A shared resource is usable by any workspace,
  // so a name it references must exist in the shared scope or in at least one workspace.
  const resolve = (from: Entry, kind: Kind, name: string, scope = from.workspace): Entry | undefined => {
    if (scope) return ready.find((e) => e.kind === kind && e.name === name && (e.workspace === scope || !e.workspace));
    return ready.find((e) => e.kind === kind && e.name === name);
  };
  const need = (from: Entry, kind: Kind, name: string | undefined, field: string, scope?: string): Entry | undefined => {
    if (!name) return undefined;
    const hit = resolve(from, kind, name, scope ?? from.workspace);
    if (!hit) from.errors.push(`${field}: ${kind} "${name}" not found${scope || from.workspace ? ` in workspace ${scope ?? from.workspace} or shared` : ''}`);
    return hit;
  };

  for (const e of ready) {
    switch (e.kind) {
      case 'Workspace': {
        const w = e.resource as Workspace;
        if (e.workspace) e.errors.push('metadata.workspace: a Workspace cannot belong to another workspace');
        const ws = w.metadata.name;
        if (w.spec.keychainPrefix !== `devops-operator/${ws}/`) e.errors.push(`spec.keychainPrefix: must be "devops-operator/${ws}/"`);
        for (const i of w.spec.intake ?? []) need(e, 'Intake', i, 'spec.intake', ws);
        need(e, 'ModelConfig', w.spec.model, 'spec.model', ws);
        need(e, 'Policy', w.spec.policy, 'spec.policy', ws);
        break;
      }
      case 'ModelConfig': {
        const m = e.resource as ModelConfig;
        const c = need(e, 'Credential', m.spec.credential, 'spec.credential');
        if (c && (c.resource as Credential).spec.type !== 'anthropic-api') e.errors.push(`spec.credential: "${m.spec.credential}" is not an anthropic-api credential`);
        if (m.spec.route === 'api' && !m.spec.apiKeyRef && !m.spec.credential) e.errors.push('spec: route "api" needs apiKeyRef or credential');
        break;
      }
      case 'ToolServer': {
        const t = e.resource as ToolServer;
        need(e, 'Credential', t.spec.credential, 'spec.credential');
        if (t.spec.type === 'cli') {
          t.spec.tools.forEach((tool, i) => { if (!tool.match) e.errors.push(`spec.tools[${i}] (${tool.name}): a cli tool needs "match"`); });
          if (!t.spec.image) e.warnings.push('spec.image: no image, the default toolbox image is used');
        } else {
          t.spec.tools.forEach((tool, i) => { if (tool.match) e.errors.push(`spec.tools[${i}] (${tool.name}): "match" is only for cli servers`); });
        }
        if (t.spec.type === 'mcp-stdio' && !t.spec.command?.length) e.errors.push('spec.command: an mcp-stdio server needs a command');
        if (t.spec.type === 'mcp-http' && !t.spec.url) e.errors.push('spec.url: an mcp-http server needs a url');
        if (t.spec.type === 'a2a' && !t.spec.agentCard) e.errors.push('spec.agentCard: an a2a server needs an agent card url');
        const names = t.spec.tools.map((x) => x.name);
        const dup = names.filter((n, i) => names.indexOf(n) !== i);
        if (dup.length) e.errors.push(`spec.tools: duplicate tool names ${[...new Set(dup)].join(', ')}`);
        break;
      }
      case 'Credential': {
        const c = e.resource as Credential;
        if (!e.workspace && c.spec.source) e.errors.push('metadata.workspace: a credential with a keychain source must belong to a workspace');
        for (const f of REQUIRED_BY_CREDENTIAL[c.spec.type]) if (c.spec[f] === undefined) e.errors.push(`spec.${String(f)}: required for type ${c.spec.type}`);
        if (CORE_ONLY.includes(c.spec.type) && c.spec.heldBy === 'worker') e.errors.push(`spec.heldBy: ${c.spec.type} is held by core only`);
        if (c.spec.mintTier === 'X') e.errors.push('spec.mintTier: X would make the credential unusable; remove the resource instead');
        break;
      }
      case 'Agent': {
        const a = e.resource as Agent;
        need(e, 'ModelConfig', a.spec.model, 'spec.model');
        for (const [i, t] of (a.spec.tools ?? []).entries()) {
          const srv = need(e, 'ToolServer', t.server, `spec.tools[${i}].server`);
          if (!srv) continue;
          const tools = (srv.resource as ToolServer).spec.tools;
          for (const allow of t.allow) {
            if (!tools.some((x) => allowSelects(allow, x.name))) e.errors.push(`spec.tools[${i}].allow: "${allow}" matches no tool of ${t.server}`);
          }
        }
        for (const c of a.spec.credentials ?? []) {
          const hit = need(e, 'Credential', c, 'spec.credentials');
          if (hit && CORE_ONLY.includes((hit.resource as Credential).spec.type)) e.errors.push(`spec.credentials: "${c}" is held by core only and cannot be given to an agent`);
        }
        for (const s of a.spec.spawns ?? []) {
          const hit = need(e, 'Agent', s, 'spec.spawns');
          if (hit && (hit.resource as Agent).spec.role === 'coordinator') e.errors.push(`spec.spawns: "${s}" is a coordinator`);
        }
        if (a.spec.spawns?.length && a.spec.role !== 'coordinator') e.errors.push('spec.spawns: only a coordinator spawns agents');
        // the instructions are part of the agent: hash them together, so a prompt change is a new version
        const dir = e.file.includes('/') ? e.file.slice(0, e.file.lastIndexOf('/') + 1) : '';
        const text = readRelative(dir + a.spec.instructions);
        if (text === undefined) e.errors.push(`spec.instructions: file "${dir + a.spec.instructions}" not found`);
        else { e.hash = sha256(canonicalJson(a) + '\n' + text); e.instructions = text; }
        break;
      }
      case 'Playbook': {
        const p = e.resource as Playbook;
        const agent = need(e, 'Agent', p.spec.agent, 'spec.agent');
        if (agent && (agent.resource as Agent).spec.role === 'coordinator') e.errors.push(`spec.agent: "${p.spec.agent}" is a coordinator, a playbook needs a task agent`);
        const ids = p.spec.steps.map((s) => s.id);
        const dup = ids.filter((n, i) => ids.indexOf(n) !== i);
        if (dup.length) e.errors.push(`spec.steps: duplicate step ids ${[...new Set(dup)].join(', ')}`);
        p.spec.steps.forEach((s, i) => {
          if (s.tier === 'X') e.errors.push(`spec.steps[${i}] (${s.id}): an X step can never run`);
          if (s.credential && s.credential !== 'from-environment') need(e, 'Credential', s.credential, `spec.steps[${i}].credential`);
        });
        break;
      }
      case 'Intake': {
        const i = e.resource as Intake;
        const co = need(e, 'Agent', i.spec.coordinator, 'spec.coordinator');
        if (co && (co.resource as Agent).spec.role !== 'coordinator') e.errors.push(`spec.coordinator: "${i.spec.coordinator}" is not a coordinator`);
        need(e, 'ModelConfig', i.spec.classifier, 'spec.classifier');
        if (i.spec.type === 'jira' && (!i.spec.site || !i.spec.jql)) e.errors.push('spec: a jira intake needs site and jql');
        if (i.spec.type === 'slack' && !i.spec.channels?.length) e.errors.push('spec.channels: a slack intake needs channels');
        break;
      }
      case 'Source': {
        const src = e.resource as Source;
        if (!src.spec.clusters?.length && !src.spec.endpoint) e.errors.push('spec: a source is read from clusters or an endpoint');
        for (const c of src.spec.clusters ?? []) {
          const hit = need(e, 'Credential', c, 'spec.clusters');
          if (hit && (hit.resource as Credential).spec.type !== 'kubeconfig') e.errors.push(`spec.clusters: "${c}" is not a kubeconfig credential`);
        }
        const cred = need(e, 'Credential', src.spec.credential, 'spec.credential');
        if (cred && CORE_ONLY.includes((cred.resource as Credential).spec.type)) e.errors.push(`spec.credential: "${src.spec.credential}" is not a credential for reading another operator`);
        for (const t of src.spec.toolServers ?? []) need(e, 'ToolServer', t, 'spec.toolServers');
        break;
      }
    }
  }

  // scoped references must point at an existing workspace
  const workspaces = new Set(ready.filter((e) => e.kind === 'Workspace').map((e) => e.name));
  for (const e of ready) if (e.workspace && !workspaces.has(e.workspace)) e.errors.push(`metadata.workspace: workspace "${e.workspace}" is not defined`);

  for (const e of ready) if (e.errors.length) e.status = 'Invalid';
}
