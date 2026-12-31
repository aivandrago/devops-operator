import { chmodSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { doctor, keyringAnswers, pollerTokenChecks, writable } from '../src/doctor.js';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function check(args: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await doctor(args, { out: (s) => out.push(s), err: (s) => err.push(s) }, env);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('dop admin doctor', () => {
  it('reads the autonomy of the Policy the workspace names, not one called default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    // globex names Policy globex-strict; give only that one autonomy assisted (default stays dry-run)
    const pol = join(agents, 'policy.yaml');
    writeFileSync(pol, readFileSync(pol, 'utf8').replace('metadata: { name: globex-strict, workspace: globex }\nspec:\n', 'metadata: { name: globex-strict, workspace: globex }\nspec:\n  autonomy: assisted\n'));
    const r = await check(['--agents', agents, '--data', join(dir, 'data'), '--ws', 'globex'], { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'set-in-test' });
    expect(r.out).toMatch(/^ok +autonomy +assisted/m);
  });

  it('says what is missing, fails without a Claude route, passes once there is one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const allow = join(dir, 'allow');
    writeFileSync(allow, 'acme/aws-source\n');
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--allow', allow];

    let r = await check(common, { PATH: process.env.PATH });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^ok {3}node/m);
    expect(r.out).toMatch(/^ok {3}resources {3}\d+ ready in workspace acme/m);
    expect(r.out).toMatch(/^ok {3}config {6}the store is the source of truth/m);
    expect(r.out).toMatch(/^ok {3}state .*audit chain ok/m);
    expect(r.out).toMatch(/^ok {3}storage {5}the embedded store is writable/m);
    expect(r.out).toMatch(/^warn sign-in .*api user add <name> --ws acme/m);
    expect(r.out).toMatch(/^fail model .*CLAUDE_CODE_OAUTH_TOKEN \(run: claude setup-token\)/m);
    expect(r.out).toMatch(/^warn secrets .*not set: .*dop admin secret set acme/m);
    expect(r.out).toMatch(/^warn autonomy +dry-run/m);
    expect(r.out).toContain('1 check(s) failed');

    // with a code user and the subscription token it is ready (warnings stay)
    expect((await run(['api', 'user', 'add', 'anna', ...common], { out: () => undefined, err: () => undefined }))).toBe(0);
    r = await check(common, { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'set-in-test' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^ok {3}sign-in {5}1 user\(s\) with a code, 0 token\(s\)/m);
    expect(r.out).toMatch(/^ok {3}model {7}Claude, route subscription/m);
    expect(r.out).toMatch(/^ready \(\d+ warning\(s\)\)$/m);
    expect(r.out).not.toContain('set-in-test');

    // the demo model is a warning, a missing script file is a failure
    r = await check([...common, '--model', 'scripted:/nope.json'], { PATH: process.env.PATH });
    expect(r.out).toMatch(/^fail model .*no such file \/nope\.json/m);
    expect((await check(['--agents', join(dir, 'missing'), '--data', join(dir, 'data')], {})).code).toBe(1);
  }, 20_000);

  it('says whether solo owner mode is on, and warns when a second person turns it off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme'];
    const quiet = { out: () => undefined, err: () => undefined };
    let r = await check(common, { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'set-in-test' });
    expect(r.out).not.toMatch(/solo/);
    expect(await run(['api', 'user', 'add', 'anna', ...common], quiet)).toBe(0);
    r = await check(common, { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'set-in-test', DOP_SOLO_OWNER: 'anna' });
    expect(r.out).toMatch(/^ok {3}solo {8}solo owner mode: on for anna/m);
    expect(await run(['api', 'user', 'add', 'boris', ...common], quiet)).toBe(0);
    r = await check(common, { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'set-in-test', DOP_SOLO_OWNER: 'anna' });
    expect(r.out).toMatch(/^warn solo {8}DOP_SOLO_OWNER is set, but solo owner mode is off: 2 people sign in \(anna, boris\)/m);
  }, 20_000);

  it('a shared poller token is a warning with the commands that give each part its own; per-part tokens are quiet', async () => {
    expect(pollerTokenChecks({ DOP_POLLER_TOKENS_DIR: '/op/pollers' }, [{ name: 'pods', roles: ['pollers', 'group:sources'] }, { name: 'edge', roles: ['receiver'] }])).toEqual([]);
    const [file] = pollerTokenChecks({ DOP_POLLER_TOKEN_FILE: '/op/pollers/token' }, []);
    expect(file).toEqual(['warn', 'pollers', expect.stringContaining('set DOP_POLLER_TOKENS_DIR=<dir> on core')]);
    expect(file![2]).toContain('--token-file <dir>/<group>');
    expect(file![2]).toContain('remove DOP_POLLER_TOKEN_FILE');
    const [all] = pollerTokenChecks({}, [{ name: 'lap', roles: ['pollers', 'receiver'] }]);
    expect(all![2]).toBe('poller token lap opens every group and the receiver. Make one per part: dop admin api token add-poller lap-intakes --groups intakes; dop admin api token add-poller lap-sources --groups sources; dop admin api token add-poller lap-checks --groups checks; dop admin api token add-poller lap-receiver --receiver --no-pollers; give each pod its own; then dop admin api token rm-poller lap');
    // and doctor says it, for a token kept in the profile
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme'];
    const quiet = { out: () => undefined, err: () => undefined };
    expect(await run(['api', 'token', 'add-poller', 'lap', '--all-groups', ...common], quiet)).toBe(0);
    const r = await check(common, { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'x', DOP_POLLERS: 'external' });
    expect(r.out).toMatch(/^warn pollers {5}poller token lap opens every group\. Make one per part: dop admin api token add-poller lap-intakes --groups intakes;/m);
  }, 20_000);

  it('takes DOP_TOKEN as a way to sign in, and refuses a short one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme'];
    const env = { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'x' };
    let r = await check(common, { ...env, DOP_TOKEN: 'short' });
    expect(r.out).toMatch(/^fail sign-in .*DOP_TOKEN has 5 characters/m);
    expect(r.out).not.toContain('short');
    r = await check(common, { ...env, DOP_TOKEN: 'a'.repeat(40), DOP_TOKEN_NAME: 'ops' });
    expect(r.out).toMatch(/^ok {3}sign-in {5}0 user\(s\) with a code, 0 token\(s\), DOP_TOKEN as ops/m);
    expect(r.out).not.toContain('a'.repeat(40));
  }, 20_000);

  it('lists what core cannot write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const f = join(dir, 'a-file');
    writeFileSync(f, '');
    expect(writable([dir, f, join(dir, 'missing.db')])).toEqual([]);
    chmodSync(f, 0o400);
    // root may write anything: only an ordinary user sees the read-only file
    expect(writable([f])).toEqual(process.getuid?.() === 0 ? [] : [f]);
  });

  it('asks the keyring bridge for an item no allow file lists: an answer means it runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-kr-'));
    const asked: string[] = [];
    const answering = createServer((c) => c.on('data', (d) => { asked.push(d.toString()); c.end('{"error":"not-allowed"}\n'); }));
    await new Promise<void>((ok) => answering.listen(join(dir, 'ok.sock'), ok));
    // another uid: the bridge drops the connection without a word
    const dropping = createServer(() => undefined);
    await new Promise<void>((ok) => dropping.listen(join(dir, 'drop.sock'), ok));
    try {
      expect(await keyringAnswers(join(dir, 'ok.sock'), 'acme')).toBeUndefined();
      expect(JSON.parse(asked[0]!)).toMatchObject({ op: 'get', workspace: 'acme', item: 'doctor-probe' });
      expect(await keyringAnswers(join(dir, 'drop.sock'), 'acme', 200)).toMatch(/did not answer.*its own user/);
      expect(await keyringAnswers(join(dir, 'none.sock'), 'acme', 200)).toMatch(/not running/);
    } finally { answering.close(); dropping.close(); }
  });
});
