/**
 * The resource editor's rules (SPEC §5.10.6): which config changes are W1, what a change means for agents, and a
 * line diff against the version in force. Pure functions; Settings applies them.
 */
type Doc = Record<string, unknown>;
type Spec = Record<string, unknown>;

const spec = (d: Doc | undefined): Spec => ((d?.spec ?? {}) as Spec);
const RANK: Record<string, number> = { R: 0, W0: 1, W1: 2, X: 3 };
const json = (v: unknown) => JSON.stringify(v ?? null);

export interface ConfigTier {
  /** now: in force at once; W1: proposed, a second person approves. */
  tier: 'now' | 'W1';
  /** Why it is W1 (empty for now). */
  why: string[];
}

interface AgentTool { server: string; allow: string[] }

/** JSON with sorted keys, so the same content compares equal whatever the key order. */
const canon = (v: unknown): string => JSON.stringify(v ?? null, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : x));

/** A Policy spec without approvals.twoPerson (and without an approvals block left empty by it). */
function withoutTwoPerson(s: Spec): Spec {
  const { approvals, ...rest } = s;
  const { twoPerson: _t, ...more } = (approvals ?? {}) as Record<string, unknown>;
  return Object.keys(more).length ? { ...rest, approvals: more } : rest;
}

/**
 * W1 for config: any Policy, a Credential whose use is no longer approved each time, an Agent that widens its tools
 * or credentials, a ToolServer that lowers a
 * tool's tier, adds or widens a tool or drops a deny rule, a Workspace that changes its policy, and a Source connection
 * that was never on (decided by the caller, which knows the history).
 */
export function configTier(kind: string, before: Doc | undefined, after: Doc, opts: { newConnection?: boolean } = {}): ConfigTier {
  const why: string[] = [];
  const b = spec(before);
  const a = spec(after);
  switch (kind) {
    case 'Policy': {
      // the two-person rule (two-person.ts): turning it on again, and nothing else, takes effect at once; turning it
      // off is decided under the rule still in force
      const tpB = (b.approvals as { twoPerson?: boolean } | undefined)?.twoPerson;
      const tpA = (a.approvals as { twoPerson?: boolean } | undefined)?.twoPerson;
      if (before && tpA === true && tpB !== true && canon(withoutTwoPerson(b)) === canon(withoutTwoPerson(a))) break;
      why.push('a Policy change');
      if (tpA === false && tpB !== false) why.push('turns the two-person rule off: anyone signed in approves any change, their own too');
      break;
    }
    // a Credential names where a secret lives; who may use it is the Agent's or ToolServer's grant, which stays W1.
    // Owner decision 2026-12-18: anyone signed in adds or changes credentials and connections without an approval.
    // Only taking away "each use approved" (mintTier W1) stays for a second person: it is an approval rule, not a name.
    case 'Credential':
      if (before && b.mintTier === 'W1' && a.mintTier !== 'W1') why.push('each use of the credential is no longer approved');
      break;
    case 'Agent': why.push(...widened(before, after)); break;
    case 'ToolServer': {
      // what core copies to another agent leaves at once, without a grant: a person approves it, also on a new server
      for (const d of (a.deliver ?? []) as { credential: string }[]) if (!((b.deliver ?? []) as unknown[]).some((x) => json(x) === json(d))) why.push(`copies credential ${d.credential} to another agent's Secret`);
      // where core may change the cluster: any new or other list is for a second person, also on a new server
      if (a.changes && json(a.changes) !== json(b.changes ?? null)) why.push('changes where core may restart, scale or roll back in the cluster');
      // a new server gives nobody anything: granting it to an agent is the W1 step
      if (!before) break;
      if (a.credential && (b.agentCard ?? null) !== (a.agentCard ?? null)) why.push(`sends credential ${a.credential} to another address`);
      const old = new Map(((b.tools ?? []) as { name: string; tier: string; match?: string }[]).map((t) => [t.name, t]));
      for (const t of (a.tools ?? []) as { name: string; tier: string; match?: string }[]) {
        const o = old.get(t.name);
        if (!o) why.push(`adds tool ${t.name} (${t.tier})`);
        else if (RANK[t.tier]! < RANK[o.tier]!) why.push(`lowers ${t.name} from ${o.tier} to ${t.tier}`);
        else if ((t.match ?? '') !== (o.match ?? '')) why.push(`changes what ${t.name} matches`);
      }
      const deny = new Set((a.deny ?? []) as string[]);
      for (const d of (b.deny ?? []) as string[]) if (!deny.has(d)) why.push(`drops the deny rule "${d}"`);
      if (before && (b.credential ?? null) !== (a.credential ?? null) && a.credential) why.push(`uses credential ${a.credential}`);
      // where it connects, what it may reach, and the ssh and database rules: any change is for a second person
      // (a new url would receive the server's credential; ssh rules, sudo, paths, production and host keys decide
      // what runs without approval) (security review 0.1, H2)
      for (const f of ['url', 'egress', 'ssh', 'db', 'shell', 'type', 'workdir'] as const) {
        if (json(b[f]) !== json(a[f])) why.push(`changes ${f === 'ssh' ? 'the ssh rules, hosts or keys' : f === 'db' ? 'the database settings' : f}`);
      }
      break;
    }
    case 'Playbook': {
      // a step that core runs (fixed commands, a credential of its own, a change in the cluster) is for a second
      // person, as is any change to such a step or a lower tier: those commands are not checked against the
      // server's tools, the approval of the playbook is their check (security review 0.1, H1)
      const POWER = ['run', 'credential', 'change', 'runBy'] as const;
      type Step = Record<string, unknown> & { id: string; tier: string };
      const old = new Map(((b.steps ?? []) as Step[]).map((x) => [x.id, x]));
      for (const st of (a.steps ?? []) as Step[]) {
        const o = old.get(st.id);
        const strong = POWER.filter((f) => st[f] !== undefined && !(f === 'runBy' && st[f] === 'agent'));
        if (!o) { if (strong.length) why.push(`adds step ${st.id} (${strong.join(', ')})`); continue; }
        const changed = POWER.filter((f) => json(st[f]) !== json(o[f]));
        if (changed.length) why.push(`changes ${changed.join(', ')} of step ${st.id}`);
        if ((RANK[st.tier] ?? 0) < (RANK[o.tier] ?? 0)) why.push(`lowers step ${st.id} from ${o.tier} to ${st.tier}`);
      }
      if (before && (b.agent ?? null) !== (a.agent ?? null)) why.push(`hands the playbook to agent ${String(a.agent)}`);
      break;
    }
    case 'Workspace': {
      if (before && (b.policy ?? 'default') !== (a.policy ?? 'default')) why.push(`switches policy to ${a.policy ?? 'default'}`);
      // local only: switching it on takes effect at once, switching it off lets prompts leave your network again
      const lo = (x: Spec) => (x.models as { localOnly?: boolean } | undefined)?.localOnly === true;
      if (before && lo(b) && !lo(a)) why.push('turns local only off: prompts may go to models outside your network again');
      break;
    }
    // where prompts go (SPEC §5.1.1): a new model server, or another address, kind or key, is for a second person;
    // prices, context sizes and the model list take effect at once
    case 'ModelProvider':
      if (!before) why.push(`a new model server: prompts routed to it go to ${String(a.url)}${a.location === 'external' ? ', outside your network' : ''}`);
      else for (const f of ['url', 'type', 'location', 'credential'] as const) if (json(b[f]) !== json(a[f])) why.push(`changes ${f === 'url' ? `the address to ${String(a.url)}` : f}`);
      break;
    case 'Source':
      if (opts.newConnection) why.push('turns on a connection that was never on');
      break;
    // a cloud account (SPEC §5.18): connecting one is W1, and so is any change of what dop signs in as or to; the
    // title, the environment, how often it is read, its regions and turning it off take effect at once
    case 'CloudAccount': {
      if (!before) { why.push(`connects a${a.provider === 'aws' ? 'n AWS' : ' Google Cloud'} account: dop reads it with short-lived credentials by federation`); break; }
      const ident = (x: Spec) => canon({ provider: x.provider, mode: x.mode ?? 'read-only', aws: x.aws ? { ...(x.aws as Spec), regions: undefined, costExplorer: undefined } : null, gcp: x.gcp ?? null });
      if (ident(b) !== ident(a)) why.push('changes which role, project or identity dop signs in as');
      if ((a.aws as Spec | undefined)?.costExplorer === true && (b.aws as Spec | undefined)?.costExplorer !== true) why.push('reads Cost Explorer (USD 0.01 a call, once a day)');
      if (b.enabled === false && a.enabled !== false) why.push('turns the cloud account on again');
      break;
    }
  }
  return why.length ? { tier: 'W1', why } : { tier: 'now', why: [] };
}

/** An agent's grants that a change widens. */
function widened(before: Doc | undefined, after: Doc): string[] {
  const out: string[] = [];
  const b = spec(before);
  const a = spec(after);
  const tools = new Map(((b.tools ?? []) as AgentTool[]).map((t) => [t.server, new Set(t.allow)]));
  for (const t of (a.tools ?? []) as AgentTool[]) {
    const had = tools.get(t.server);
    const added = t.allow.filter((x) => !had?.has(x));
    if (!had) out.push(`gets tool server ${t.server} (${t.allow.join(', ')})`);
    else if (added.length) out.push(`gets ${added.join(', ')} on ${t.server}`);
  }
  const creds = new Set((b.credentials ?? []) as string[]);
  for (const c of (a.credentials ?? []) as string[]) if (!creds.has(c)) out.push(`gets credential ${c}`);
  if (json(b.spawns) !== json(a.spawns) && ((a.spawns ?? []) as string[]).some((s) => !((b.spawns ?? []) as string[]).includes(s))) out.push('may spawn more agents');
  const lb = (b.limits ?? {}) as { budgetUsd?: number; maxTurns?: number };
  const la = (a.limits ?? {}) as { budgetUsd?: number; maxTurns?: number };
  if ((la.budgetUsd ?? Infinity) > (lb.budgetUsd ?? Infinity) || (la.maxTurns ?? Infinity) > (lb.maxTurns ?? Infinity)) out.push('raises its limits');
  return out;
}

/** What a change means for agents, in short lines ("terraform-specialist gets apply on terraform-cli"). */
export function changesFor(kind: string, name: string, before: Doc | undefined, after: Doc): string[] {
  if (!before) return [`new ${kind} ${name}`];
  const b = spec(before);
  const a = spec(after);
  const out: string[] = [];
  if (kind === 'Agent') {
    out.push(...widened(before, after).map((w) => `${name} ${w}`));
    const at = new Map(((a.tools ?? []) as AgentTool[]).map((t) => [t.server, new Set(t.allow)]));
    for (const t of (b.tools ?? []) as AgentTool[]) {
      const now = at.get(t.server);
      if (!now) out.push(`${name} loses tool server ${t.server}`);
      else for (const x of t.allow) if (!now.has(x)) out.push(`${name} loses ${x} on ${t.server}`);
    }
    for (const c of (b.credentials ?? []) as string[]) if (!((a.credentials ?? []) as string[]).includes(c)) out.push(`${name} loses credential ${c}`);
    if (b.model !== a.model) out.push(`${name} runs on ${a.model}`);
  }
  if ((kind === 'Source' || kind === 'Intake') && (b.enabled !== false) !== (a.enabled !== false)) out.push(`${name} is ${a.enabled === false ? 'off' : 'on'}`);
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (kind === 'Agent' && ['tools', 'credentials', 'model'].includes(k)) continue;
    if ((kind === 'Source' || kind === 'Intake') && k === 'enabled') continue;
    if (json(b[k]) !== json(a[k])) out.push(a[k] === undefined ? `spec.${k} removed` : b[k] === undefined ? `spec.${k} set` : `spec.${k} changed`);
  }
  return out;
}

export interface DiffLine { op: ' ' | '+' | '-'; text: string }

/** A line diff (LCS); long texts are compared as a whole replacement. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before ? before.replace(/\n$/, '').split('\n') : [];
  const b = after.replace(/\n$/, '').split('\n');
  if (a.length * b.length > 250_000) return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))];
  const n = a.length;
  const m = b.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: ' ', text: a[i]! }); i++; j++; }
    else if (L[i + 1]![j]! >= L[i]![j + 1]!) out.push({ op: '-', text: a[i++]! });
    else out.push({ op: '+', text: b[j++]! });
  }
  while (i < n) out.push({ op: '-', text: a[i++]! });
  while (j < m) out.push({ op: '+', text: b[j++]! });
  return out;
}
