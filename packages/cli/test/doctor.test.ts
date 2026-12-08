import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { doctor } from '../src/doctor.js';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function check(args: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await doctor(args, { out: (s) => out.push(s), err: (s) => err.push(s) }, env);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('devops-operator doctor', () => {
  it('says what is missing, fails without a Claude route, passes once there is one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-doctor-'));
    const allow = join(dir, 'allow');
    writeFileSync(allow, 'acme/aws-source\n');
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--allow', allow];

    let r = await check(common, { PATH: process.env.PATH });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^ok {3}node/m);
    expect(r.out).toMatch(/^ok {3}resources {3}\d+ ready in workspace acme/m);
    expect(r.out).toMatch(/^ok {3}config {6}config\.db is the source of truth/m);
    expect(r.out).toMatch(/^ok {3}state .*audit chain ok/m);
    expect(r.out).toMatch(/^warn sign-in .*api user add <name> --ws acme/m);
    expect(r.out).toMatch(/^fail model .*CLAUDE_CODE_OAUTH_TOKEN \(run: claude setup-token\)/m);
    expect(r.out).toMatch(/^warn secrets .*not set: .*devops-operator secret set acme/m);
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
});
