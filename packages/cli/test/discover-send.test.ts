/**
 * `dop discover --send` (docs/discover.md §8): the scan runs here and only its names go to a dop signed in to, against
 * a stand-in dop (fake fetch) and a FAKE home folder. What is sent, to where, as whom; what is refused; no secret.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discover } from '../src/discover-cmd.js';
import { clientDiscover } from '../src/discover-print.js';
import { sendScan, takeSend } from '../src/discover-send.js';
import { clientScanJson, type LocalCtx } from '../src/local-kit.js';
import { CredStore } from '../src/tui/creds.js';
import { HOME, SECRET_VALUES, fakeHome } from '../../core/test/discover-fixture.js';

function stand(o: { status?: number } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'dop-send-')), 'dop');
  const creds = new CredStore({ dir, keychain: null });
  creds.save({ url: 'https://dop.example.com', name: 'anna', device: 'mac', session: 's', access: 'dopd_a', refresh: 'dopr_a', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 }, 'prod');
  const sent: { method: string; url: string; auth: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method: init?.method ?? 'GET', url: String(input), auth: String((init?.headers as Record<string, string>)?.Authorization ?? ''), body });
    if (o.status) return Response.json({ error: 'nope' }, { status: o.status });
    return Response.json({ at: 1, findings: body.scan.findings.length, dropped: 0 });
  }) as typeof fetch;
  const out: string[] = [];
  const err: string[] = [];
  return { creds, f, sent, out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe('dop discover --send', () => {
  it('takeSend: --send alone, with a target, =target; the rest stays', () => {
    expect(takeSend(['--json'])).toEqual({ args: ['--json'] });
    expect(takeSend(['--send'])).toEqual({ args: [], send: {} });
    expect(takeSend(['--send', '--paths', 'aws'])).toEqual({ args: ['--paths', 'aws'], send: {} });
    expect(takeSend(['--send', 'prod', '--paths', 'aws'])).toEqual({ args: ['--paths', 'aws'], send: { target: 'prod' } });
    expect(takeSend(['--send=https://dop.example.com'])).toEqual({ args: [], send: { target: 'https://dop.example.com' } });
  });

  it('the full build scans here and posts the names only, as the person signed in, to the context named', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-send-home-'));
    fakeHome(root);
    const s = stand();
    let got: { scan: any; target?: string } | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
    const code = await discover(['--send', 'prod', '--root', root, '--home', HOME], s.io, { send: async (scan, target, io) => { got = { scan, ...(target ? { target } : {}) }; return sendScan(scan, target, io, { creds: s.creds, fetch: s.f }); } });
    expect(code).toBe(0);
    expect(got!.target).toBe('prod');
    expect(got!.scan.findings.length).toBeGreaterThan(10);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.method).toBe('POST');
    expect(s.sent[0]!.url).toBe('https://dop.example.com/api/discover/upload');
    expect(s.sent[0]!.auth).toBe('Bearer dopd_a');
    const wire = JSON.stringify(s.sent[0]!.body);
    for (const v of SECRET_VALUES) expect(wire.includes(v), `a secret on the wire (${v.slice(0, 8)}…)`).toBe(false);
    expect(s.out[0]).toBe(`Sent ${got!.scan.findings.length} findings (names only, no token, key or password) to https://dop.example.com as anna.`);
    expect(s.out.at(-1)).toBe('Open https://dop.example.com/#connections/found to tick what to propose; nothing is in force until a person approves it.');
    // --send with --print or --json: refused, nothing sent
    expect(await discover(['--send', '--json', '--root', root, '--home', HOME], s.io)).toBe(2);
    expect(s.sent).toHaveLength(1);
  });

  it('not signed in, signed out, a dop with its own helper: said plainly', async () => {
    const s = stand();
    const scan = { findings: [] };
    expect(await sendScan(scan, 'https://other.example.com', s.io, { creds: s.creds, fetch: s.f })).toBe(1);
    expect(s.err.at(-1)).toMatch(/not signed in to https:\/\/other\.example\.com: dop login/);
    expect(await sendScan(scan, 'nowhere', s.io, { creds: s.creds, fetch: s.f })).toBe(2);
    expect(s.err.at(-1)).toMatch(/no context "nowhere"/);
    expect(await sendScan('not a scan', undefined, s.io, { creds: s.creds, fetch: s.f })).toBe(1);
    const busy = stand({ status: 409 });
    expect(await sendScan(scan, undefined, busy.io, { creds: busy.creds, fetch: busy.f })).toBe(1);
    expect(busy.err.at(-1)).toMatch(/reads this machine itself/);
    expect(s.sent).toHaveLength(0);
  });

  it("the client build: --send goes to its sender, never with --print; the image's JSON is parsed here", async () => {
    const quiet = { out: () => undefined, err: () => undefined };
    const seen: unknown[] = [];
    expect(await clientDiscover(['--send', 'prod', '--paths', 'aws', '--home', '/h'], quiet, 'hint', () => 0, async (o) => { seen.push(o); return 0; })).toBe(0);
    expect(seen).toEqual([{ home: '/h', only: ['aws'], extra: [], target: 'prod' }]);
    expect(await clientDiscover(['--send', '--print'], quiet, 'hint', () => 0, async () => 0)).toBe(2);
    expect(await clientDiscover(['--send'], quiet, 'hint')).toBe(2);
    // clientScanJson: the same locked-down container as the scan, with --json; its output parsed
    const home = mkdtempSync(join(tmpdir(), 'dop-send-cs-'));
    mkdirSync(join(home, '.aws'));
    writeFileSync(join(home, '.aws', 'config'), '[default]\n');
    const argvs: string[][] = [];
    const c: LocalCtx & { grab: (a: string[]) => { code: number; out: string; err: string } } = {
      io: quiet, capture: () => ({ code: 0, out: '', err: '' }), env: { DOP_LOCAL_DIR: join(home, 'kit') }, home, uid: 1, gid: 1, platform: 'linux',
      grab: (a) => { argvs.push(a); return { code: 0, out: JSON.stringify({ at: 1, home, paths: [], findings: [{ id: 'aws:profile:default' }], problems: [] }), err: '' }; },
    };
    const r = clientScanJson({ home, extra: [] }, c);
    expect(r.code).toBe(0);
    expect((r.scan as { findings: unknown[] }).findings).toHaveLength(1);
    expect(argvs[0]!.slice(0, 5)).toEqual(['docker', 'run', '--rm', '--network', 'none']);
    expect(argvs[0]).toContain('--json');
    expect(clientScanJson({ home, extra: [] }, { ...c, grab: () => ({ code: 0, out: 'nope', err: '' }) }).err).toBe('the scan did not come out as JSON');
  });
});
