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

/**
 * W1 for config: any Policy or Credential, an Agent that widens its tools or credentials, a ToolServer that lowers a
 * tool's tier, adds or widens a tool or drops a deny rule, a Workspace that changes its policy, and a Source connection
 * that was never on (decided by the caller, which knows the history).
 */
export function configTier(kind: string, before: Doc | undefined, after: Doc, opts: { newConnection?: boolean } = {}): ConfigTier {
  const why: string[] = [];
  const b = spec(before);
  const a = spec(after);
  switch (kind) {
    case 'Policy': why.push('a Policy change'); break;
    case 'Credential': why.push(before ? 'a Credential change' : 'a new Credential'); break;
    case 'Agent': why.push(...widened(before, after)); break;
    case 'ToolServer': {
      // a new server gives nobody anything: granting it to an agent is the W1 step
      if (!before) break;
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
      break;
    }
    case 'Workspace':
      if (before && (b.policy ?? 'default') !== (a.policy ?? 'default')) why.push(`switches policy to ${a.policy ?? 'default'}`);
      break;
    case 'Source':
      if (opts.newConnection) why.push('turns on a connection that was never on');
      break;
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
