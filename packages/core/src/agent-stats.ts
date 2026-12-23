/**
 * How an agent does (owner 2026-12-22: "по агенту собирается статистика — может, какие-то инструкции неэффективны"):
 * plain code over the task history, no model, $0. Its runs are the tasks of its recipes (the Playbooks that name it)
 * in the last `days`: how they ended, verify, rework, people's corrections and rejections, asks, spend and time, per
 * recipe and per version of the agent (its pin, which hashes the instructions too: a change shows as before/after),
 * and the tools it used or was refused. Findings flag weak spots by rules; each has a suggested change that a person
 * opens and saves through the normal config path (nothing here changes anything).
 */
import type { Agent, Catalogue, Playbook } from '@devops-operator/resources';
import { entryKey } from '@devops-operator/resources';
import type { StateStore, Task } from '@devops-operator/state';

const DAY = 86_400_000;

export interface RunSum { runs: number; done: number; failed: number; cancelled: number; open: number; success: number | null; usd: number; perRun: number | null; medianMs: number | null }
export interface RecipeStats extends RunSum {
  recipe: string;
  title: string;
  verify: { runs: number; pass: number };
  rework: number;
  rejected: number;
  asks: number;
  /** Per step: how often it ended failed or blocked, how often a person rejected it. */
  steps: { step: string; failed: number; rejected: number; retried: number }[];
}
export interface VersionStats extends RunSum { version: string; first: number; last: number }
export interface StatsFinding { id: string; severity: 'low' | 'medium' | 'high'; text: string; action: { label: string; href: string } }
export interface AgentStats extends RunSum {
  agent: string;
  days: number;
  verify: { runs: number; pass: number };
  rework: number;
  rejected: number;
  asks: number;
  tokens: number;
  recipes: RecipeStats[];
  versions: VersionStats[];
  tools: { allowed: { server: string; allow: string }[]; used: Record<string, number>; denied: Record<string, number> };
  findings: StatsFinding[];
}

const median = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const pct = (a: number, b: number): number | null => (b ? Math.round((100 * a) / b) : null);

/** A tool as the model called it (mcp__server__verb, server.verb, server:verb or the verb alone) against one allow entry. */
export function toolMatches(tool: string, server: string, allow: string): boolean {
  const parts = tool.split(/__|[.:/]/).filter(Boolean);
  const verb = parts.at(-1) ?? tool;
  const onServer = parts.length < 2 || parts.includes(server);
  if (!onServer) return false;
  if (allow === '*') return true;
  if (allow.endsWith('*')) return verb.startsWith(allow.slice(0, -1));
  return verb === allow;
}

export function agentStats(o: { store: StateStore; catalogue: Catalogue; workspace: string; agent: string; now: number; days?: number }): AgentStats {
  const days = o.days ?? 30;
  const from = o.now - days * DAY;
  const a = o.catalogue.find('Agent', o.agent, o.workspace);
  if (!a?.resource) throw new Error(`no agent "${o.agent}"`);
  const spec = (a.resource as Agent).spec;
  const recipes = o.catalogue.entries.filter((e) => e.kind === 'Playbook' && e.resource && (e.resource as Playbook).spec.agent === o.agent && (!e.workspace || e.workspace === o.workspace))
    .map((e) => e.resource as Playbook);
  const names = new Set(recipes.map((p) => p.metadata.name));
  const tasks = o.store.listTasks({ workspace: o.workspace }).filter((t) => t.playbook && names.has(t.playbook) && t.created >= from);
  const pinKeys = [entryKey('Agent', o.agent, o.workspace), entryKey('Agent', o.agent)];

  type One = { t: Task; outcome: 'done' | 'failed' | 'cancelled' | 'open'; usd: number; ms: number | null; verify: boolean | null; rework: number; rejected: { step: string }[]; asked: boolean; failedSteps: string[]; retried: string[]; tokens: number; version: string };
  const one = (t: Task): One => {
    const rows = o.store.auditOf(['task.state', 'task.stopped', 'verify', 'step.retry', 'verify.retry', 'step.replan', 'task.retriage', 'approval.rejected', 'step.blocked', 'model.usage'], { task: t.key });
    const stopped = rows.some((r) => r.kind === 'task.stopped');
    const outcome = t.state === 'Done' ? 'done' : t.state === 'Failed' ? (stopped ? 'cancelled' : 'failed') : 'open';
    const verifies = rows.filter((r) => r.kind === 'verify');
    const last = verifies.at(-1);
    const data = (r: { data?: unknown }) => (r.data ?? {}) as Record<string, unknown>;
    const ended = outcome === 'open' ? null : t.updated - t.created;
    return {
      t, outcome, usd: o.store.spent(t.key).task, ms: ended, verify: last ? data(last).pass === true : null,
      rework: rows.filter((r) => ['step.retry', 'verify.retry', 'step.replan', 'task.retriage'].includes(r.kind)).length,
      rejected: rows.filter((r) => r.kind === 'approval.rejected').map((r) => ({ step: String(data(r).step ?? '') })),
      asked: rows.some((r) => r.kind === 'task.state' && data(r).to === 'Clarifying'),
      failedSteps: rows.filter((r) => r.kind === 'step.blocked').map((r) => String(data(r).step ?? '')),
      retried: rows.filter((r) => r.kind === 'step.retry').map((r) => String(data(r).step ?? '')),
      tokens: rows.filter((r) => r.kind === 'model.usage').reduce((s, r) => { const u = data(r); return s + Number(u.inputTokens ?? 0) + Number(u.outputTokens ?? 0) + Number(u.cacheReadTokens ?? 0) + Number(u.cacheWriteTokens ?? 0); }, 0),
      version: pinKeys.map((k) => t.pins?.[k]).find(Boolean)?.slice(0, 12) ?? 'unknown',
    };
  };
  const all = tasks.map(one);
  const sum = (xs: One[]): RunSum => {
    const done = xs.filter((x) => x.outcome === 'done').length;
    const failed = xs.filter((x) => x.outcome === 'failed').length;
    const usd = xs.reduce((s, x) => s + x.usd, 0);
    return { runs: xs.length, done, failed, cancelled: xs.filter((x) => x.outcome === 'cancelled').length, open: xs.filter((x) => x.outcome === 'open').length,
      success: pct(done, done + failed), usd: Math.round(usd * 1e4) / 1e4, perRun: xs.length ? Math.round((usd / xs.length) * 1e4) / 1e4 : null, medianMs: median(xs.map((x) => x.ms).filter((m): m is number => m !== null)) };
  };
  const extra = (xs: One[]) => ({
    verify: { runs: xs.filter((x) => x.verify !== null).length, pass: xs.filter((x) => x.verify === true).length },
    rework: xs.filter((x) => x.rework > 0).length,
    rejected: xs.reduce((s, x) => s + x.rejected.length, 0),
    asks: xs.filter((x) => x.asked).length,
  });
  const byRecipe: RecipeStats[] = recipes.map((p) => {
    const xs = all.filter((x) => x.t.playbook === p.metadata.name);
    const steps = p.spec.steps.map((s) => ({ step: s.id, failed: xs.filter((x) => x.failedSteps.includes(s.id)).length, rejected: xs.reduce((n, x) => n + x.rejected.filter((r) => r.step === s.id).length, 0), retried: xs.filter((x) => x.retried.includes(s.id)).length }));
    return { recipe: p.metadata.name, title: p.spec.title || p.metadata.name, ...sum(xs), ...extra(xs), steps };
  });
  const vmap = new Map<string, One[]>();
  for (const x of [...all].sort((p, q) => p.t.created - q.t.created)) vmap.set(x.version, [...(vmap.get(x.version) ?? []), x]);
  const versions: VersionStats[] = [...vmap].map(([version, xs]) => ({ version, first: xs[0]!.t.created, last: xs.at(-1)!.t.created, ...sum(xs) }));

  // tools: what it is allowed, what it called, what it was refused (the sessions of its tasks)
  const used: Record<string, number> = {};
  const denied: Record<string, number> = {};
  for (const x of all) {
    for (const ev of o.store.sessionEvents(x.t.key, { limit: 5000 })) {
      if (ev.kind === 'tool') used[ev.text] = (used[ev.text] ?? 0) + 1;
      else if (ev.kind === 'denied') { const tool = String((ev.data as { tool?: string } | undefined)?.tool ?? ev.text.split(':')[0]); denied[tool] = (denied[tool] ?? 0) + 1; }
    }
  }
  const allowed = (spec.tools ?? []).flatMap((t) => t.allow.map((v) => ({ server: t.server, allow: v })));

  // findings: weak spots by rules, each with a change for a person to open
  const findings: StatsFinding[] = [];
  const agentEdit = `#config/Agent/${encodeURIComponent(o.agent)}${a.workspace ? '' : '/shared'}/edit`;
  const recipeEdit = (n: string) => { const e = o.catalogue.find('Playbook', n, o.workspace); return `#config/Playbook/${encodeURIComponent(n)}${e?.workspace ? '' : '/shared'}/edit`; };
  for (const r of byRecipe) {
    for (const s of r.steps) {
      if (r.runs >= 3 && s.failed / r.runs >= 0.3) findings.push({ id: `step-fails:${r.recipe}:${s.step}`, severity: s.failed / r.runs >= 0.5 ? 'high' : 'medium', text: `Step “${s.step}” of ${r.title} ended blocked in ${s.failed} of ${r.runs} runs.`, action: { label: 'Open the recipe', href: recipeEdit(r.recipe) } });
      if (s.rejected + s.retried >= 3) findings.push({ id: `step-corrected:${r.recipe}:${s.step}`, severity: 'medium', text: `People rejected or retried step “${s.step}” of ${r.title} ${s.rejected + s.retried} times: its words may ask for the wrong thing.`, action: { label: 'Open the recipe', href: recipeEdit(r.recipe) } });
    }
  }
  // spend per run rising: the newer half against the older half
  const ended = all.filter((x) => x.outcome !== 'open').sort((p, q) => p.t.created - q.t.created);
  if (ended.length >= 6) {
    const half = ended.length >> 1;
    const avg = (xs: One[]) => xs.reduce((s, x) => s + x.usd, 0) / xs.length;
    const [old, recent] = [avg(ended.slice(0, half)), avg(ended.slice(half))];
    if (old > 0 && recent >= old * 1.5) findings.push({ id: 'spend-rising', severity: 'medium', text: `Spend per run went up from $${old.toFixed(2)} to $${recent.toFixed(2)}.`, action: { label: 'Look at the limits', href: agentEdit } });
  }
  // success dropped after the instructions (the agent's version) changed
  const known = versions.filter((v) => v.version !== 'unknown');
  if (known.length >= 2) {
    const [prev, cur] = known.slice(-2) as [VersionStats, VersionStats];
    if (prev.success !== null && cur.success !== null && cur.done + cur.failed >= 3 && cur.success <= prev.success - 20) {
      findings.push({ id: 'version-worse', severity: 'high', text: `Success fell from ${prev.success}% to ${cur.success}% after the agent changed (version ${cur.version}).`, action: { label: 'Compare and revert', href: agentEdit } });
    }
  }
  // only when its sessions were kept: no tool event at all says nothing about which tools it needs
  if (all.length >= 5 && Object.keys(used).length) {
    for (const t of allowed) if (!Object.keys(used).some((u) => toolMatches(u, t.server, t.allow))) {
      findings.push({ id: `unused:${t.server}:${t.allow}`, severity: 'low', text: `${t.allow} on ${t.server} is allowed but was not used in ${all.length} runs: trim it?`, action: { label: 'Trim the tools', href: agentEdit } });
    }
  }
  for (const [tool, n] of Object.entries(denied)) if (n >= 3) findings.push({ id: `denied:${tool}`, severity: 'medium', text: `${tool} was refused ${n} times: add it, with a proposal, if the work needs it.`, action: { label: 'Propose the tool', href: agentEdit } });

  return { agent: o.agent, days, ...sum(all), ...extra(all), tokens: all.reduce((s, x) => s + x.tokens, 0), recipes: byRecipe, versions, tools: { allowed, used, denied }, findings };
}
