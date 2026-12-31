/**
 * `dop task …`: work tickets by hand against the local state store (IMPL M2).
 * Core and the store are loaded lazily, so the other commands start fast.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from './commands.js';
import { askCore, type InCore } from './core-door.js';
import { secretIsSet } from './secret.js';
import { USERS_SEAL_MARK, fileSeal, storeKey, storeKeyPath } from './store-key.js';

interface Flags { pos: string[]; f: Record<string, string> }

const BOOL = new Set(['json', 'errors', 'shared', 'dry-run', 'online', 'no-auth', 'scan', 'queue', 'stdin', 'rotate', 'revoke', 'receiver', 'knowledge', 'no-pollers', 'all-groups', 'include-key', 'force', 'help']);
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

export const TASK_HELP = `dop task: work tickets by hand against the local store

usage:
  task new <KEY> <title> [--body text] [--requester who]   take a ticket and drive it as far as it goes
           [--queue]                                       only queue it: serve runs it (always so with workers)
  task list [--state S]                                    tasks of the workspace
  task show <KEY> [-o json] [--errors]                     plan, steps, approvals, watches, recent audit;
                                                           --errors: why steps failed, the evidence and the fix
  task retry <KEY> [step] --by who                         run the failed step of a blocked task again
  task approve <KEY> [step] --by who [--roles a,b] [--comment text]
                                                           approve the step that waits, then continue
  task reject <KEY> [step] --by who [--roles a,b] --comment text
                                                           reject it (the task is blocked)
  task run <KEY>                                           drive one task from where it is
  task resume                                              drive every unfinished task (after a restart)
  task tick                                                probe due watches once (run it from cron or a timer)

common flags:
  --agents <dir>   resource folder (default ./agents)
  --data <dir>     state folder (default ./data); the store is <data>/<workspace>/kurwa
  --ws <name>      workspace (default: the only one, or the first)
  --store-key <f>  key of the credential store (connection help)
  --model claude   the model (default claude, through the Claude Agent SDK)`;

/** A canned model for tests (the scripted test fixture): triage and report from a JSON file; the plan fills every playbook step. */
function scriptFrom(file: string) {
  const j = JSON.parse(readFileSync(file, 'utf8')) as {
    triage: unknown; report?: unknown; agentText?: string; agentTextAfter?: string; costUsd?: number;
    /** Tool calls per plan step id, e.g. { "plan": [{ "tool": "run", "input": { "server": "terraform-cli", "command": "terraform fmt -check ." } }] }. */
    agentCalls?: Record<string, { tool: string; input: Record<string, string> }[]>;
    /** The answer text per "chat:<words>" key of agentCalls. */
    agentTexts?: Record<string, string>;
    /** Suggest answers: the answers it gives (answer_questions), and the lookups before them. */
    askSuggest?: unknown[];
    askSuggestCalls?: { tool: string; input: Record<string, string> }[];
    /** Knowledge from answers (knowledge-answers.ts): the facts it splits an answer into. */
    answerFacts?: unknown[];
    /** A source or an imported document read for facts (knowledge-sources.ts, knowledge-doc-import.ts): the facts it states. */
    sourceFacts?: unknown[];
  };
  return {
    structured: {
      triage: () => j.triage,
      plan: (req: { schema: unknown }) => ({
        steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: '' })),
        risks: [], rollback: 'revert the change',
      }),
      report: (req: { system?: string }) => (j.answerFacts && /A person answered questions/.test(req.system ?? '') ? { facts: j.answerFacts }
        : j.sourceFacts && /one DOCUMENT a person gave as a source/.test(req.system ?? '') ? { facts: j.sourceFacts } : j.report ?? { outcome: 'done', summary: 'finished', links: [] }),
    },
    agent: (req: { prompt: string; role?: string; use?: string; tools?: { name: string }[] }) => {
      // Suggest answers (ask-suggest.ts): the scripted answers through its answer_questions tool
      if (req.use === 'suggest' && req.tools?.some((t) => t.name === 'answer_questions')) return { calls: [...(j.askSuggestCalls ?? []), { tool: 'answer_questions', input: { answers: JSON.stringify(j.askSuggest ?? []) } }], text: '' };
      // after a person approved an SSH command the chat goes on with "(core) … approved …": chatAfter, when given, is that turn
      if (req.role === 'chat') {
        const after = j.agentCalls?.chatAfter && (req.prompt.split('Their new question:\n\n').at(-1) ?? '').startsWith('(core) ');
        if (after) return { calls: j.agentCalls!.chatAfter!, text: j.agentTextAfter ?? j.agentText ?? 'ok' };
        // "chat:<words>": the calls for the latest question that has these words (the prompt ends with it)
        const keyed = Object.keys(j.agentCalls ?? {}).filter((k) => k.startsWith('chat:')).map((k) => [k, req.prompt.lastIndexOf(k.slice(5))] as const).filter(([, at]) => at >= 0).sort((a, b) => b[1] - a[1]);
        const k = keyed[0]?.[0];
        return { calls: (k && j.agentCalls?.[k]) || j.agentCalls?.chat || [], text: (k && j.agentTexts?.[k]) || j.agentText || 'ok' };
      }
      const step = /^Plan step ([a-z0-9-]+) /.exec(req.prompt)?.[1];
      return { calls: (step && j.agentCalls?.[step]) || [], text: j.agentText ?? 'ok' };
    },
    costUsd: j.costUsd ?? 0,
  };
}

/** The Claude route of the workspace's own ModelConfig. */
export function modelRoute(cat: import('@devops-operator/resources').Catalogue, ws: string): string | undefined {
  const name = (cat.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined)?.spec.model;
  const e = name ? cat.find('ModelConfig', name, ws) : cat.ofKind('ModelConfig').find((x) => !x.workspace || x.workspace === ws);
  return (e?.resource?.spec as { route?: string } | undefined)?.route;
}

/**
 * Every profile name: the Workspaces of the resource folder, then the profiles made in Settings → Profiles (the
 * registry file in the data root) whose data exists. A name in both is the folder's.
 */
export async function profilesKnown(agents: string, data: string, o: { archived?: boolean } = {}): Promise<{ folder: string[]; made: string[]; archived: string[]; aliases: Record<string, string> }> {
  const { loadCatalogue } = await import('@devops-operator/resources');
  const wsEntries = existsSync(agents) ? loadCatalogue(agents).ofKind('Workspace') : [];
  const folder = wsEntries.map((e) => e.name);
  // former names (spec.aliases) → the profile; a name that is a profile of its own is never an alias
  const aliases: Record<string, string> = {};
  for (const e of wsEntries) for (const a of (e.resource as { spec?: { aliases?: string[] } } | undefined)?.spec?.aliases ?? []) if (!folder.includes(a) && !aliases[a]) aliases[a] = e.name;
  const { profileRegistry } = await import('@devops-operator/core');
  const { profileDataExists } = await import('@devops-operator/state');
  let made: string[] = [];
  let archived: string[] = [];
  try {
    const r = profileRegistry(data).read();
    archived = Object.keys(r.archived);
    made = r.profiles.map((p) => p.name).filter((n) => !folder.includes(n) && profileDataExists(`${data}/${n}`) && (o.archived || !archived.includes(n)));
  } catch { /* no registry, or a broken one: doctor says so */ }
  for (const m of made) delete aliases[m];
  return { folder, made, archived, aliases };
}

/** Open a workspace. `exec` builds the real execution path (serve, task run): keyring bridge, workers, egress. */
export async function open(flags: Flags, io: Io, exec?: import('./execution.js').ExecutionConfig, opts: { noHost?: boolean; /** serve opens it: wait for the store's lease (a one-shot command does not wait). */ serve?: boolean; /** Tests: how psql and mysql run (a fake), and where names resolve. */ db?: { exec?: import('@devops-operator/core').DbExec; resolve?: (host: string) => Promise<string[]> } } = {}) {
  const agents = flags.f.agents ?? 'agents';
  if (!existsSync(agents)) { io.err(`no resource folder ${agents} (use --agents)`); return undefined; }
  const { loadCatalogue } = await import('@devops-operator/resources');
  const known0 = await profilesKnown(agents, flags.f.data ?? 'data', { archived: true });
  const wss = [...known0.folder, ...known0.made];
  // a former name of a profile (Workspace spec.aliases) opens the profile itself
  const asked = flags.f.ws;
  const ws = asked ? (wss.includes(asked) ? asked : known0.aliases[asked]) : wss[0];
  if (!ws || !wss.includes(ws)) { io.err(`unknown workspace "${asked ?? ''}" (one of ${wss.join(', ') || 'none'})`); return undefined; }
  const cat = loadCatalogue(agents);
  // a renamed profile: the data of its former name moves to its name first (SPEC §9.1.7)
  const renamed: import('@devops-operator/core').ProfileRenameResult[] = [];
  {
    const { renamePending, renameProfileData } = await import('@devops-operator/core');
    const data = flags.f.data ?? 'data';
    const doc = cat.find('Workspace', ws)?.resource as unknown as (Record<string, unknown> & { spec?: { aliases?: string[] } }) | undefined;
    for (const a of doc?.spec?.aliases ?? []) {
      if (!renamePending(data, a, ws)) continue;
      try {
        const r = renameProfileData({ dataRoot: data, from: a, to: ws, masterKey: () => storeKey(storeKeyPath(flags.f['store-key']), data)(false), workspaceDoc: doc!, log: (x) => io.err(x) });
        if (r) renamed.push(r);
      } catch (e) { io.err(`profile ${ws}: ${(e as Error).message}`); return undefined; }
    }
  }
  // once imported, the store is the source of truth and a broken folder file changes nothing
  const known = (await import('@devops-operator/state')).profileDataExists(`${flags.f.data ?? 'data'}/${ws}`);
  if (!cat.ok && !known) { io.err(`the resources in ${agents} have errors; run: dop admin validate ${agents}`); return undefined; }
  const core = await import('@devops-operator/core');
  const { openProfileState, openProfileConfig, connectionStoreFor, peopleStoreFor, moveProfileKey, profileMaster } = await import('@devops-operator/state');
  const store = openProfileState(flags.f.data ?? 'data', ws, opts.serve ? {} : { waitLeaseMs: 0 });
  for (const r of renamed) store.audit({ actor: 'core', kind: 'profile.renamed', data: { workspace: ws, from: r.from, to: r.to, state: r.state, config: r.config, backups: r.backups.map((b) => b.split('/').pop()) } });
  // the catalogue in force: the folder with the store's versions over it (Settings → Operators, SPEC §5.10.6)
  const config = openProfileConfig(flags.f.data ?? 'data', ws);
  let op: import('@devops-operator/core').Operator | undefined;
  const installKey = storeKey(storeKeyPath(flags.f['store-key']), flags.f.data ?? 'data');
  // a key of its own for each profile (issue 574): serve gives it one at its first start with the store key (or ends a
  // move a stop left half done); every secret and seal of the profile derives from it from then on
  if (opts.serve) {
    try {
      const m = installKey(false);
      if (m) {
        const mv = moveProfileKey(config, ws, () => m);
        if (mv.moved) io.err(`profile ${ws}: a key of its own (${mv.connections} connections, ${mv.people} people, ${mv.roles} roles sealed again)`);
        const files = core.resealProfileFiles(join(flags.f.data ?? 'data', ws), config, m);
        if (files && Object.values(files).some(Boolean)) io.err(`profile ${ws}: sign-in files sealed under its key (${Object.entries(files).filter(([, n]) => n).map(([f, n]) => `${f} ${n}`).join(', ')})`);
      }
    } catch (e) { io.err(`profile ${ws}: no key of its own yet, it keeps the store key: ${(e as Error).message}`); }
  }
  const masterKey = profileMaster(config, installKey);
  const stored = connectionStoreFor(config, ws, masterKey);
  // the people who sign in with a code: in the store, their seeds under the same key (the older api-users.json read in once)
  // the older file is sealed by serve at its first start with the key (issue 578): then an entry without its seal is
  // never taken in, so a seed and roles written into the store by hand make nobody
  const people = new core.People({ store: peopleStoreFor(config, ws, masterKey), legacyPath: join(flags.f.data ?? 'data', ws, 'api-users.json'), label: `devops-operator ${ws}`,
    legacySeal: fileSeal(masterKey, config, USERS_SEAL_MARK, !!opts.serve),
    refused: (names) => store.audit({ actor: 'core', kind: 'people.legacy.refused', data: { workspace: ws, names, why: 'no seal that holds: written without the store key' } }) });
  const settings = new core.Settings({
    config, store, workspace: ws,
    load: (overrides, o) => loadCatalogue(agents, { overrides, ...(o?.folder === false ? { folder: false } : {}) }),
    importFolder: { from: agents },
    apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op?.resumeSource(n, by) ?? [], waitingOnSources: () => op?.waitingOnSources() ?? new Map() },
    secrets: secretIsSet(ws, flags.f.allow), connections: (n) => !!stored.get(n),
  });
  // one redactor for the stored connections and the monitoring reads: a secret seen by one is removed by both
  const connRedact = core.makeRedactor();
  const connections = new core.ConnectionService({
    connections: stored, store, workspace: ws, catalogue: () => settings.catalogue, redact: connRedact,
    ...(exec && existsSync(exec.keyring) ? { keyring: new core.SocketKeyring(exec.keyring) } : {}),
  });
  core.setWorkspaceAliases(ws, (settings.catalogue.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined)?.spec.aliases);
  if (!settings.catalogue.ok) {
    io.err(`the resources with the saved settings have errors: ${settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`).join(' | ')}`);
    store.close(); config.close();
    return undefined;
  }
  const m = flags.f.model ?? 'claude';
  let model;
  if (m === 'claude') {
    // the Claude route comes from the workspace's ModelConfig (subscription when none says otherwise)
    const route = (modelRoute(settings.catalogue, ws) ?? 'subscription') as import('@devops-operator/core').ClaudeRoute;
    const warn = core.routeWarning(route);
    if (warn) io.err(`warning: ${warn}`);
    // the profile's own Claude sign-in (never another profile's); what Claude Code says of it is the profile's Claude state
    model = new core.AgentSdkModel({ route, auth: () => connections.claudeEnv(), onSignIn: (e) => connections.noteClaudeSignIn(e) });
  }
  else if (m === 'none') model = new core.ScriptedModel({ structured: {}, agent: () => { throw new Error('this command runs no model'); } } as never); // settings only
  else if (m.startsWith('scripted:')) model = new core.ScriptedModel(scriptFrom(m.slice(9)) as never);
  else { io.err(`unknown --model ${m} (use claude)`); store.close(); config.close(); return undefined; }
  // own models and routing (SPEC §5.1.1): every call goes through the router, which sends it to Claude or to a
  // ModelProvider by the routes in force; with no ModelProvider and no route it hands each call to Claude unchanged
  if (m !== 'none') model = new core.RoutedModel({ claude: model, catalogue: () => settings.catalogue, workspace: ws, key: (c, u) => connections.modelKey(c, u), store, log: (l) => io.err(l) });
  const events: string[] = [];
  // what the code-only components did (the Pollers page); serve gives it to the loop, Slack and the API
  const pollers = new core.Pollers({ store, workspace: ws });
  const watcher = new core.Watcher({
    store, pollers,
    deps: { fetch: (_svc, url, init) => fetch(url, init) },
    // GitHub and Jira waits sign in with the one stored connection of that service, if there is one
    signIn: (service) => connections.watchSignIn(service),
    notify: (e) => { events.push(`watch ${e.watch} ${e.outcome}: ${e.what}: ${e.summary} (${e.task})`); },
    workspace: ws,
  });
  let x: import('./execution.js').Execution | undefined;
  if (exec) {
    const { execution } = await import('./execution.js');
    x = await execution(exec, { workspace: ws, store, catalogue: settings.catalogue, connections, localOnly: () => core.modelsInForce(settings.catalogue, ws).localOnly }, io);
    if (!x) { store.close(); config.close(); return undefined; }
  }
  // workers are configured for this install (compose.workers.yaml, or pods: DOP_WORKERS=kubernetes) but this command
  // is not serve: never run on this host
  const { workersConfigured, isNative } = await import('./execution.js');
  // a profile made while serve runs with workers shares none of them: it plans, and runs nothing on this host
  // a native dop (dop local up --native) never runs a command on this host: with no container engine, sandbox agents are off
  const nativeOff = isNative() && !x?.workers;
  const hostless = (!x && workersConfigured()) || !!opts.noHost || nativeOff;
  const refused = (stderr: string) => ({ code: 126, signal: null, stdout: '', stderr, truncated: false, timedOut: false, ms: 0 });
  const refuse: import('@devops-operator/core').Runner = async () => refused(opts.noHost
    ? `profile ${ws} shares no workers with the other profiles of this serve: run it in a serve of its own (--ws ${ws}) with its own workers`
    : nativeOff ? `sandbox agents are off: ${core.nativeRuntime()?.sandbox.why ?? 'no container engine for this user'}; a native dop never runs commands on this host`
      : 'commands run only in workers: let serve run this ticket');
  // without workers a command runs as core's own user, who can read the store's key and core's environment
  const signInToken = !!process.env.DOP_TOKEN?.trim();
  const guarded: import('@devops-operator/core').Runner = async (argv, opts) => (signInToken || stored.list().length
    ? refused('commands run only in workers once core holds credentials (stored connections or DOP_TOKEN): set up workers (compose.workers.yaml, or --workers kubernetes in a cluster)')
    : core.runArgv(argv, opts));
  const kube = core.inCluster();
  // databases (sql_query): psql and mysql run in a db-runner container or pod per call (never in core), the stored
  // login on its stdin
  const dbExec = opts.db?.exec ?? x?.dbRunner?.exec;
  const db = new core.DbService({
    store, workspace: ws, catalogue: () => settings.catalogue, login: (c, f) => connections.database(c, f), ...(dbExec ? { exec: dbExec } : {}), ...(opts.db?.resolve ? { resolve: opts.db.resolve } : {}),
  });
  // the team's own monitoring (SPEC §5.10.15): read-only, nothing until a monitoring connection is stored
  const monitoring = new core.MonitoringService({ source: connections.monitoring(), store, workspace: ws, catalogue: () => settings.catalogue, redact: connRedact });
  // the knowledge of this profile (SPEC §5.6): in its own store
  const knowledge = store.knowledge(ws);
  // other clusters through the DOP Cluster Agent (SPEC §5.10.16); DOP_CLUSTER_AGENTS=off: none
  const clusters = process.env.DOP_CLUSTER_AGENTS === 'off' ? undefined : new core.ClusterHub({
    store, path: `${flags.f.data ?? 'data'}/${ws}/clusters.json`, workspace: ws, know: () => knowledge,
    audit: (actor, kind, data) => store.audit({ actor, kind, data }), ...(process.env.DOP_CLUSTER_AGENT_IMAGE ? { image: process.env.DOP_CLUSTER_AGENT_IMAGE } : {}),
    log: (s) => io.err(`${ws}: ${s}`),
  });
  // dop link (SPEC §9.1.9): people's laptops run their tasks' commands with credentials that stay there; the registry
  // (names only, no key) in the profile's links.json, so a restarted core shows the links reconnecting
  // delegation of link credentials to colleagues: off unless the profile's Policy turns links.delegation on
  const delegation = () => {
    const cat = settings.catalogue;
    const w = cat.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined;
    return (cat.find('Policy', w?.spec.policy ?? 'default', ws)?.resource as import('@devops-operator/resources').Policy | undefined)?.spec.links?.delegation === true;
  };
  const links = new core.LinkHub({ workspace: ws, path: `${flags.f.data ?? 'data'}/${ws}/links.json`, audit: (actor, kind, data) => store.audit({ actor, kind, data }), log: (s) => io.err(`${ws}: ${s}`), delegation });
  const reads: import('@devops-operator/core').ReadDeps = { ...(kube ? { kube } : {}), gitea: (c, f) => connections.gitea(c, f), db, monitoring, ...(clusters ? { clusters } : {}) };
  // DOP_REMOTE_WORKERS_CLUSTER: Fleet → Workers reads the remote pool through that cluster's agent while it is connected
  const poolCluster = process.env.DOP_REMOTE_WORKERS_CLUSTER;
  if (x && clusters && poolCluster && exec?.remote) { const ns = exec.remote.namespace; x.poolVia = () => (clusters.connected(poolCluster) ? { cluster: poolCluster, reader: clusters.reader(poolCluster, ns) } : undefined); }
  op = new core.Operator({
    store, catalogue: settings.catalogue, model, workspace: ws, watcher, knowledge,
    ...(x?.broker ? { broker: x.broker } : {}), ...(x?.workers ? { workers: x.workers } : {}), runner: hostless ? refuse : guarded, reads, links, modelKey: (c, t) => connections.forAgent(c, t).value,
    ssh: { runner: core.opensshRunner(), key: (c: string, t: string) => connections.forAgent(c, t).value },
    // DOP_TWO_PERSON (checked by serve already): the two-person rule where the Policy does not say
    ...((): { twoPerson?: boolean } => { try { const v = core.parseTwoPerson(process.env.DOP_TWO_PERSON); return v === undefined ? {} : { twoPerson: v }; } catch { return {}; } })(),
  });
  if (x) { const o = op; x.onEgressDenied = (d) => o.recordEgressDenial(d); }
  // claudeModel: the model is Claude (not a scripted one of a test): the profile's Claude state means something
  return { model, claudeModel: m === 'claude', store, op, watcher, pollers, events, ws, settings, config, connections, reads, exec: x, hostless, knowledge, clusters, people, links };
}

function outcome(key: string, o: { state: string } & Record<string, unknown>): string {
  switch (o.state) {
    case 'AwaitingApproval': return `${key}: waiting for approval of step ${o.step} (approvers: ${(o.approvers as string[]).join(', ') || 'any'}${o.fourEyes ? ', four eyes' : ''})\n  dop task approve ${key} ${o.step} --by <you>`;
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
  if (e.steps.length) out.push('', `after the fix: dop task retry ${key} --by <you>`);
  return out.join('\n');
}

export async function task(args: string[], io: Io, o: { core?: InCore } = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help') { io.out(TASK_HELP); return 0; }
  const fl = parse(rest);
  const known = ['new', 'list', 'show', 'approve', 'reject', 'run', 'resume', 'tick', 'retry'];
  if (!known.includes(sub)) { io.err(`unknown task command "${sub}"\n\n${TASK_HELP}`); return 2; }
  const need = (n: number, usage: string) => { if (fl.pos.length < n) { io.err(`usage: dop task ${usage}`); return false; } return true; };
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

  // a new task beside a running core: core takes it in and its loop works on it; the other commands work on a task
  // themselves, which only one process can
  if (o.core && sub !== 'new') { io.err(`core does not run "task ${sub}"`); return 2; }
  if (!o.core && sub === 'new') { const code = await askCore(fl.f.data ?? 'data', 'task', args, io); if (code !== undefined) return code; }
  const w = o.core?.w ?? await open(fl, io);
  if (!w) return 2;
  const { store, op, watcher, events } = w;
  try {
    const key = fl.pos[0]!;
    const known = () => { if (store.getTask(key)) return true; io.err(`task ${key} not found`); return false; };
    switch (sub) {
      case 'new': {
        const t = op.intake({ key, title: fl.pos.slice(1).join(' '), ...(fl.f.body ? { body: fl.f.body } : {}), ...(fl.f.requester ? { requester: fl.f.requester } : {}) }, 'cli');
        if (!t) { io.err(`${key} was taken before; use: dop task run ${key}`); return 1; }
        if (o.core || fl.f.queue !== undefined || w.hostless) { io.out(`${key}: queued; serve picks it up on its next tick`); return 0; }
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
          // --roles: the approver roles of --by (as the dashboard knows them from sign-in); without it the name itself
          const roles = fl.f.roles ? [fl.f.by!, ...fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean)] : undefined;
          op.approve(key, step, fl.f.by!, sub === 'approve' ? 'approved' : 'rejected', fl.f.comment, roles);
        } catch (e) { io.err((e as Error).message); return 1; }
        io.out(`${key}/${step} ${sub === 'approve' ? 'approved' : 'rejected'} by ${fl.f.by}`);
        io.out(outcome(key, await op.run(key) as never));
        return 0;
      }
    }
    return 2;
  } finally {
    if (!o.core) store.close();
  }
}
