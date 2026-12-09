/**
 * `devops-operator doctor`: is this install ready to work (SPEC §12)? One line per check: ok, warn or fail, and the
 * command that fixes it. Exit 1 when anything fails; warnings do not stop a dry-run.
 */
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import type { Io } from './commands.js';
import { open, parse } from './task.js';

export const DOCTOR_HELP = `devops-operator doctor: check the install before the first run

usage:
  doctor [--online] [--model claude|scripted:<file>]   --online also reaches Jira and Slack over HTTPS

common flags: --agents <dir> --data <dir> --ws <name>`;

type Level = 'ok' | 'warn' | 'fail';

const count = (path: string): number => {
  try { return (JSON.parse(readFileSync(path, 'utf8')) as unknown[]).length; } catch { return 0; }
};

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

async function reach(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000), redirect: 'manual' });
    return r.status < 500 ? undefined : `HTTP ${r.status}`;
  } catch (e) { return (e as Error).message; }
}

export async function doctor(args: string[], io: Io, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(DOCTOR_HELP); return 0; }
  const lines: [Level, string, string][] = [];
  const say = (l: Level, what: string, detail: string) => { lines.push([l, what, detail]); io.out(`${l.padEnd(5)}${what.padEnd(12)}${detail}`); };

  // Node with the built-in SQLite
  const [maj, min] = process.versions.node.split('.').map(Number) as [number, number];
  if (maj > 22 || (maj === 22 && min >= 13)) say('ok', 'node', `${process.versions.node}`);
  else say('fail', 'node', `${process.versions.node}; devops-operator needs Node 22.13 or newer`);

  // the workspace: resources, settings, state (open() prints what is wrong itself)
  const quiet: Io = { out: () => undefined, err: (s) => { if (!s.startsWith('warning:')) io.err(s); } };
  const w = await open({ ...fl, f: { ...fl.f, model: 'none' } }, quiet);
  if (!w) {
    say('fail', 'resources', `cannot open the workspace; run: devops-operator validate ${fl.f.agents ?? 'agents'}`);
    return 1;
  }
  const data = fl.f.data ?? 'data';
  try {
    const rows = w.settings.resources();
    const bad = rows.filter((r) => r.status !== 'Ready');
    say(bad.length ? 'fail' : 'ok', 'resources', `${rows.length - bad.length} ready${bad.length ? `, invalid: ${bad.map((r) => `${r.kind}/${r.name}`).join(', ')}` : ''} in workspace ${w.ws}`);
    const d = w.settings.drift();
    if (!w.settings.storeMode) say('warn', 'config', 'the folder is still the base layer; make config.db the source of truth: devops-operator config import');
    else if (d.differs.length || d.newInFolder.length) say('warn', 'config', `the folder differs from what is in force: ${[...d.differs, ...d.newInFolder].join(', ')} (config apply -f <folder> --dry-run)`);
    else say('ok', 'config', 'config.db is the source of truth, the folder matches');

    // state and audit chain
    const v = w.store.verifyAudit();
    say(v.ok ? 'ok' : 'fail', 'state', v.ok ? `${join(data, w.ws)}: audit chain ok (${v.rows} rows)` : `audit chain BROKEN at row ${v.brokenAt}: ${v.reason}`);

    // who can sign in
    const users = count(join(data, w.ws, 'api-users.json'));
    const tokens = count(join(data, w.ws, 'api-tokens.json'));
    if (users + tokens) say('ok', 'sign-in', `${users} user(s) with a code, ${tokens} token(s)`);
    else say('warn', 'sign-in', `nobody can sign in to the dashboard: devops-operator api user add <name> --ws ${w.ws}`);

    // the model
    const model = fl.f.model ?? env.DOP_MODEL ?? 'claude';
    if (model.startsWith('scripted:')) {
      const file = model.slice(9);
      say(existsSync(file) ? 'warn' : 'fail', 'model', existsSync(file) ? `scripted (${file}): a demo, no Claude` : `no such file ${file}`);
    } else {
      const route = ((w.settings.catalogue.ofKind('ModelConfig')[0]?.resource?.spec as { route?: string } | undefined)?.route ?? 'subscription');
      const need: Record<string, string[]> = {
        subscription: ['CLAUDE_CODE_OAUTH_TOKEN'], api: ['ANTHROPIC_API_KEY'],
        bedrock: ['CLAUDE_CODE_USE_BEDROCK'], vertex: ['CLAUDE_CODE_USE_VERTEX'],
      };
      const missing = (need[route] ?? []).filter((k) => !env[k]);
      if (missing.length) say('fail', 'model', `Claude route ${route} needs ${missing.join(', ')}${route === 'subscription' ? ' (run: claude setup-token)' : ''}`);
      else say('ok', 'model', `Claude, route ${route}`);
      const core = await import('@devops-operator/core');
      const extra = core.routeWarning(route as import('@devops-operator/core').ClaudeRoute, env);
      if (extra) say('warn', 'model', extra);
    }

    // secrets of the credentials this workspace uses (names only)
    const secrets = rows.filter((r) => r.secret);
    const unset = secrets.filter((r) => r.secret!.set === false);
    if (!secrets.length) say('ok', 'secrets', 'no credential reads the keychain');
    else if (unset.length) say('warn', 'secrets', `not set: ${unset.map((r) => `${r.secret!.item} (${r.secret!.command})`).join('; ')}`);
    else say('ok', 'secrets', `${secrets.length} keychain item(s) set`);

    // operators: what is on
    const ops = w.settings.list();
    say('ok', 'operators', ops.length ? ops.map((o) => `${o.name} ${o.enabled ? 'on' : 'off'}`).join(', ') : 'only devops-operator');

    // how work is done: workers through the docker-proxy, the egress proxy, the keyring bridge (what serve would use)
    const { executionConfig } = await import('./execution.js');
    const x = executionConfig(fl.f, env);
    if (typeof x === 'string') say('fail', 'workers', x);
    else {
      if (!x.docker) say('warn', 'workers', 'none: commands run on this host with no credentials; dry-run and development only (compose.workers.yaml, or --docker)');
      else {
        const up = await dockerPing(x.docker);
        say(up ? 'ok' : 'fail', 'workers', `${x.docker}${up ? `, image ${x.toolbox}, network ${x.network}` : ': Docker does not answer'}`);
        if (!x.toolbox.includes('@sha256:')) say('warn', 'toolbox', `${x.toolbox} is not pinned by digest: pin it (DOP_TOOLBOX=…@sha256:…) so every worker runs the image you checked`);
        if (x.network === 'none') say('warn', 'egress', 'workers on network "none" reach nothing outside: give them the internal workers network and the egress proxy');
        else if (!x.egress) say('warn', 'egress', `workers on ${x.network} without the egress proxy: give --egress and --egress-url`);
        else say('ok', 'egress', `proxy on ${x.egress.listen.host}:${x.egress.listen.port}, workers use ${x.egress.url}`);
      }
      if (existsSync(x.keyring)) say('ok', 'keyring', `bridge at ${x.keyring}`);
      else say(x.keyringExplicit ? 'fail' : 'warn', 'keyring', `no bridge at ${x.keyring}: steps that need a credential stop (keyring/README.md)`);
    }

    // what autonomy the policy gives
    const pol = w.settings.catalogue.ofKind('Policy').find((e) => e.name === 'default')?.resource?.spec as { autonomy?: string } | undefined;
    const autonomy = pol?.autonomy ?? 'dry-run';
    say(autonomy === 'dry-run' ? 'warn' : 'ok', 'autonomy', autonomy === 'dry-run' ? 'dry-run: plans and reads only, nothing is written outside (the safe first week)' : autonomy);

    // --online: the services the enabled intakes use
    if (fl.f.online !== undefined) {
      for (const e of w.settings.catalogue.ofKind('Intake').filter((x) => (!x.workspace || x.workspace === w.ws) && !w.settings.catalogue.isOff(x))) {
        const spec = e.resource?.spec as { type?: string; site?: string } | undefined;
        const url = spec?.type === 'jira' ? spec.site : spec?.type === 'slack' ? 'https://slack.com/api/api.test' : undefined;
        if (!url) continue;
        const err = await reach(url);
        say(err ? 'fail' : 'ok', 'online', `${e.name} (${url})${err ? `: ${err}` : ' reachable'}`);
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
