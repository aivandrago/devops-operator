/**
 * `dop admin doctor`: is this install ready to work (SPEC §12)? One line per check: ok, warn or fail, and the
 * command that fixes it. Exit 1 when anything fails; warnings do not stop a dry-run.
 */
import { recordMode } from '@devops-operator/state';
import { askCore } from './core-door.js';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import type { Io } from './commands.js';
import { modelRoute, open, parse, profilesKnown } from './task.js';

export const DOCTOR_HELP = `dop admin doctor: check the install before the first run

usage:
  doctor [--online] [--model claude]

checks: Node, resources, config, the store writable, the audit chain, sign-in (users, tokens,
DOP_TOKEN, solo owner mode), the model route and its credentials, secrets, intakes, pollers (inline, or poller pods), operators, workers (Docker through the
docker-proxy, or pods), the egress proxy, the keyring bridge (it must answer), autonomy.

--online also makes one read-only call over HTTPS to: every stored connection (Jira, Linear, Slack, GitHub,
Gitea, AWS, …: the same call as "Test" in Connections → All sign-ins, recorded the same way), Jira and Slack
intakes read from the keychain, the Claude API of the model route, and A2A tool servers.

common flags: --agents <dir> --data <dir> --ws <name>`;

type Level = 'ok' | 'warn' | 'fail';

/** The entries of a profile's JSON list file: on disk, or in the profile's record in the record mode. */
const count = async (path: string): Promise<number> => {
  const { profileFile } = await import('@devops-operator/state');
  try { return (JSON.parse(profileFile(path).read() ?? '[]') as unknown[]).length; } catch { return 0; }
};

/** The entries of a profile's poller tokens (name and roles only, never a hash). */
const pollerTokenRoles = async (path: string): Promise<{ name: string; roles: string[] }[]> => {
  const { profileFile } = await import('@devops-operator/state');
  try { return (JSON.parse(profileFile(path).read() ?? '[]') as { name: string; roles?: string[] }[]).map((e) => ({ name: e.name, roles: e.roles ?? [] })); } catch { return []; }
};

/** The poller groups, as tokens name them (role group:<g>). */
const GROUPS = ['intakes', 'sources', 'checks'] as const;

/**
 * SPEC §5.22.7: a token of its own for each part. A shared poller token (core's DOP_POLLER_TOKEN_FILE, or a token of
 * poller-tokens.json with the role pollers and no group) still works, for compose on a laptop; doctor warns about it
 * and prints the commands that move to one token per part.
 */
export function pollerTokenChecks(env: NodeJS.ProcessEnv, tokens: { name: string; roles: string[] }[]): [Level, string, string][] {
  const out: [Level, string, string][] = [];
  if (env.DOP_POLLER_TOKEN_FILE) {
    out.push(['warn', 'pollers', `DOP_POLLER_TOKEN_FILE: one token opens every group and the receiver. Move to one token per part: set DOP_POLLER_TOKENS_DIR=<dir> on core (it makes the files ${GROUPS.join(', ')} and receiver there, 0600), start each poller with --token-file <dir>/<group> and the receiver with --token-file <dir>/receiver, then remove DOP_POLLER_TOKEN_FILE and restart core (compose.pollers.yaml and kubernetes/pollers/ do it this way)${env.DOP_POLLER_TOKENS_DIR ? '; DOP_POLLER_TOKENS_DIR is set already: only remove DOP_POLLER_TOKEN_FILE once no part reads it' : ''}`]);
  }
  for (const t of tokens.filter((x) => x.roles.includes('pollers') && !x.roles.some((r) => r.startsWith('group:')))) {
    const cmds = GROUPS.map((g) => `dop admin api token add-poller ${t.name}-${g} --groups ${g}`);
    if (t.roles.includes('receiver')) cmds.push(`dop admin api token add-poller ${t.name}-receiver --receiver --no-pollers`);
    out.push(['warn', 'pollers', `poller token ${t.name} opens every group${t.roles.includes('receiver') ? ' and the receiver' : ''}. Make one per part: ${cmds.join('; ')}; give each pod its own; then dop admin api token rm-poller ${t.name}`]);
  }
  return out;
}

/** GET /_ping on the Docker API: a unix socket path or tcp://host:port. */
function dockerPing(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tcp = /^tcp:\/\/([^:/]+):(\d+)/.exec(host);
    const req = http.request({
      ...(tcp ? { host: tcp[1], port: Number(tcp[2]) } : { socketPath: host.replace(/^unix:\/\//, '') }),
      path: '/_ping', method: 'GET', timeout: 3000,
    }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

/**
 * Workers as pods: is core in a cluster, may it run pods and exec in them in the workers namespace, does a NetworkPolicy
 * hold the workers there, and do they have the egress proxy. `endpoint` is for tests; by default the own cluster.
 */
export async function podWorkerChecks(namespace: string, pull: string, toolbox: string, egressUrl: string | undefined, env: NodeJS.ProcessEnv, endpoint?: import('@devops-operator/core').KubeEndpoint, dbRunner?: string): Promise<[Level, string, string][]> {
  const core = await import('@devops-operator/core');
  const ep = endpoint ?? core.inClusterEndpoint(env);
  if (!ep) return [['fail', 'workers', '--workers kubernetes, but core does not run in a cluster with a service account']];
  const pods = new core.KubePods({ endpoint: ep, namespace });
  const r: [Level, string, string][] = [];
  try {
    const missing = await pods.missingAccess({ db: !!dbRunner });
    if (missing.length) r.push(['fail', 'workers', `pods in namespace ${namespace}: core may not ${missing.join(', ')} (apply the workers Role and RoleBinding)`]);
    else r.push(['ok', 'workers', `pods of ${toolbox} in namespace ${namespace} (pull ${pull}): core may create, exec in and delete them`]);
    if (dbRunner && !missing.length) r.push(['ok', 'databases', `sql_query: a pod of ${dbRunner} per call, its egress only to the database (a NetworkPolicy per run)`]);
  } catch (e) {
    return [['fail', 'workers', `the Kubernetes API does not answer: ${(e as Error).message}`]];
  }
  const np = await pods.networkPolicies().catch(() => undefined);
  if (np === undefined) r.push(['warn', 'network', `cannot list the NetworkPolicies of ${namespace}: check that one lets workers reach only the egress proxy and DNS`]);
  else if (!np.length) r.push(['fail', 'network', `no NetworkPolicy in ${namespace}: worker pods could reach anything; apply the workers NetworkPolicy`]);
  else r.push(['ok', 'network', `NetworkPolicy in ${namespace}: ${np.join(', ')}`]);
  r.push(egressUrl ? ['ok', 'egress', `workers use ${egressUrl}`] : ['warn', 'egress', 'worker pods without the egress proxy reach nothing outside: give --egress and --egress-url']);
  return r;
}

/**
 * In-cluster kubeconfig credentials (cluster: in-cluster): may core mint a token of each one's ServiceAccount? A
 * SelfSubjectAccessReview per credential, nothing is minted. `endpoint` is for tests; by default the own cluster.
 */
export async function kubeTokenChecks(catalogue: import('@devops-operator/resources').Catalogue, workspace: string, env: NodeJS.ProcessEnv, endpoint?: import('@devops-operator/core').KubeEndpoint): Promise<[Level, string, string][]> {
  const creds = catalogue.ofKind('Credential').filter((e) => e.workspace === workspace && e.resource)
    .map((e) => ({ name: e.name, spec: (e.resource as unknown as { spec: { type: string; cluster?: string; kubeServiceAccount?: string } }).spec }))
    .filter((c) => c.spec.type === 'kubeconfig' && c.spec.cluster === 'in-cluster');
  if (!creds.length) return [];
  const core = await import('@devops-operator/core');
  const ep = endpoint ?? core.inClusterEndpoint(env);
  if (!ep) return creds.map((c) => ['fail', 'kubeconfig', `${c.name}: cluster in-cluster, but core does not run in a cluster with a service account`]);
  const r: [Level, string, string][] = [];
  for (const c of creds) {
    const sa = c.spec.kubeServiceAccount ?? '';
    try {
      const a = await core.canMintToken(ep, sa);
      r.push(a.allowed
        ? ['ok', 'kubeconfig', `${c.name}: core may mint short tokens of ${sa}`]
        : ['fail', 'kubeconfig', `${c.name}: core may not mint tokens of ${sa}: dop kube token-manifest ${sa} | kubectl apply -f -`]);
    } catch (e) {
      r.push(['fail', 'kubeconfig', `${c.name}: ${(e as Error).message}`]);
    }
  }
  return r;
}

/**
 * Profiles: those of the folder and those made in Settings → Profiles (profiles.json in the data root). A name in both
 * is the folder's: the registry entry is not used. The file holds no secret but says who may do what: 0600.
 */
export async function profileChecks(agents: string, data: string, say: (l: Level, what: string, detail: string) => void): Promise<void> {
  const file = join(data, 'profiles.json');
  if (!existsSync(file)) return;
  let made: string[] = [];
  try { made = ((JSON.parse(readFileSync(file, 'utf8')) as { profiles?: { name: string }[] }).profiles ?? []).map((p) => p.name); } catch (e) {
    say('fail', 'profiles', `${file} does not read: ${(e as Error).message}`);
    return;
  }
  const k = await profilesKnown(agents, data, { archived: true });
  const both = made.filter((n) => k.folder.includes(n));
  const lost = made.filter((n) => !k.folder.includes(n) && !k.made.includes(n));
  if (both.length) say('warn', 'profiles', `${both.join(', ')} ${both.length === 1 ? 'is' : 'are'} in the resource folder and in ${file}: the folder's Workspace is used; remove ${both.length === 1 ? 'it' : 'them'} from one of the two`);
  if (lost.length) say('warn', 'profiles', `${lost.join(', ')} in ${file} without data in ${data}: not served`);
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) say('warn', 'profiles', `${file} is readable by others (${mode.toString(8)}): chmod 600 ${file}`);
  if (!both.length && !lost.length) say('ok', 'profiles', `${k.folder.length} in the folder, ${k.made.length} made in Settings → Workspace → Profiles${k.archived.length ? `, ${k.archived.length} archived` : ''}`);
}

/** Paths that are not writable by this process (missing ones are not listed: the store creates them). */
export function writable(paths: string[]): string[] {
  return paths.filter((p) => {
    if (!existsSync(p)) return false;
    try { accessSync(p, constants.W_OK); return false; } catch { return true; }
  });
}

/**
 * Does the keyring bridge answer? Asks for an item no allow file lists: "not-allowed" (or "not-found") is the answer
 * of a working bridge, and no value is ever returned. A bridge that drops the connection (another uid) times out.
 */
export async function keyringAnswers(path: string, ws: string, timeoutMs = 3000): Promise<string | undefined> {
  const { SocketKeyring, KeyringError } = await import('@devops-operator/core');
  try {
    await new SocketKeyring(path, timeoutMs).get(ws, 'doctor-probe', 'doctor');
    return undefined;
  } catch (e) {
    if (e instanceof KeyringError && ['not-allowed', 'not-found', 'locked'].includes(e.code)) return undefined;
    const m = (e as Error).message;
    return /did not answer/.test(m) ? `${m} (on Linux it lets in only its own user: run core as that uid)` : m;
  }
}

async function reach(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000), redirect: 'manual' });
    return r.status < 500 ? undefined : `HTTP ${r.status}`;
  } catch (e) { return (e as Error).message; }
}

export async function doctor(args: string[], io: Io, env: NodeJS.ProcessEnv = process.env, o: { inCore?: boolean } = {}): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(DOCTOR_HELP); return 0; }
  // a running core that keeps its record in the embedded store is the only one that can open it: it looks itself
  if (!o.inCore) { const code = await askCore(fl.f.data ?? 'data', 'doctor', args, io, env); if (code !== undefined) return code; }
  const lines: [Level, string, string][] = [];
  const say = (l: Level, what: string, detail: string) => { lines.push([l, what, detail]); io.out(`${l.padEnd(5)}${what.padEnd(12)}${detail}`); };

  const [maj, min] = process.versions.node.split('.').map(Number) as [number, number];
  if (maj > 22 || (maj === 22 && min >= 13)) say('ok', 'node', `${process.versions.node}`);
  else say('fail', 'node', `${process.versions.node}; devops-operator needs Node 22.13 or newer`);

  // the workspace: resources, settings, state (open() prints what is wrong itself)
  const quiet: Io = { out: () => undefined, err: (s) => { if (!s.startsWith('warning:')) io.err(s); } };
  const w = await open({ ...fl, f: { ...fl.f, model: 'none' } }, quiet);
  if (!w) {
    say('fail', 'resources', `cannot open the workspace; run: dop admin validate ${fl.f.agents ?? 'agents'}`);
    return 1;
  }
  const data = fl.f.data ?? 'data';
  try {
    const rows = w.settings.resources();
    const bad = rows.filter((r) => r.status !== 'Ready');
    say(bad.length ? 'fail' : 'ok', 'resources', `${rows.length - bad.length} ready${bad.length ? `, invalid: ${bad.map((r) => `${r.kind}/${r.name}`).join(', ')}` : ''} in workspace ${w.ws}`);
    const d = w.settings.drift();
    if (!w.settings.storeMode) say('warn', 'config', 'the folder is still the base layer; make the store the source of truth: dop admin config import');
    else if (d.differs.length || d.newInFolder.length) say('warn', 'config', `the folder differs from what is in force: ${[...d.differs, ...d.newInFolder].join(', ')} (config apply -f <folder> --dry-run)`);
    else say('ok', 'config', 'the store is the source of truth, the folder matches');
    await profileChecks(fl.f.agents ?? 'agents', data, say);

    // state and audit chain
    const v = w.store.verifyAudit();
    say(v.ok ? 'ok' : 'fail', 'state', v.ok ? `${join(data, w.ws)}: audit chain ok (${v.rows} rows)` : `audit chain BROKEN at row ${v.brokenAt}: ${v.reason}`);
    // on the cluster the folder has only the local files
    const ro = writable([join(data, w.ws), ...(recordMode(env) === 'kurwa' ? [] : [join(data, w.ws, 'kurwa')])]);
    say(ro.length ? 'fail' : 'ok', 'storage', ro.length ? `not writable: ${ro.join(', ')} (core runs as uid ${process.getuid?.() ?? '?'}; give it the data folder)` : recordMode(env) === 'kurwa' ? 'the data folder is writable' : 'the embedded store is writable');

    // who can sign in
    const users = await count(join(data, w.ws, 'api-users.json'));
    const tokens = await count(join(data, w.ws, 'api-tokens.json'));
    const given = env.DOP_TOKEN?.trim();
    if (given && given.length < 32) say('fail', 'sign-in', `DOP_TOKEN has ${given.length} characters; it needs 32 or more (openssl rand -base64 48)`);
    else if (users + tokens || given) say('ok', 'sign-in', `${users} user(s) with a code, ${tokens} token(s)${given ? `, DOP_TOKEN as ${env.DOP_TOKEN_NAME || 'admin'}` : ''}`);
    else say('warn', 'sign-in', `nobody is set up: serve prints a new token at each start; keep one with DOP_TOKEN, or add a person: dop admin api user add <name> --ws ${w.ws}`);
    // solo owner mode (DOP_SOLO_OWNER): on only while the one person who signs in with a code is that name
    if (env.DOP_SOLO_OWNER?.trim()) {
      const { soloState } = await import('@devops-operator/core');
      let people: string[] = [];
      const { profileFile } = await import('@devops-operator/state');
      try { people = (JSON.parse(profileFile(join(data, w.ws, 'api-users.json')).read() ?? '[]') as { name: string }[]).map((u) => u.name); } catch { /* nobody */ }
      const st = soloState(env.DOP_SOLO_OWNER, people);
      say(st.on ? 'ok' : 'warn', 'solo', st.on ? `solo owner mode: on for ${st.owner} (they may approve their own changes, with a typed confirmation)` : `DOP_SOLO_OWNER is set, but solo owner mode is off: ${st.why}`);
    }

    // the two-person rule (DOP_TWO_PERSON; the Policy's approvals.twoPerson wins where it is set)
    if (env.DOP_TWO_PERSON?.trim()) {
      const { parseTwoPerson } = await import('@devops-operator/core');
      try {
        const v = parseTwoPerson(env.DOP_TWO_PERSON);
        say('ok', 'approvals', v === false ? 'DOP_TWO_PERSON=false: any person signed in with a code approves any change, their own too (unless the Policy sets approvals.twoPerson)' : 'DOP_TWO_PERSON=true: a W1 change waits for a second person');
      } catch (e) { say('fail', 'approvals', (e as Error).message); }
    }

    // the licence (DOP_LICENCE_CHECK=1): trial days, the licence's end, or read-only
    if (env.DOP_LICENCE_CHECK === '1') {
      const { licenceState } = await import('@devops-operator/core');
      const l = licenceState({ dataRoot: data, env });
      if (l.mode === 'licensed') say(l.daysLeft > 30 ? 'ok' : 'warn', 'licence', `${l.terms.customer} until ${l.terms.expires} (${l.daysLeft} days left)`);
      else if (l.mode === 'trial') say(l.daysLeft > 7 ? 'ok' : 'warn', 'licence', `trial: ${l.daysLeft} day(s) left; then read-only until a licence is installed (dop admin licence install <file>)`);
      else if (l.mode === 'expired') say('fail', 'licence', `read-only: ${l.why}`);
    }

    // the model
    const model = fl.f.model ?? env.DOP_MODEL ?? 'claude';
    let claudeRoute: string | undefined;
    if (model.startsWith('scripted:')) {
      const file = model.slice(9);
      say(existsSync(file) ? 'warn' : 'fail', 'model', existsSync(file) ? `scripted test fixture (${file}): no Claude` : `no such file ${file}`);
    } else {
      const route = (modelRoute(w.settings.catalogue, w.ws) ?? 'subscription');
      claudeRoute = route;
      const need: Record<string, string[]> = {
        subscription: ['CLAUDE_CODE_OAUTH_TOKEN'], api: ['ANTHROPIC_API_KEY'],
        bedrock: ['CLAUDE_CODE_USE_BEDROCK'], vertex: ['CLAUDE_CODE_USE_VERTEX'],
      };
      let stored: Record<string, string> = {};
      try { stored = w.connections.claudeEnv(); } catch (e) { say('fail', 'model', (e as Error).message); }
      const missing = (need[route] ?? []).filter((k) => !env[k] && !stored[k]);
      if (missing.length) say('fail', 'model', `Claude route ${route} needs ${missing.join(', ')}${route === 'subscription' ? ' (run: claude setup-token)' : ''}`);
      else say('ok', 'model', `Claude, route ${route}`);
      const core = await import('@devops-operator/core');
      const extra = core.routeWarning(route as import('@devops-operator/core').ClaudeRoute, env);
      if (extra) say('warn', 'model', extra);
    }

    // secrets of the credentials this workspace uses (names only)
    const secrets = rows.filter((r) => r.secret);
    const unset = secrets.filter((r) => r.secret!.set === false);
    if (!secrets.length) say('ok', 'secrets', 'no credential has a source');
    else if (unset.length) say('warn', 'secrets', `not set: ${unset.map((r) => `${r.secret!.item} (${r.secret!.command})`).join('; ')}`);
    else say('ok', 'secrets', `${secrets.length} secret(s) set`);

    // ticket intakes: is there a credential to read them with
    for (const i of w.connections.intakes()) if (i.type !== 'slack') say(i.connected ? 'ok' : 'warn', 'intake', `${i.name} (${i.type}): ${i.connected ? i.note : `not read yet, ${i.note} (Connections → All sign-ins)`}`);

    // pollers: in core, or in poller pods; the last time core changed who runs them (a fallback is never silent)
    const pmode = env.DOP_POLLERS || 'inline';
    if (pmode !== 'inline' && pmode !== 'external') say('fail', 'pollers', `DOP_POLLERS is "${pmode}": inline or external`);
    else if (pmode === 'inline') say('ok', 'pollers', 'inline: core runs every poller itself');
    else {
      const last = new Map<string, { kind: string; data: Record<string, unknown>; at: number }>();
      for (const r of w.store.auditOf(['pollers.external', 'pollers.fallback'])) last.set(String((r.data as { group?: string }).group), { kind: r.kind, data: r.data as Record<string, unknown>, at: r.at });
      const kept = await pollerTokenRoles(join(data, w.ws, 'poller-tokens.json'));
      const hasToken = !!env.DOP_POLLER_TOKEN_FILE || !!env.DOP_POLLER_TOKENS_DIR || kept.length > 0;
      if (!hasToken) say('fail', 'pollers', 'external, but no poller token: set DOP_POLLER_TOKENS_DIR (one token per part), or make one: dop admin api token add-poller <name> --groups <group>');
      // SPEC §5.22.7: a token of its own for each part; the shared one is for a laptop
      for (const [l, what, d] of pollerTokenChecks(env, kept)) say(l, what, d);
      for (const g of ['intakes', 'sources', 'checks']) {
        const r = last.get(g);
        const when = r ? new Date(r.at).toISOString().slice(0, 16).replace('T', ' ') : '';
        if (!r) say('warn', 'pollers', `${g}: external, no poller pod has said hello yet (core runs them itself 60 s after its start)`);
        else if (r.kind === 'pollers.fallback') say('warn', 'pollers', `${g}: core runs them itself since ${when} UTC: ${String(r.data.why ?? 'no poller pod')}`);
        else say('ok', 'pollers', `${g}: poller pod ${String(r.data.pod)} since ${when} UTC`);
      }
    }
    // the knowledge worker (SPEC §5.22.8): inline, its own process, or off; a silent process leaves the items waiting
    const kmode = env.DOP_KNOWLEDGE_WORKER || 'inline';
    if (!['inline', 'external', 'off'].includes(kmode)) say('fail', 'knowledge worker', `DOP_KNOWLEDGE_WORKER is "${kmode}": inline, external or off`);
    else if (kmode === 'inline') say('ok', 'knowledge worker', 'inline: core scores new knowledge items itself (read-only looks, no model)');
    else if (kmode === 'off') say('warn', 'knowledge worker', 'off: nothing is scored; new knowledge items wait under To review');
    else {
      const hello = w.store.auditOf(['knowledge.worker.hello']).filter((r) => (r.data as { workspace?: string }).workspace === w.ws).at(-1);
      if (!env.DOP_KNOWLEDGE_TOKEN_FILE && !env.DOP_POLLER_TOKENS_DIR) say('fail', 'knowledge worker', 'external, but no token: set DOP_KNOWLEDGE_TOKEN_FILE, or make one: dop admin api token add-poller <name> --knowledge');
      say(hello ? 'ok' : 'warn', 'knowledge worker', hello ? `external: process ${String((hello.data as { pod?: string }).pod)} said hello at ${new Date(hello.at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'external, no worker process has said hello yet: the items wait, nothing is added without a score');
    }
    if (pmode === 'external') {
      const pe = env.DOP_POLLER_EGRESS || 'direct';
      if (pe === 'proxy') say(env.DOP_EGRESS && (env.DOP_POLLER_EGRESS_URL || env.DOP_EGRESS_URL) ? 'ok' : 'fail', 'pollers', env.DOP_EGRESS ? 'egress: poller pods reach their services only through core\'s egress proxy, to the hosts of their assignment' : 'DOP_POLLER_EGRESS=proxy needs core\'s egress proxy: set DOP_EGRESS and DOP_EGRESS_URL');
      else if (pe !== 'direct') say('fail', 'pollers', `DOP_POLLER_EGRESS is "${pe}": direct or proxy`);
    }

    // operators: what is on
    const ops = w.settings.list();
    say('ok', 'operators', ops.length ? ops.map((o) => `${o.name} ${o.enabled ? 'on' : 'off'}`).join(', ') : 'only devops-operator');

    // how work is done: workers through the docker-proxy, the egress proxy, the keyring bridge (what serve would use)
    const { executionConfig } = await import('./execution.js');
    const x = executionConfig(fl.f, env);
    if (typeof x === 'string') say('fail', 'workers', x);
    else {
      if (x.kubernetes) {
        for (const [level, what, text] of await podWorkerChecks(x.kubernetes.namespace, x.kubernetes.pull, x.toolbox, x.egress?.url, env, undefined, x.dbRunner?.image)) say(level, what, text);
        if (!x.toolbox.includes('@sha256:')) say('warn', 'toolbox', `${x.toolbox} is not pinned by digest: pin it (DOP_TOOLBOX=…@sha256:…) so every worker runs the image you checked`);
      } else if (!x.docker && env.DOP_NATIVE === '1') say('fail', 'native', `no container engine for uid ${process.getuid?.() ?? '?'}: sandbox agents are off (chat agents still work); a native dop never runs commands on this host. ${env.DOP_WORKER_ENGINE_PROBLEM ?? 'Start rootless Podman (systemctl --user enable --now podman.socket) or Docker for this user, then dop local up --native'}`);
      else if (!x.docker) say('warn', 'workers', 'none: commands run on this host with no credentials; dry-run and development only (compose.workers.yaml, --docker, or --workers kubernetes in a cluster)');
      else {
        const up = await dockerPing(x.docker);
        say(up ? 'ok' : 'fail', 'workers', `${x.docker}${up ? `, image ${x.toolbox}, network ${x.network}` : ': Docker does not answer'}`);
        if (env.DOP_NATIVE === '1') {
          // a native dop: the engine of this user, its folders checked as core mounts them
          say(up ? 'ok' : 'fail', 'native', `${env.DOP_WORKER_ENGINE === 'podman' ? `Podman${env.DOP_WORKER_ROOTLESS === '1' ? ' (rootless)' : ''}` : 'Docker'} ${up ? 'answers' : 'does not answer'} for uid ${process.getuid?.() ?? '?'}${up ? '' : ': sandbox agents fail until it runs'}`);
          const core = await import('@devops-operator/core');
          const home = env.DOP_HOST_HOME || (await import('node:os')).homedir();
          for (const d of core.parseDirs(env.DOP_WORKSPACE_DIRS)) { const pr = core.dirProblem(d.path, { home, ...(process.getuid ? { uid: process.getuid() } : {}), ...(env.DOP_WORKSPACE_OUTSIDE_HOME === '1' ? { outside: true } : {}) }); say(pr ? 'fail' : 'ok', 'folders', pr ?? `${d.path} ${d.rw ? 'read-write' : 'read-only'}`); }
          if (env.DOP_WHOLE_HOME === '1') say('warn', 'folders', `the whole home ${home} read-only in each worker (--whole-home); the Inbox and Health show what agents get`);
        }
        if (!x.toolbox.includes('@sha256:')) say('warn', 'toolbox', `${x.toolbox} is not pinned by digest: pin it (DOP_TOOLBOX=…@sha256:…) so every worker runs the image you checked`);
        if (x.network === 'none') say('warn', 'egress', 'workers on network "none" reach nothing outside: give them the internal workers network and the egress proxy');
        else if (!x.egress) say('warn', 'egress', `workers on ${x.network} without the egress proxy: give --egress and --egress-url`);
        else say('ok', 'egress', `proxy on ${x.egress.listen.host}:${x.egress.listen.port}, workers use ${x.egress.url}`);
        if (x.dbRunner) say('ok', 'databases', `sql_query: a container of ${x.dbRunner.image} per call, on network ${x.dbRunner.network}`);
      }
      if (x.dbRunner && !x.dbRunner.image.includes('@sha256:')) say('warn', 'databases', `${x.dbRunner.image} is not pinned by digest: pin it (DOP_DB_RUNNER=…@sha256:…)`);
      const dbServers = w.settings.catalogue.ofKind('ToolServer').filter((e) => ['postgres', 'mysql'].includes((e.resource?.spec as { type?: string } | undefined)?.type ?? '')).map((e) => e.name);
      if (dbServers.length && !x.dbRunner) say('warn', 'databases', `${dbServers.join(', ')}: no db-runner image (DOP_DB_RUNNER), so sql_query cannot reach them; core runs no database client itself`);
      if (existsSync(x.keyring)) {
        const err = await keyringAnswers(x.keyring, w.ws);
        say(err ? 'fail' : 'ok', 'keyring', err ? `bridge at ${x.keyring} does not answer: ${err}` : `bridge at ${x.keyring} answers`);
      } else say(x.keyringExplicit ? 'fail' : 'warn', 'keyring', `no bridge at ${x.keyring}: steps that need a credential stop (keyring/README.md)`);
    }

    for (const [level, what, text] of await kubeTokenChecks(w.settings.catalogue, w.ws, env)) say(level, what, text);

    // what autonomy the policy gives
    // the Policy the workspace names (spec.policy, default "default"), the same one the daemon and the API use
    const wsRes = w.settings.catalogue.find('Workspace', w.ws)?.resource as { spec?: { policy?: string } } | undefined;
    const pol = (w.settings.catalogue.find('Policy', wsRes?.spec?.policy ?? 'default', w.ws)?.resource as { spec?: { autonomy?: string } } | undefined)?.spec;
    const autonomy = pol?.autonomy ?? 'dry-run';
    say(autonomy === 'dry-run' ? 'warn' : 'ok', 'autonomy', autonomy === 'dry-run' ? 'dry-run: plans and reads only, nothing is written outside (the safe first week)' : autonomy);

    // --online: the services the enabled intakes use
    if (fl.f.online !== undefined) {
      // the stored connections: the same read-only call as Test in Connections → All sign-ins
      for (const c of w.connections.list()) {
        const r = await w.connections.check(c.name, 'doctor');
        // a test that cannot be made (a subscription token, git without a test repository) is not a failure
        const level: Level = r.ok ? 'ok' : /no free test call|no account page/.test(r.note) ? 'warn' : 'fail';
        say(level, 'online', `connection ${c.name} (${c.title}): ${r.note}`);
      }
      // the model: can core reach the Claude API (Bedrock and Vertex go through the cloud's own endpoints)
      if (claudeRoute === 'subscription' || claudeRoute === 'api') {
        const err = await reach('https://api.anthropic.com/v1/models');
        say(err ? 'fail' : 'ok', 'online', `Claude API (route ${claudeRoute})${err ? `: ${err}` : ' reachable'}`);
      }
      for (const e of w.settings.catalogue.ofKind('Intake').filter((x) => (!x.workspace || x.workspace === w.ws) && !w.settings.catalogue.isOff(x))) {
        const spec = e.resource?.spec as { type?: string; site?: string } | undefined;
        const url = spec?.type === 'jira' ? spec.site : spec?.type === 'slack' ? 'https://slack.com/api/api.test' : spec?.type === 'linear' ? 'https://api.linear.app/graphql' : undefined;
        if (!url) continue;
        const err = await reach(url);
        say(err ? 'fail' : 'ok', 'online', `${e.name} (${url})${err ? `: ${err}` : ' reachable'}`);
      }
      for (const e of w.settings.catalogue.ofKind('ToolServer').filter((x) => !x.workspace || x.workspace === w.ws)) {
        const spec = e.resource?.spec as { type?: string; agentCard?: string } | undefined;
        if (spec?.type !== 'a2a' || !spec.agentCard) continue;
        const { A2aClient } = await import('@devops-operator/core');
        await new A2aClient(spec.agentCard).describe().then(
          (c) => say('ok', 'online', `${e.name}: agent ${c.name} answers at ${c.url}`),
          (x) => say('fail', 'online', `${e.name} (${spec.agentCard}): ${(x as Error).message}`));
      }
    }
  } finally {
    w.store.close();
    w.config.close();
  }
  const fails = lines.filter((l) => l[0] === 'fail').length;
  const warns = lines.filter((l) => l[0] === 'warn').length;
  io.out(fails ? `\n${fails} check(s) failed, ${warns} warning(s)` : `\nready${warns ? ` (${warns} warning(s))` : ''}`);
  return fails ? 1 : 0;
}
