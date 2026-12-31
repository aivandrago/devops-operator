/**
 * One name, `dop` (docs/cli.md): the command tree, the old flat forms and the old name with their one-line note, and the
 * small client build that keeps only the client commands and `discover --print`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP } from '../src/commands.js';
import { ADMIN, GROUPS, LOCAL, SERVER, TOP, deprecation, groupHelp, run } from '../src/main.js';
import { CLIENT_BUILD_HINT, dop } from '../src/dop.js';

async function cli(argv: string[], legacy = false) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, { legacy });
  return { code, out: out.join('\n'), err };
}
async function client(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await dop(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the command tree', () => {
  it('has the groups and the top-level commands of docs/cli.md', () => {
    expect(Object.keys(SERVER).sort()).toEqual(['docker-proxy', 'egress-relay', 'host-helper', 'knowledge-worker', 'poller', 'receiver', 'serve', 'toolbox']);
    expect(Object.keys(ADMIN).sort()).toEqual(['api', 'audit', 'backup', 'config', 'doctor', 'licence', 'mcp', 'migrate-resources', 'restore', 'schema', 'secret', 'store', 'validate']);
    expect(Object.keys(LOCAL)).toEqual(['up', 'status', 'down', 'ps', 'logs', 'admin', 'run', 'compose', 'dir', 'update']);
    for (const c of ['login', 'logout', 'whoami', 'tui', 'contexts', 'use', 'profile', 'cluster', 'version', 'discover', 'get', 'task', 'source', 'operators', 'kube', 'connection', 'findings']) expect(Object.keys(TOP)).toContain(c);
    // no name in two places, but update: `dop update` (this binary) and `dop local update` (dop on this machine)
    const all = [...Object.keys(TOP).filter((x) => x !== 'update'), ...Object.values(GROUPS).flatMap((g) => Object.keys(g))];
    expect(new Set(all).size).toBe(all.length);
  });

  it('help names every command once, in its group', () => {
    for (const [g, cmds] of Object.entries(GROUPS)) for (const c of Object.keys(cmds)) expect(HELP, `dop ${g} ${c}`).toContain(`  dop ${g} ${c}`);
    for (const c of Object.keys(TOP).filter((x) => x !== 'clusters')) expect(HELP, `dop ${c}`).toMatch(new RegExp(`  dop (\\w+ \\| )?${c}\\b`));
    expect(HELP).not.toMatch(/devops-operator [a-z]/);
    expect(groupHelp('server')).toContain('dop server serve');
    expect(groupHelp('server')).not.toContain('dop admin');
    expect(groupHelp('admin')).toContain('workers, egress, keyring'); // the continuation line of doctor
  });

  it('runs the new form without a note', async () => {
    const r = await cli(['admin', 'schema', 'Agent']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).type).toBe('object');
    expect(r.err).toEqual([]);
  });

  it('runs the old flat form with a one-line note on stderr', async () => {
    const r = await cli(['schema', 'Agent']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).type).toBe('object');
    expect(r.err).toEqual(['note: `dop schema` is now `dop admin schema`; the old form works for two more releases (docs/cli.md)']);
  });

  it('the old name works, with its note; the old name and an old form give one line', async () => {
    const a = await cli(['admin', 'schema', 'Agent'], true);
    expect(a.code).toBe(0);
    expect(a.err).toEqual(['note: `devops-operator` is now `dop`; the old name works for two more releases (docs/cli.md)']);
    const b = await cli(['schema', 'Agent'], true);
    expect(b.code).toBe(0);
    expect(b.err).toEqual(['note: `devops-operator schema` is now `dop admin schema`; the old form works for two more releases (docs/cli.md)']);
    expect(deprecation(['serve'], false)).toContain('`dop server serve`');
    expect(deprecation(['up', '--discover'], false)).toContain('`dop local up`');
    expect(deprecation(['login'], false)).toBeUndefined();
    expect(deprecation(['server', 'serve'], false)).toBeUndefined();
  });

  it('a group without a command shows its part of the help; an unknown one fails', async () => {
    const g = await cli(['server']);
    expect(g.code).toBe(2);
    expect(g.out).toContain('usage: dop server <command>');
    expect((await cli(['server', '--help'])).code).toBe(0);
    const u = await cli(['server', 'doctor']);
    expect(u.code).toBe(2);
    expect(u.err.join('\n')).toContain('unknown command "dop server doctor"');
    expect((await cli(['nope'])).code).toBe(2);
  });

  it('version says dop', async () => {
    expect((await cli(['version'])).out).toMatch(/^dop \d+\.\d+\.\d+/);
  });
});

describe('the client build (dop.ts)', () => {
  it('refuses server, admin and resource commands, old forms included, with where to get the full dop', async () => {
    for (const argv of [['server', 'serve'], ['admin', 'doctor'], ['serve'], ['doctor'], ['backup'], ['up'], ['get', '.'], ['task', 'list'], ['api', 'user', 'ls']]) {
      const r = await client(...argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err, argv.join(' ')).toBe(CLIENT_BUILD_HINT);
    }
    expect(CLIENT_BUILD_HINT).toMatch(/^this is the client build; install the full dop: curl -fsSL https:\/\/\S+\/install\.sh \| sh -s -- --full \(https:\/\//);
  });

  it('discover: --print here, names of paths only; the scan goes to dop\'s image', async () => {
    const { clientDiscover } = await import('../src/discover-print.js');
    const seenScan: unknown[] = [];
    const quiet = { out: () => {}, err: () => {} };
    expect(clientDiscover(['--json', '--home', '/nowhere'], quiet, CLIENT_BUILD_HINT, (o) => { seenScan.push(o); return 0; })).toBe(0);
    expect(seenScan).toEqual([{ home: '/nowhere', json: true, extra: [] }]);
    expect(clientDiscover([], quiet, CLIENT_BUILD_HINT)).toBe(2);
    const local = await client('local', 'nope');
    expect(local.code).toBe(2);
    expect(local.err).toContain('unknown command "dop local nope"');
    const home = mkdtempSync(join(tmpdir(), 'dop-client-home-'));
    const none = await client('discover', '--print', '--home', home);
    expect(none.code).toBe(0);
    expect(none.out).toContain('nothing to mount');
    mkdirSync(join(home, '.aws'));
    writeFileSync(join(home, '.aws', 'config'), '[default]\nregion = eu-west-1\n');
    const one = await client('discover', '--print', '--json', '--home', home);
    expect(one.code).toBe(0);
    expect(JSON.parse(one.out)).toEqual([{ host: join(home, '.aws'), container: join('/host/root', home, '.aws'), why: expect.stringContaining('AWS CLI'), dir: true }]);
    expect(one.out).not.toContain('eu-west-1');
  });

  it('pulls in nothing but Node, its own files, core/discover-paths and core/link-kit (the single binary carries no core)', () => {
    const src = resolve(import.meta.dirname, '../src');
    const seen = new Set<string>();
    const bare = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+'([^']+)'|import\('([^']+)'\)/g)) {
        const spec = (m[1] ?? m[2])!;
        if (spec.startsWith('.')) walk(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
        else bare.add(spec);
      }
    };
    walk(join(src, 'dop.ts'));
    expect([...bare].filter((x) => !x.startsWith('node:')).sort()).toEqual(['@devops-operator/core/discover-paths', '@devops-operator/core/link-kit']);
    expect([...seen].some((f) => f.endsWith('/main.ts') || f.endsWith('/commands.ts'))).toBe(false);
    const paths = readFileSync(resolve(src, '../../core/src/discover-paths.ts'), 'utf8');
    expect([...paths.matchAll(/from '([^']+)'/g)].map((m) => m[1]).every((x) => x!.startsWith('node:'))).toBe(true);
    // dop link's shared rules: Node and core's dependency-free redact.ts only (hack/build-dop-binary.sh copies both)
    const kit = readFileSync(resolve(src, '../../core/src/link-kit.ts'), 'utf8');
    expect([...kit.matchAll(/from '([^']+)'/g)].map((m) => m[1]).filter((x) => !x!.startsWith('node:'))).toEqual(['./redact.js']);
    const red = readFileSync(resolve(src, '../../core/src/redact.ts'), 'utf8');
    expect([...red.matchAll(/from '([^']+)'/g)]).toEqual([]);
  });
});

describe('the binaries', () => {
  const dist = resolve(import.meta.dirname, '../dist');
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as { bin: Record<string, string> };
  it('dop is the full CLI, devops-operator its old name', () => {
    expect(pkg.bin).toEqual({ dop: 'dist/main.js', 'devops-operator': 'dist/devops-operator.js' });
  });
  // Node 22 warns on stderr that node:sqlite is experimental (Node 24 no longer does): not ours, so it is kept out
  const node = ['--disable-warning=ExperimentalWarning'];
  it.runIf(existsSync(join(dist, 'devops-operator.js')))('devops-operator runs the same commands with the note', () => {
    const r = spawnSync(process.execPath, [...node, join(dist, 'devops-operator.js'), 'version'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^dop \d/);
    expect(r.stderr.trim()).toBe('note: `devops-operator` is now `dop`; the old name works for two more releases (docs/cli.md)');
    const n = spawnSync(process.execPath, [...node, join(dist, 'main.js'), 'version'], { encoding: 'utf8' });
    expect(n.status).toBe(0);
    expect(n.stderr).toBe('');
  });
});
