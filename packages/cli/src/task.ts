/**
 * `devops-operator task …`: work tickets by hand against the local state store (IMPL M2).
 * Core and node:sqlite are loaded lazily, so the other commands keep working on any Node.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Io } from './commands.js';
import { secretIsSet } from './secret.js';

interface Flags { pos: string[]; f: Record<string, string> }

const BOOL = new Set(['json', 'errors', 'shared', 'dry-run', 'online', 'no-auth', 'scan', 'queue']);
export function parse(args: string[]): Flags {
  const pos: string[] = [];
  const f: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-o' || a === '-f') { f[a.slice(1)] = args[++i] ?? ''; continue; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      f[k] = v ?? (BOOL.has(k) ? 'true' : args[++i] ?? '');
      continue;
    }
    pos.push(a);
  }
  return { pos, f };
}

function table(rows: string[][]): string {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join('  ')).join('\n');
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

export const TASK_HELP = `devops-operator task: work tickets by hand against the local store

usage:
  task new <KEY> <title> [--body text] [--requester who]   take a ticket and drive it as far as it goes
  task list [--state S]                                    tasks of the workspace
  task show <KEY> [-o json] [--errors]                     plan, steps, approvals, watches, recent audit;
                                                           --errors: why steps failed, the evidence and the fix
  task retry <KEY> [step] --by who                         run the failed step of a blocked task again
  task approve <KEY> [step] --by who [--comment text]      approve the step that waits, then continue
  task reject <KEY> [step] --by who --comment text         reject it (the task is blocked)
  task run <KEY>                                           drive one task from where it is
  task resume                                              drive every unfinished task (after a restart)
  task tick                                                probe due watches once (run it from cron or a timer)

common flags:
  --agents <dir>   resource folder (default ./agents)
  --data <dir>     state folder (default ./data); the store is <data>/<workspace>/state.db
  --ws <name>      workspace (default: the only one, or the first)
  --model claude | scripted:<file.json>   (default claude, through the Claude Agent SDK)`;

/** A canned model for demos and tests: triage and report from a JSON file; the plan fills every playbook step. */
function scriptFrom(file: string) {
  const j = JSON.parse(readFileSync(file, 'utf8')) as {
    triage: unknown; report?: unknown; agentText?: string; costUsd?: number;
    /** Tool calls per plan step id, e.g. { "plan": [{ "tool": "run", "input": { "server": "terraform-cli", "command": "terraform fmt -check ." } }] }. */
    agentCalls?: Record<string, { tool: string; input: Record<string, string> }[]>;
  };
  return {
    structured: {
      triage: () => j.triage,
      plan: (req: { schema: unknown }) => ({
        steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: '' })),
        risks: [], rollback: 'revert the change',
      }),
      report: () => j.report ?? { outcome: 'done', summary: 'finished', links: [] },
    },
    agent: (req: { prompt: string }) => {
      const step = /^Plan step ([a-z0-9-]+) /.exec(req.prompt)?.[1];
      return { calls: (step && j.agentCalls?.[step]) || [], text: j.agentText ?? 'ok' };
    },
    costUsd: j.costUsd ?? 0,
  };
}

/** Open a workspace. `exec` builds the real execution path (serve, task run): keyring bridge, workers, egress. */
export async function open(flags: Flags, io: Io, exec?: import('./execution.js').ExecutionConfig) {
  const agents = flags.f.agents ?? 'agents';
  if (!existsSync(agents)) { io.err(`no resource folder ${agents} (use --agents)`); return undefined; }
  const { loadCatalogue } = await import('@devops-operator/resources');
  const cat = loadCatalogue(agents);
  const wss = cat.ofKind('Workspace').map((e) => e.name);
  const ws = flags.f.ws ?? wss[0];
  if (!ws || !wss.includes(ws)) { io.err(`unknown workspace "${ws ?? ''}" (one of ${wss.join(', ') || 'none'})`); return undefined; }
  // once imported, config.db is the source of truth and a broken folder file changes nothing
  const known = existsSync(`${flags.f.data ?? 'data'}/${ws}/config.db`);
  if (!cat.ok && !known) { io.err(`the resources in ${agents} have errors; run: devops-operator validate ${agents}`); return undefined; }
  const core = await import('@devops-operator/core');
  const { openWorkspaceState, openConfigStore } = await import('@devops-operator/state');
  const store = openWorkspaceState(flags.f.data ?? 'data', ws);
  // the catalogue in force: the folder with config.db's versions over it (Settings → Operators, SPEC §5.10.6)
  const config = openConfigStore(flags.f.data ?? 'data', ws);
  let op: import('@devops-operator/core').Operator | undefined;
  const settings = new core.Settings({
    config, store, workspace: ws,
    load: (overrides, o) => loadCatalogue(agents, { overrides, ...(o?.folder === false ? { folder: false } : {}) }),
    importFolder: { from: agents },
    apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op?.resumeSource(n, by) ?? [], waitingOnSources: () => op?.waitingOnSources() ?? new Map() },
    secrets: secretIsSet(ws, flags.f.allow),
  });
  if (!settings.catalogue.ok) {
    io.err(`the resources with the saved settings have errors: ${settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`).join(' | ')}`);
    store.close(); config.close();
    return undefined;
  }
  const m = flags.f.model ?? 'claude';
  let model;
  if (m === 'claude') {
    // the Claude route comes from the workspace's ModelConfig (subscription when none says otherwise)
    const route = ((settings.catalogue.ofKind('ModelConfig')[0]?.resource?.spec as { route?: string } | undefined)?.route ?? 'subscription') as import('@devops-operator/core').ClaudeRoute;
    const warn = core.routeWarning(route);
    if (warn) io.err(`warning: ${warn}`);
    model = new core.AgentSdkModel({ route });
  }
  else if (m === 'none') model = new core.ScriptedModel({ structured: {}, agent: () => { throw new Error('this command runs no model'); } } as never); // settings only
  else if (m.startsWith('scripted:')) model = new core.ScriptedModel(scriptFrom(m.slice(9)) as never);
  else { io.err(`unknown --model ${m} (claude or scripted:<file.json>)`); store.close(); config.close(); return undefined; }
  const events: string[] = [];
  const watcher = new core.Watcher({
    store,
    deps: { fetch: (_svc, url, init) => fetch(url, init) },
    notify: (e) => { events.push(`watch ${e.watch} ${e.outcome}: ${e.what}: ${e.summary} (${e.task})`); },
    workspace: ws,
  });
  let x: import('./execution.js').Execution | undefined;
  if (exec) {
    const { execution } = await import('./execution.js');
    x = await execution(exec, { workspace: ws, store, catalogue: settings.catalogue }, io);
    if (!x) { store.close(); config.close(); return undefined; }
  }
  // workers are configured for this install (compose.workers.yaml) but this command is not serve: never run on this host
  const hostless = !x && !!process.env.DOP_DOCKER;
  const refuse: import('@devops-operator/core').Runner = async () => ({ code: 126, signal: null, stdout: '', stderr: 'commands run only in workers: let serve run this ticket', truncated: false, timedOut: false, ms: 0 });
  op = new core.Operator({
    store, catalogue: settings.catalogue, model, workspace: ws, watcher,
    ...(x?.broker ? { broker: x.broker } : {}), ...(x?.workers ? { workers: x.workers } : {}), ...(hostless ? { runner: refuse } : {}),
  });
  if (x) { const o = op; x.onEgressDenied = (d) => o.recordEgressDenial(d); }
  return { store, op, watcher, events, ws, settings, config, exec: x, hostless };
}

function outcome(key: string, o: { state: string } & Record<string, unknown>): string {
  switch (o.state) {
    case 'AwaitingApproval': return `${key}: waiting for approval of step ${o.step} (approvers: ${(o.approvers as string[]).join(', ') || 'any'}${o.fourEyes ? ', four eyes' : ''})\n  devops-operator task approve ${key} ${o.step} --by <you>`;
    case 'Clarifying': return `${key}: questions for the requester:\n${(o.questions as string[]).map((q, i) => `  ${i + 1}. ${q}`).join('\n')}`;
    case 'Waiting': return `${key}: step ${o.step} waits on watch ${o.watch} (${o.what}); no tokens until it ends`;
    case 'Done': case 'Failed': {
      const r = o.report as { summary?: string } | undefined;
      return `${key}: ${o.state}${r?.summary ? ` — ${r.summary}` : ''}`;
    }
    default: return `${key}: ${o.state}${o.reason ? ` — ${o.reason}` : ''}`;
  }
}

const at = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** `task show --errors`: per failed step the cause and the fix, then the evidence. */
export function renderErrors(key: string, e: import('@devops-operator/core').TaskErrors): string {
  const out: string[] = [];
  if (!e.steps.length && !e.commands.length && !e.egress.length && !e.credentials.length) return `${key}: no errors recorded`;
  for (const s of e.steps) {
    const d = s.diagnosis;
    out.push(`step ${s.step}: ${d ? `${d.cause} (${d.system}${d.action ? `: ${d.action}` : ''}${d.resource ? ` on ${d.resource}` : ''}${d.principal ? ` as ${d.principal}` : ''})` : (s.reason ?? 'failed')}`);
    if (d) out.push(`  fix: ${d.fix}`);
    for (const f of s.failures.slice(-3)) {
      out.push(`  $ ${f.argv.join(' ')}   (exit ${f.code}, ${at(f.at)})`);
      for (const line of f.excerpt.split('\n').slice(-6)) out.push(`    ${line}`);
    }
  }
  if (e.commands.length) {
    out.push('', 'failed commands');
    for (const c of e.commands.slice(-10)) out.push(`  ${at(c.at)}  exit ${c.code}${c.cause ? ` ${c.cause}` : ''}  ${c.argv.join(' ')}`);
  }
  if (e.egress.length) {
    out.push('', 'refused hosts (egress)');
    for (const x of e.egress) out.push(`  ${at(x.at)}  ${x.host}:${x.port}  ${x.why}`);
  }
  if (e.credentials.length) {
    out.push('', 'credentials');
    for (const c of e.credentials) out.push(`  ${at(c.at)}  ${c.kind} ${c.credential}: ${c.why ?? c.error ?? ''}`);
  }
  if (e.retries.length) {
    out.push('', 'retries');
    for (const r of e.retries) out.push(`  ${at(r.at)}  ${r.step} by ${r.by}`);
  }
  if (e.steps.length) out.push('', `after the fix: devops-operator task retry ${key} --by <you>`);
  return out.join('\n');
}

export async function task(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help') { io.out(TASK_HELP); return 0; }
  const fl = parse(rest);
  const known = ['new', 'list', 'show', 'approve', 'reject', 'run', 'resume', 'tick', 'retry'];
  if (!known.includes(sub)) { io.err(`unknown task command "${sub}"\n\n${TASK_HELP}`); return 2; }
  const need = (n: number, usage: string) => { if (fl.pos.length < n) { io.err(`usage: devops-operator task ${usage}`); return false; } return true; };
  if (sub === 'new' && !need(2, 'new <KEY> <title> [--body text] [--requester who]')) return 2;
  if (['show', 'run'].includes(sub) && !need(1, `${sub} <KEY>`)) return 2;
  if (sub === 'retry') {
    if (!need(1, 'retry <KEY> [step] --by who')) return 2;
    if (!fl.f.by) { io.err('retry needs --by <who>: a retry is recorded with a name'); return 2; }
  }
  if (['approve', 'reject'].includes(sub)) {
    if (!need(1, `${sub} <KEY> [step] --by who`)) return 2;
    if (!fl.f.by) { io.err(`${sub} needs --by <who>: approvals are recorded with a name`); return 2; }
    if (sub === 'reject' && !fl.f.comment) { io.err('reject needs --comment <why>'); return 2; }
  }

  const w = await open(fl, io);
  if (!w) return 2;
  const { store, op, watcher, events } = w;
  try {
    const key = fl.pos[0]!;
    const known = () => { if (store.getTask(key)) return true; io.err(`task ${key} not found`); return false; };
    switch (sub) {
      case 'new': {
        const t = op.intake({ key, title: fl.pos.slice(1).join(' '), ...(fl.f.body ? { body: fl.f.body } : {}), ...(fl.f.requester ? { requester: fl.f.requester } : {}) }, 'cli');
        if (!t) { io.err(`${key} was taken before; use: devops-operator task run ${key}`); return 1; }
        if (fl.f.queue !== undefined || w.hostless) { io.out(`${key}: queued; serve picks it up on its next tick`); return 0; }
        io.out(outcome(key, await op.run(key) as never));
        return 0;
      }
      case 'run': {
        if (!known()) return 1;
        io.out(outcome(key, await op.run(key) as never));
        return 0;
      }
      case 'resume': {
        const all = await op.resumeAll();
        if (!Object.keys(all).length) io.out('nothing to resume');
        for (const [k, o] of Object.entries(all)) io.out(outcome(k, o as never));
        return 0;
      }
      case 'tick': {
        const ended = await watcher.tick();
        for (const e of events) io.out(e);
        const woken = [...new Set(ended.map((e) => e.task))];
        for (const k of woken) io.out(outcome(k, await op.run(k) as never));
        if (!ended.length) io.out(`${store.listWatches({ status: 'active' }).length} watches active, none ended`);
        return 0;
      }
      case 'list': {
        const tasks = store.listTasks({ workspace: w.ws, ...(fl.f.state ? { states: [fl.f.state as never] } : {}) });
        if (!tasks.length) { io.out('no tasks'); return 0; }
        const rows = [['KEY', 'STATE', 'PLAYBOOK', 'ENV', 'TIER', 'SPENT', 'UPDATED', 'TITLE']];
        for (const t of tasks) rows.push([t.key, t.state, t.playbook ?? '-', t.env ?? '-', t.tier ?? '-', `$${store.spent(t.key).task.toFixed(2)}`, ago(t.updated), t.title]);
        io.out(table(rows));
        return 0;
      }
      case 'retry': {
        if (!known()) return 1;
        try {
          io.out(outcome(key, await op.retry(key, fl.f.by!, fl.pos[1]) as never));
        } catch (e) { io.err((e as Error).message); return 1; }
        return 0;
      }
      case 'show': {
        if (!known()) return 1;
        if (fl.f.errors !== undefined) {
          const e = op.errors(key);
          if (fl.f.o === 'json') { io.out(JSON.stringify(e, null, 2)); return 0; }
          io.out(renderErrors(key, e));
          return 0;
        }
        const t = store.getTask(key)!;
        const plan = store.getPlan(key);
        const steps = store.getSteps(key, plan?.version);
        const watches = store.listWatches({ task: key });
        const audit = store.auditRows(1, 100_000).filter((r) => r.task === key);
        if (fl.f.o === 'json') {
          io.out(JSON.stringify({ task: t, plan, steps, approvals: plan ? plan.steps.map((s) => store.getApproval(key, s.id, plan.version)).filter(Boolean) : [], watches, spent: store.spent(key).task, audit: audit.slice(-20) }, null, 2));
          return 0;
        }
        io.out(`${t.key}  ${t.title}\nstate ${t.state} · playbook ${t.playbook ?? '-'} · env ${t.env ?? '-'} · tier ${t.tier ?? '-'} · spent $${store.spent(key).task.toFixed(2)}${t.requester ? ` · requester ${t.requester}` : ''}`);
        if (plan) {
          io.out(`\nplan v${plan.version} (${plan.hash.slice(0, 12)})`);
          const by = new Map(steps.map((s) => [s.step, s]));
          const rows = [['STEP', 'TIER', 'STATE', 'APPROVAL', 'DOES']];
          for (const s of plan.steps) {
            const a = store.getApproval(key, s.id, plan.version);
            rows.push([s.id, s.tier, by.get(s.id)?.state ?? 'pending', a ? `${a.decision} by ${a.by}` : '-', s.do]);
          }
          io.out(table(rows));
        }
        if (watches.length) {
          io.out('\nwatches');
          const rows = [['ID', 'KIND', 'STATUS', 'STEP', 'NEXT', 'LAST']];
          for (const x of watches) rows.push([String(x.id), x.kind, x.status, x.step ?? '-', x.status === 'active' ? new Date(x.nextAt).toISOString().slice(11, 19) : '-', String((x.result as { summary?: string } | undefined)?.summary ?? '-')]);
          io.out(table(rows));
        }
        io.out('\nrecent');
        for (const r of audit.slice(-10)) io.out(`  ${new Date(r.at).toISOString().slice(0, 19)}  ${r.actor.padEnd(12)} ${r.kind}`);
        return 0;
      }
      case 'approve': case 'reject': {
        if (!known()) return 1;
        const plan = store.getPlan(key);
        const step = fl.pos[1] ?? store.getSteps(key, plan?.version).find((s) => s.state === 'awaiting-approval')?.step;
        if (!step) { io.err(`${key} has no step waiting for approval`); return 1; }
        try {
          op.approve(key, step, fl.f.by!, sub === 'approve' ? 'approved' : 'rejected', fl.f.comment);
        } catch (e) { io.err((e as Error).message); return 1; }
        io.out(`${key}/${step} ${sub === 'approve' ? 'approved' : 'rejected'} by ${fl.f.by}`);
        io.out(outcome(key, await op.run(key) as never));
        return 0;
      }
    }
    return 2;
  } finally {
    store.close();
  }
}
