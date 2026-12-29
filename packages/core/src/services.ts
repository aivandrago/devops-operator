/**
 * Services (dashboard #services): every outside service a workspace uses, in one place, grouped by the channel it
 * goes through: the stored connection, the Credentials made from it, the tool servers that use those, and the
 * intakes and sources that read through it. Each with a state in plain words.
 *
 * States: ok (works), failing (set up, but refused or unreachable now), unset (never set up: the connection a
 * resource names was never stored), unknown (set up, not checked yet), off (switched off in Settings).
 */
import type { Catalogue, Credential, Entry, Intake, ModelConfig, Source, ToolServer } from '@devops-operator/resources';
import type { CredentialProbe } from './broker.js';
import { connectHref } from './connect-system.js';
import { PROVIDERS } from './connections.js';

export type ServiceState = 'ok' | 'failing' | 'unset' | 'unknown' | 'off';

export interface ServiceItem {
  kind: 'Connection' | 'Credential' | 'ToolServer' | 'Intake' | 'Source' | 'ModelConfig' | 'Poller';
  name: string;
  state: ServiceState;
  /** Plain words: why this state. */
  reason: string;
  at?: number;
  /** ToolServer: its tools with their tiers. */
  tools?: { name: string; tier: string }[];
  /** Agents that are granted this tool server. */
  agents?: string[];
}

export interface Service {
  id: string;
  title: string;
  /** Provider id for the badge (gitea, jira, claude…), or cluster, keychain, operator. */
  provider: string;
  state: ServiceState;
  reason: string;
  /** The stored connection, when the service goes through one. */
  connection?: { name: string; stored: boolean; test?: { ok: boolean; note: string; at: number }; testable: boolean };
  /** Where to set it up when it never was. */
  setup?: string;
  checkedAt?: number;
  items: ServiceItem[];
}

export interface ServicesInput {
  workspace: string;
  catalogue: Catalogue;
  connections: { name: string; provider: string; title: string; public: Record<string, unknown>; test?: { ok: boolean; note: string; at: number } | null }[];
  intakes: { name: string; type: string; connected: boolean; note: string }[];
  health: CredentialProbe[];
  /** When the model last answered in a task (audit model.usage), for a subscription that has no free test call. */
  modelLastUsed?: number;
  /** Last runs of pollers (GET /api/pollers), when the server has them. */
  pollers?: { name: string; kind?: string; ok: boolean; at?: number; error?: string }[];
}

const RANK: Record<ServiceState, number> = { failing: 4, unknown: 3, unset: 2, ok: 1, off: 0 };
const worst = (xs: ServiceState[]): ServiceState => xs.reduce<ServiceState>((a, b) => (RANK[b] > RANK[a] ? b : a), 'off');
const providerOfType = (t: string) => PROVIDERS.find((p) => (p.types as string[]).includes(t));
const INTAKE_PROVIDER: Record<string, string> = { jira: 'jira', linear: 'linear', gitea: 'gitea', slack: 'slack' };
const NEVER = /no connection|not stored|never stored|is not set|missing/i;

export function servicesView(i: ServicesInput): { summary: { ok: number; attention: number; unset: number }; services: Service[] } {
  const ws = i.workspace;
  const listed = ((i.catalogue.find('Workspace', ws)?.resource?.spec as { intake?: string[] } | undefined)?.intake) ?? [];
  const mine = (kind: string) => i.catalogue.ofKind(kind as 'Credential').filter((e) => e.resource && (e.workspace === ws || (!e.workspace && (kind !== 'Intake' || listed.includes(e.name) || (!!e.via && listed.includes(e.via))))));
  const services = new Map<string, Service>();
  const get = (id: string, make: () => Omit<Service, 'items' | 'state' | 'reason'>): Service => {
    let s = services.get(id);
    if (!s) { s = { ...make(), state: 'ok', reason: '', items: [] }; services.set(id, s); }
    return s;
  };
  const connService = (name: string, providerHint?: string) => get(`conn:${name}`, () => {
    const c = i.connections.find((x) => x.name === name);
    const p = PROVIDERS.find((x) => x.id === (c?.provider ?? providerHint));
    const testable = !(c?.provider === 'claude' && c.public.route === 'subscription');
    return {
      id: `conn:${name}`, title: p?.title ?? c?.title ?? name, provider: c?.provider ?? providerHint ?? 'other',
      connection: { name, stored: !!c, ...(c?.test ? { test: c.test } : {}), testable },
      ...(c ? {} : { setup: connectHref(providerHint) }),
    };
  });
  // every stored connection is a service, also when nothing uses it yet
  for (const c of i.connections) connService(c.name);

  // credentials: by the connection they are made from
  const credService = new Map<string, Service>();
  const probe = new Map(i.health.map((p) => [p.credential, p]));
  for (const e of mine('Credential')) {
    const c = e.resource as Credential;
    const p = providerOfType(c.spec.type);
    const src = c.spec.source;
    const svc = src?.store ? connService(src.store, p?.id)
      : src?.keychain ? get(`keychain:${p?.id ?? c.spec.type}`, () => ({ id: `keychain:${p?.id ?? c.spec.type}`, title: `${p?.title ?? c.spec.type} (keychain)`, provider: p?.id ?? 'keychain' }))
        : c.spec.type === 'kubeconfig' ? get('clusters', () => ({ id: 'clusters', title: 'Other clusters', provider: 'cluster' }))
          : get(`type:${c.spec.type}`, () => ({ id: `type:${c.spec.type}`, title: p?.title ?? c.spec.type, provider: p?.id ?? 'other' }));
    credService.set(e.name, svc);
    const pr = probe.get(e.name);
    const stored = !src?.store || i.connections.some((x) => x.name === src.store);
    let item: ServiceItem;
    if (!stored) item = { kind: 'Credential', name: e.name, state: 'unset', reason: `never set up: the connection ${src!.store} was never stored` };
    else if (!pr) item = { kind: 'Credential', name: e.name, state: 'unknown', reason: 'not checked yet' };
    else if (pr.ok) item = { kind: 'Credential', name: e.name, state: 'ok', reason: pr.checked === 'mint' ? 'a test credential was made and revoked' : pr.checked === 'root' ? 'its secret was read' : (pr.note ?? 'checked'), at: pr.at };
    else if (NEVER.test(pr.error ?? '') && pr.code !== 'refused') item = { kind: 'Credential', name: e.name, state: 'unset', reason: `never set up: ${pr.error}`, at: pr.at };
    else item = { kind: 'Credential', name: e.name, state: 'failing', reason: `failing: ${pr.cause ? `${pr.cause}: ` : ''}${pr.error ?? 'refused'}${pr.fix ? `. ${pr.fix}` : ''}`, at: pr.at };
    svc.items.push(item);
  }

  // tool servers: through their credential; the own cluster needs none
  const agents = i.catalogue.ofKind('Agent').filter((e) => e.resource && (!e.workspace || e.workspace === ws));
  const grantedTo = (server: string) => agents.filter((a) => ((a.resource!.spec as { tools?: { server: string }[] }).tools ?? []).some((t) => t.server === server)).map((a) => a.name);
  for (const e of mine('ToolServer')) {
    const t = e.resource as ToolServer;
    const tools = t.spec.tools.map((x) => ({ name: x.name, tier: x.tier }));
    const base = { kind: 'ToolServer' as const, name: e.name, tools, agents: grantedTo(e.name) };
    if (t.spec.credential) {
      const svc = credService.get(t.spec.credential);
      const cred = svc?.items.find((x) => x.kind === 'Credential' && x.name === t.spec.credential);
      (svc ?? get('other', () => ({ id: 'other', title: 'Other tools', provider: 'other' }))).items.push({ ...base, state: cred?.state ?? 'unset', reason: cred ? `signs in with ${t.spec.credential}` : `its credential ${t.spec.credential} is not here` });
    } else if (t.spec.type === 'kubernetes') {
      get('cluster', () => ({ id: 'cluster', title: 'This cluster', provider: 'cluster' })).items.push({ ...base, state: 'ok', reason: "reads with the pod's service account" });
    } else {
      get('tools', () => ({ id: 'tools', title: 'Tools without a connection', provider: 'other' })).items.push({ ...base, state: 'ok', reason: t.spec.type === 'cli' ? 'commands in the task container' : `${t.spec.type}: needs no stored connection` });
    }
  }

  // intakes: through the connection they sign in with
  for (const e of mine('Intake')) {
    const it = e.resource as Intake;
    const known = i.intakes.find((x) => x.name === e.name);
    const off = it.spec.enabled === false;
    const store = /^connection (\S+)$/.exec(known?.note ?? '')?.[1];
    const key = /^keychain item (\S+)$/.exec(known?.note ?? '')?.[1];
    const prov = INTAKE_PROVIDER[it.spec.type];
    const svc = store ? connService(store) : key ? get(`keychain:${prov}`, () => ({ id: `keychain:${prov}`, title: `${PROVIDERS.find((p) => p.id === prov)?.title ?? prov} (keychain)`, provider: prov ?? 'keychain' }))
      : get(`intake:${it.spec.type}`, () => ({ id: `intake:${it.spec.type}`, title: PROVIDERS.find((p) => p.id === prov)?.title ?? it.spec.type, provider: prov ?? 'other', setup: connectHref(prov), connection: { name: prov ?? it.spec.type, stored: false, testable: true } }));
    const poll = i.pollers?.find((x) => x.name === e.name);
    svc.items.push(off ? { kind: 'Intake', name: e.name, state: 'off', reason: 'switched off in Settings' }
      : !known?.connected ? { kind: 'Intake', name: e.name, state: 'unset', reason: `never set up: ${known?.note ?? 'no connection'}` }
        : poll ? { kind: 'Intake', name: e.name, state: poll.ok ? 'ok' : 'failing', reason: poll.ok ? 'read on its last round' : `failing: ${poll.error ?? 'its last round failed'}`, ...(poll.at ? { at: poll.at } : {}) }
          : { kind: 'Intake', name: e.name, state: 'ok', reason: `reads through ${known.note}` });
  }

  // sources: the operators it reads
  for (const e of mine('Source')) {
    const s = e.resource as Source;
    const off = s.spec.enabled === false;
    const svc = s.spec.credential && credService.get(s.spec.credential) ? credService.get(s.spec.credential)!
      : s.spec.inCluster ? get('cluster', () => ({ id: 'cluster', title: 'This cluster', provider: 'cluster' }))
        : s.spec.clusters?.length ? get('clusters', () => ({ id: 'clusters', title: 'Other clusters', provider: 'cluster' }))
          : get('operators', () => ({ id: 'operators', title: 'Operators', provider: 'operator' }));
    const poll = i.pollers?.find((x) => x.name === e.name);
    svc.items.push(off ? { kind: 'Source', name: e.name, state: 'off', reason: 'switched off in Settings' }
      : poll ? { kind: 'Source', name: e.name, state: poll.ok ? 'ok' : 'failing', reason: poll.ok ? `${s.spec.type}: read on its last round` : `failing: ${poll.error ?? 'its last round failed'}`, ...(poll.at ? { at: poll.at } : {}) }
        : { kind: 'Source', name: e.name, state: 'unknown', reason: `${s.spec.type} operator: not read yet` });
  }

  // the model: Claude through a connection, the environment or the subscription
  const models = i.catalogue.ofKind('ModelConfig').filter((e) => e.resource && (!e.workspace || e.workspace === ws));
  const claude = i.connections.find((c) => c.provider === 'claude');
  for (const e of models as Entry[]) {
    const m = e.resource as ModelConfig;
    // an own model (SPEC §5.1.1): its ModelProvider is the service; Settings → Agents & models checks it
    if (!m.spec.model.startsWith('claude-')) {
      const prov = m.spec.model.slice(0, m.spec.model.indexOf('/'));
      get(`model-provider:${prov}`, () => ({ id: `model-provider:${prov}`, title: `Own model ${prov}`, provider: 'model-endpoint' })).items.push({ kind: 'ModelConfig', name: e.name, state: 'unknown', reason: `${m.spec.model}: own model (Settings → Agents & models → Check)` });
      continue;
    }
    const svc = m.spec.credential && credService.get(m.spec.credential) ? credService.get(m.spec.credential)!
      : claude ? connService(claude.name) : get('claude', () => ({ id: 'claude', title: 'Claude', provider: 'claude' }));
    const used = i.modelLastUsed;
    svc.items.push({ kind: 'ModelConfig', name: e.name, state: used ? 'ok' : 'unknown', reason: `${m.spec.model} through ${m.spec.route}: ${used ? 'last worked in a task' : 'not used yet'}`, ...(used ? { at: used } : {}) });
  }

  // the state of each service: its connection, then the worst of what uses it
  for (const s of services.values()) {
    const c = s.connection;
    const own: ServiceState = !c ? 'off' : !c.stored ? 'unset' : c.test ? (c.test.ok ? 'ok' : 'failing') : c.testable ? 'unknown' : 'off';
    const states = [own, ...s.items.map((x) => x.state)];
    s.state = worst(states);
    if (s.state === 'off') s.state = s.items.length ? 'off' : 'unknown';
    if (s.state === 'unset' && own === 'unset') s.setup = s.setup ?? connectHref(s.provider);
    s.checkedAt = Math.max(c?.test?.at ?? 0, ...s.items.map((x) => x.at ?? 0)) || undefined;
    const bad = s.items.find((x) => x.state === s.state && s.state !== 'ok');
    s.reason = own === 'failing' && s.state === 'failing' ? `the connection test fails: ${c!.test!.note}`
      : own === 'unset' && s.state === 'unset' ? `never set up: ${s.items.map((x) => `${x.kind} ${x.name}`).join(', ') || 'something'} ${s.items.length === 1 ? 'needs' : 'need'} this connection`
        : bad ? `${bad.kind} ${bad.name}: ${bad.reason}`
          : s.state === 'unknown' ? (c && !c.test ? (s.items.length ? 'not tested yet' : 'stored, not tested and not used yet') : 'not checked yet')
            : s.state === 'off' ? 'everything that uses it is off'
              : !c?.testable && c ? (i.modelLastUsed ? 'a subscription has no free test call; it last worked in a task' : 'a subscription has no free test call, and it was not used yet')
                : c?.test ? `the connection test passed${s.items.length ? `; used by ${s.items.length}` : ', nothing uses it yet'}` : `${s.items.length === 1 ? 'the one thing that uses it works' : `all ${s.items.length} things that use it work`}`;
  }
  const list = [...services.values()].sort((a, b) => RANK[b.state] - RANK[a.state] || a.title.localeCompare(b.title));
  return {
    summary: { ok: list.filter((s) => s.state === 'ok' || s.state === 'off').length, attention: list.filter((s) => s.state === 'failing' || s.state === 'unknown').length, unset: list.filter((s) => s.state === 'unset').length },
    services: list,
  };
}
