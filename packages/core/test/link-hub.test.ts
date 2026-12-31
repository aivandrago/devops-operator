/**
 * dop link, core's side (link-hub.ts): hello and the signed calls, the long poll, results, offline at once on Ctrl+C
 * or a dropped connection, refusals, and one person's link never used for another's task. No values anywhere.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { profileFile } from '@devops-operator/state';
import { LinkError, LinkHub } from '../src/link-hub.js';
import { linkCanonical, LINK_OFFLINE_MS, type LinkJob } from '../src/link-kit.js';

function hub(o: { now?: () => number; path?: string; delegation?: () => boolean } = {}) {
  const audit: { actor: string; kind: string; data: Record<string, unknown> }[] = [];
  const h = new LinkHub({ workspace: 'acme', audit: (actor, kind, data) => audit.push({ actor, kind, data }), pollMs: 50, ...(o.now ? { now: o.now } : {}), ...(o.path ? { path: o.path } : {}), ...(o.delegation ? { delegation: o.delegation } : {}) });
  return { h, audit };
}

/** A laptop: its session key, hello, and signed calls (the bodies as the client sends them). */
function laptop(h: LinkHub, person: string, credentials: string[], session = `s-${person}`) {
  const kp = generateKeyPairSync('ed25519');
  const raw = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
  const r = h.hello({ person, session, device: `${person}-mac` }, { laptop: `${person}@mac`, sessionKey: raw, credentials: credentials.map((id) => ({ id, tool: id.split(':')[0], name: id.slice(id.indexOf(':') + 1) })) });
  const headers = (call: string, body: string, key: KeyObject = kp.privateKey, at = String(Date.now()), nonce = randomBytes(16).toString('base64url')) =>
    ({ 'x-dl-link': r.link, 'x-dl-time': at, 'x-dl-nonce': nonce, 'x-dl-sig': sign(null, linkCanonical('POST', call, at, nonce, body), key).toString('base64url') });
  const call = (c: 'poll' | 'report' | 'bye', b: Record<string, unknown> = {}) => { const body = JSON.stringify(b); return h.verify(c, { person, session }, headers(c, body), Buffer.from(body)); };
  return { link: r.link, r, headers, call, key: kp.privateKey };
}

/** The laptop's loop for one poll: run each job with `answer` and report it. */
async function serveOnce(h: LinkHub, l: ReturnType<typeof laptop>, answer: (j: LinkJob) => { code: number; stdout: string; stderr?: string }) {
  const rec = l.call('poll');
  const got = await h.poll(rec);
  for (const j of got.jobs) {
    const a = answer(j);
    const results = [{ id: j.id, code: a.code, stdout: a.stdout, stderr: a.stderr ?? '', truncated: false, timedOut: false, ms: 3 }];
    h.report(l.call('report', { results }), { results });
  }
  return got;
}

describe('dop link: the hub', () => {
  it('hello offers names only; a task of that person runs a command on the laptop and gets the result back', async () => {
    const { h, audit } = hub();
    const l = laptop(h, 'dana', ['kubectl:prod', 'aws:dev']);
    expect(l.r).toMatchObject({ credentials: 2, pollSec: 25 });
    expect(h.view('dana')).toMatchObject({ laptop: 'dana@mac', state: 'online', credentials: [{ id: 'kubectl:prod' }, { id: 'aws:dev' }] });
    expect(h.offers('dana', 'kubectl:prod')).toBe(true);
    expect(h.offers('dana', 'kubectl:other')).toBe(false);
    const run = h.run('dana', 'kubectl:prod', ['kubectl', 'version', '--client'], { task: 'PLAT-7', step: 'check', tier: 'R' });
    const got = await serveOnce(h, l, () => ({ code: 0, stdout: 'Client Version: v1.31.0\ntoken: ghp_abcdefghijklmnopqrstuvwxyz0123456789AB' }));
    expect(got.jobs).toEqual([expect.objectContaining({ credential: 'kubectl:prod', argv: ['kubectl', 'version', '--client'], task: 'PLAT-7', step: 'check', tier: 'R' })]);
    const r = await run;
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Client Version: v1.31.0');
    // redacted again in core, whatever the laptop sent
    expect(r.stdout).not.toContain('ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB');
    const row = audit.find((a) => a.kind === 'link.run')!;
    expect(row.data).toMatchObject({ person: 'dana', credential: 'kubectl:prod', task: 'PLAT-7', step: 'check', argv: ['kubectl', 'version', '--client'], code: 0 });
    expect(row.data.bytes).toBeGreaterThan(10);
    // the audit holds the size of the result, never the result
    expect(JSON.stringify(audit)).not.toContain('Client Version');
    expect(audit.map((a) => a.kind)).toEqual(['link.online', 'link.run']);
  });

  it('offline: refused with the reason, before anything is sent; Ctrl+C (bye) and a dropped poll end it at once', async () => {
    const { h, audit } = hub();
    await expect(h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'T-1' })).rejects.toMatchObject({ code: 'offline', message: expect.stringMatching(/dana has no dop link/) });
    const l = laptop(h, 'dana', ['kubectl:prod']);
    // a command waits for the laptop; then Ctrl+C: it fails at once, and every later one is refused
    const waiting = h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'T-1' });
    h.bye(l.call('bye', { why: 'Ctrl+C' }), { why: 'Ctrl+C' });
    await expect(waiting).rejects.toMatchObject({ code: 'offline', message: expect.stringMatching(/went offline: ended on the laptop: Ctrl\+C/) });
    expect(h.view('dana')).toMatchObject({ state: 'offline', why: 'ended on the laptop: Ctrl+C' });
    await expect(h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'])).rejects.toBeInstanceOf(LinkError);
    expect(() => l.call('report', { results: [] })).toThrow(/offline/);
    // a new dop link; its poll's connection drops (the terminal closed): offline at once
    const l2 = laptop(h, 'dana', ['kubectl:prod']);
    expect(h.view('dana')!.state).toBe('online');
    const ac = new AbortController();
    const p = h.poll(l2.call('poll'), ac.signal, 10_000);
    ac.abort();
    expect(await p).toMatchObject({ jobs: [], end: expect.stringMatching(/closed the connection/) });
    expect(h.offers('dana', 'kubectl:prod')).toBe(false);
    expect(audit.filter((a) => a.kind === 'link.offline').map((a) => a.data.why)).toEqual(['ended on the laptop: Ctrl+C', 'the laptop closed the connection (dop link ended)']);
    expect(audit.filter((a) => a.kind === 'link.refused').map((a) => a.data.why)).toEqual([expect.stringMatching(/has no dop link/), expect.stringMatching(/went offline/), expect.stringMatching(/is offline/)]);
  });

  it('a laptop that goes silent is offline after 40 s; an ended terminal session ends its link', () => {
    let now = 1_800_000_000_000;
    const { h } = hub({ now: () => now });
    laptop(h, 'dana', ['aws:dev']);
    now += LINK_OFFLINE_MS - 1000;
    expect(h.offers('dana', 'aws:dev')).toBe(true);
    now += 2000;
    expect(h.offers('dana', 'aws:dev')).toBe(false);
    expect(h.view('dana')).toMatchObject({ state: 'offline', why: expect.stringMatching(/no call from the laptop/) });
    laptop(h, 'dana', ['aws:dev']);
    h.alive = () => false;
    expect(h.offers('dana', 'aws:dev')).toBe(false);
    expect(h.view('dana')!.why).toMatch(/terminal session was ended/);
  });

  it('isolation: one person\'s link is never used for another person\'s task; not offered and bad commands are refused', async () => {
    const { h, audit } = hub();
    laptop(h, 'anna', ['kubectl:prod']);
    await expect(h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'T-2' })).rejects.toMatchObject({ code: 'offline', message: expect.stringMatching(/dana has no dop link/) });
    await expect(h.run('', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'T-3' })).rejects.toMatchObject({ message: expect.stringMatching(/no person/) });
    await expect(h.run('anna', 'aws:dev', ['aws', 's3', 'ls'])).rejects.toMatchObject({ code: 'not-offered' });
    await expect(h.run('anna', 'kubectl:prod', ['sh', '-c', 'id'])).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/only kubectl or helm/) });
    await expect(h.run('anna', 'kubectl:prod', ['kubectl', 'get', 'pods', '--context=other'])).rejects.toMatchObject({ code: 'refused' });
    expect(audit.filter((a) => a.kind === 'link.refused')).toHaveLength(5);
    expect(h.view('dana')).toBeUndefined();
  });

  it('the signed calls: another person, another terminal session, a bad key, an old time or a used nonce are refused', () => {
    const { h } = hub();
    const a = laptop(h, 'anna', ['kubectl:prod']);
    const body = '{}';
    // dana's terminal with anna's link id: dana has no link with that id
    expect(() => h.verify('poll', { person: 'dana', session: 's-dana' }, a.headers('poll', body), Buffer.from(body))).toThrow(/no such link/);
    expect(() => h.verify('poll', { person: 'anna', session: 'another' }, a.headers('poll', body), Buffer.from(body))).toThrow(/another terminal session/);
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(() => h.verify('poll', { person: 'anna', session: 's-anna' }, a.headers('poll', body, other), Buffer.from(body))).toThrow(/does not verify/);
    expect(() => h.verify('poll', { person: 'anna', session: 's-anna' }, a.headers('poll', body, a.key, String(Date.now() - 10 * 60_000)), Buffer.from(body))).toThrow(/5 minutes/);
    const hd = a.headers('poll', body);
    h.verify('poll', { person: 'anna', session: 's-anna' }, hd, Buffer.from(body));
    expect(() => h.verify('poll', { person: 'anna', session: 's-anna' }, hd, Buffer.from(body))).toThrow(/nonce was used/);
    // the body is what was signed
    expect(() => h.verify('report', { person: 'anna', session: 's-anna' }, a.headers('report', '{"results":[]}'), Buffer.from('{"results":[1]}'))).toThrow(/does not verify/);
    expect(() => h.verify('poll', { person: 'anna', session: 's-anna' }, {}, Buffer.from(body))).toThrow(/signed/);
  });

  it('a second dop link of the same person replaces the first; a result for a command it was not given is dropped', async () => {
    const { h, audit } = hub();
    const one = laptop(h, 'dana', ['kubectl:prod'], 's1');
    const two = laptop(h, 'dana', ['kubectl:prod', 'ssh:bastion'], 's2');
    expect(() => one.call('poll')).toThrow(/no such link/);
    expect(audit.find((a) => a.kind === 'link.offline')!.data.why).toMatch(/replaced by a new dop link/);
    expect(h.view('dana')!.credentials.map((c) => c.id)).toEqual(['kubectl:prod', 'ssh:bastion']);
    expect(h.report(two.call('report', {}), { results: [{ id: 'l_other:1', code: 0, stdout: 'x' }] })).toEqual({ ok: true, taken: 0 });
    const run = h.run('dana', 'ssh:bastion', ['ssh', 'bastion', 'uptime'], { task: 'T-9' });
    await serveOnce(h, two, () => ({ code: 0, stdout: ' 10:00 up 3 days' }));
    expect((await run).stdout).toContain('up 3 days');
  });

  it('hello checks what it is given', () => {
    const { h } = hub();
    const raw = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
    const who = { person: 'dana', session: 's', device: 'mac' };
    expect(() => h.hello(who, { sessionKey: 'short', credentials: [] })).toThrow(/sessionKey/);
    expect(() => h.hello(who, { sessionKey: raw })).toThrow(/credentials/);
    expect(() => h.hello(who, { sessionKey: raw, credentials: [{ id: 'docker:ghcr.io', tool: 'docker', name: 'ghcr.io' }] })).toThrow(/<tool>:<name>/);
    expect(() => h.hello(who, { sessionKey: raw, credentials: [{ id: 'aws:dev', tool: 'kubectl', name: 'dev' }] })).toThrow(/<tool>:<name>/);
    // a detail that looks like a secret is cut out
    h.hello(who, { sessionKey: raw, credentials: [{ id: 'aws:dev', tool: 'aws', name: 'dev', detail: 'eu-west-1 AKIAABCDEFGHIJKLMNOP' }] });
    expect(JSON.stringify(h.view('dana'))).not.toContain('AKIAABCDEFGHIJKLMNOP');
  });

});

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';

describe('dop link: slice 2 on core\'s side', () => {
  it('the registry survives a restart of core: reconnecting, a task waits for the laptop, which links again; no key in the file', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dop-links-')), 'links.json');
    const one = hub({ path });
    const l1 = laptop(one.h, 'dana', ['kubectl:prod']);
    expect(one.h.view('dana')?.state).toBe('online');
    const file = profileFile(path).read()!; // in the profile's store
    expect(JSON.parse(file).links[0]).toMatchObject({ person: 'dana', laptop: 'dana@mac', credentials: [{ id: 'kubectl:prod' }] });
    expect(file).not.toMatch(/sessionKey|"key"/);
    one.h.close(); // core stops: the registry stays as it was
    // the next core: dana's link is reconnecting, not offline; its old link id is unknown (say hello again)
    const two = hub({ path });
    expect(two.h.view('dana')).toMatchObject({ state: 'reconnecting', laptop: 'dana@mac' });
    expect(two.h.list()).toEqual([expect.objectContaining({ person: 'dana', state: 'reconnecting', credentials: 1 })]);
    expect(() => two.h.verify('poll', { person: 'dana', session: 's-dana' }, l1.headers('poll', '{}'), Buffer.from('{}'))).toThrow(/say hello again/);
    // a task waits for it instead of failing at once; the laptop says hello, the command runs
    const p = two.h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'PLAT-1', step: 'look', tier: 'R' });
    await new Promise((r) => setTimeout(r, 30));
    const l2 = laptop(two.h, 'dana', ['kubectl:prod']);
    expect(two.audit.find((a) => a.kind === 'link.online')?.data).toMatchObject({ reconnected: true });
    expect(two.audit.some((a) => a.kind === 'link.offline')).toBe(false);
    await serveOnce(two.h, l2, () => ({ code: 0, stdout: 'web-1 Running' }));
    expect((await p).stdout).toBe('web-1 Running');
  });

  it('a link that does not come back is offline after the reconnect window; an offline link stays offline after a restart', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dop-links-')), 'links.json');
    let t = Date.now();
    const one = hub({ path, now: () => t });
    laptop(one.h, 'dana', ['kubectl:prod']);
    const l = laptop(one.h, 'anna', ['aws:dev']);
    one.h.bye(l.call('bye', { why: 'Ctrl+C' }), { why: 'Ctrl+C' });
    one.h.close();
    const two = hub({ path, now: () => t });
    expect(two.h.view('anna')).toMatchObject({ state: 'offline', why: 'ended on the laptop: Ctrl+C' });
    expect(two.h.view('dana')?.state).toBe('reconnecting');
    t += 91_000;
    expect(two.h.view('dana')).toMatchObject({ state: 'offline', why: expect.stringMatching(/dop restarted, and the laptop did not link again in 90 s/) });
  });

  it('End link in dop: offline at once, the laptop is told to stop, audited; nothing up: false', async () => {
    const { h, audit } = hub();
    const l = laptop(h, 'dana', ['kubectl:prod']);
    const polling = h.poll(l.call('poll'));
    expect(h.end('dana', 'anna')).toBe(true);
    expect(await polling).toEqual({ jobs: [], end: 'ended in dop by anna', stop: true });
    expect(await h.poll(l.call('poll'))).toEqual({ jobs: [], end: 'ended in dop by anna', stop: true });
    expect(audit.find((a) => a.kind === 'link.ended')).toMatchObject({ actor: 'anna', data: { person: 'dana', by: 'anna', laptop: 'dana@mac', credentials: 1 } });
    expect(h.end('dana', 'anna')).toBe(false);
    expect(h.end('nobody', 'anna')).toBe(false);
    await expect(h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { tier: 'R' })).rejects.toThrow(/offline: ended in dop by anna/);
    // the person runs dop link again: a new link
    laptop(h, 'dana', ['kubectl:prod']);
    expect(h.view('dana')?.state).toBe('online');
  });

  it('terminal approvals: link.approved with a yes; link.refused by the person with a no', async () => {
    const { h, audit } = hub();
    const l = laptop(h, 'dana', ['kubectl:prod']);
    const go = async (answer: 'yes' | 'no') => {
      const p = h.run('dana', 'kubectl:prod', ['kubectl', 'rollout', 'restart', 'deploy/web'], { task: 'PLAT-2', step: 'apply', tier: 'W1' });
      const got = await h.poll(l.call('poll'));
      const j = got.jobs[0]!;
      expect(j).toMatchObject({ tier: 'W1', task: 'PLAT-2', step: 'apply' });
      const results = [answer === 'yes' ? { id: j.id, code: 0, stdout: 'restarted', stderr: '', truncated: false, timedOut: false, ms: 900, approval: { answer: 'yes', ms: 800 } }
        : { id: j.id, code: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 500, refused: 'the person said no in the terminal', approval: { answer: 'no', ms: 500 } }];
      h.report(l.call('report', { results }), { results });
      return p;
    };
    expect((await go('yes')).stdout).toBe('restarted');
    expect(audit.find((a) => a.kind === 'link.approved')?.data).toMatchObject({ person: 'dana', credential: 'kubectl:prod', task: 'PLAT-2', step: 'apply', tier: 'W1', by: 'dana', ms: 800 });
    await expect(go('no')).rejects.toThrow(/said no in the terminal/);
    expect(audit.filter((a) => a.kind === 'link.refused').at(-1)?.data).toMatchObject({ by: 'dana in the terminal', approval: 'no', tier: 'W1' });
  });

  it('ssh_run through a link: the job carries the pinned host; a jump host must be offered; no pinned key is refused', async () => {
    const { h } = hub();
    const l = laptop(h, 'dana', ['ssh:web-1']);
    const host = { name: 'web-1', address: 'web-1.example.com', hostKeys: [KEY] };
    const p = h.run('dana', 'ssh:web-1', ['uptime'], { tier: 'R', ssh: { host } });
    const got = await serveOnce(h, l, () => ({ code: 0, stdout: 'up 3 days' }));
    expect(got.jobs[0]).toMatchObject({ credential: 'ssh:web-1', argv: ['uptime'], ssh: { host } });
    expect((await p).stdout).toBe('up 3 days');
    await expect(h.run('dana', 'ssh:web-1', ['uptime'], { tier: 'R', ssh: { host, jump: { name: 'bastion', address: 'bastion.example.com', hostKeys: [KEY] } } })).rejects.toThrow(/offer ssh:bastion too/);
    await expect(h.run('dana', 'ssh:web-1', ['uptime'], { tier: 'R', ssh: { host: { ...host, hostKeys: [] } } })).rejects.toThrow(/pinned host keys/);
  });
});

describe('dop link: slice 3 on core\'s side', () => {
  /** One poll: report each job with what `answer` gives (a full result). */
  async function serveRaw(h: LinkHub, l: ReturnType<typeof laptop>, answer: (j: LinkJob) => Record<string, unknown>) {
    const got = await h.poll(l.call('poll'));
    for (const j of got.jobs) { const results = [{ id: j.id, truncated: false, timedOut: false, ms: 2, stdout: '', stderr: '', ...answer(j) }]; h.report(l.call('report', { results }), { results }); }
    return got;
  }

  it('a copy for one step: the job carries no command, the copy comes back once, audited without any value', async () => {
    const { h, audit } = hub();
    const l = laptop(h, 'dana', ['aws:dev', 'gh:github.com']);
    const want = h.copy('dana', 'aws:dev', { task: 'T-9', step: 'deploy' });
    const exp = Date.now() + 15 * 60_000;
    const got = await serveRaw(h, l, () => ({ code: 0, approval: { answer: 'yes', ms: 5 }, copy: { kind: 'aws-sts', env: { AWS_ACCESS_KEY_ID: 'ASIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'sekret-value-1234567890', AWS_SESSION_TOKEN: 'tok-abcdefghijklmnop' }, files: {}, secrets: ['sekret-value-1234567890', 'tok-abcdefghijklmnop'], expiresAt: exp } }));
    expect(got.jobs).toEqual([expect.objectContaining({ credential: 'aws:dev', argv: [], copy: {}, task: 'T-9', step: 'deploy' })]);
    const c = await want;
    expect(c).toMatchObject({ kind: 'aws-sts', expiresAt: exp, env: { AWS_SECRET_ACCESS_KEY: 'sekret-value-1234567890' } });
    const row = audit.find((a) => a.kind === 'link.copied')!;
    expect(row.data).toMatchObject({ person: 'dana', credential: 'aws:dev', kind: 'aws-sts', expiresAt: exp, env: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'], copy: true });
    expect(audit.some((a) => a.kind === 'link.approved')).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(/sekret-value|tok-abcdef/);
    // a kind with no short-lived form is refused before anything is sent
    await expect(h.copy('dana', 'gh:github.com', { task: 'T-9', step: 'deploy' })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/no short-lived form/) });
  });

  it('a copy that lives too long, or none, is refused; a bad service account is refused before anything is sent', async () => {
    const { h, audit } = hub();
    const l = laptop(h, 'dana', ['kubectl:prod']);
    const long = h.copy('dana', 'kubectl:prod', { task: 'T-1', step: 's' });
    await serveRaw(h, l, () => ({ code: 0, approval: { answer: 'yes', ms: 1 }, copy: { kind: 'kube-exec', env: {}, files: { 'kube/config': '{}' }, secrets: ['x'], expiresAt: Date.now() + 5 * 3_600_000 } }));
    await expect(long).rejects.toMatchObject({ message: expect.stringMatching(/no usable copy/) });
    const none = h.copy('dana', 'kubectl:prod', { task: 'T-1', step: 's' });
    await serveRaw(h, l, () => ({ code: 1, stderr: 'its user is a static token', approval: { answer: 'yes', ms: 1 } }));
    await expect(none).rejects.toMatchObject({ message: expect.stringMatching(/could not mint a copy: its user is a static token/) });
    await expect(h.copy('dana', 'kubectl:prod', { serviceAccount: '../x' })).rejects.toMatchObject({ code: 'bad' });
    // the person said no in the terminal: refused, as for a command
    const no = h.copy('dana', 'kubectl:prod', { task: 'T-1', step: 's' });
    await serveRaw(h, l, () => ({ code: null, refused: 'the person said no in the terminal', approval: { answer: 'no', ms: 1 } }));
    await expect(no).rejects.toMatchObject({ code: 'refused' });
    expect(audit.filter((a) => a.kind === 'link.copied')).toEqual([]);
  });

  it('a result of a command never carries a copy, even if the laptop sends one', async () => {
    const { h } = hub();
    const l = laptop(h, 'dana', ['kubectl:prod']);
    const run = h.run('dana', 'kubectl:prod', ['kubectl', 'get', 'pods'], { tier: 'R' });
    await serveRaw(h, l, () => ({ code: 0, stdout: 'ok', copy: { kind: 'kube-exec', env: {}, files: {}, secrets: [], expiresAt: Date.now() + 60_000 } }));
    const r = await run;
    expect(r).toMatchObject({ code: 0, laptop: 'dana@mac' });
    expect(r).not.toHaveProperty('copy');
  });

  it('delegation: off by default; on, a colleague\'s task runs on the owner\'s laptop, asked every time; revoke ends it', async () => {
    let on = false;
    const dir = mkdtempSync(join(tmpdir(), 'dop-link-del-'));
    const { h, audit } = hub({ delegation: () => on, path: join(dir, 'links.json') });
    const l = laptop(h, 'dana', ['kubectl:prod']);
    expect(() => h.delegate('dana', { credential: 'kubectl:prod', to: ['bob'], hours: 2 })).toThrow(/delegation of link credentials is off/);
    on = true;
    expect(() => h.delegate('dana', { credential: 'kubectl:prod', to: ['bob'], hours: 25 })).toThrow(/at most 24/);
    expect(() => h.delegate('dana', { credential: 'kubectl:prod', to: ['dana'], hours: 2 })).toThrow(/not to yourself/);
    expect(() => h.delegate('dana', { credential: 'kubectl:prod', to: ['nobody'], hours: 2 }, (p) => p === 'bob')).toThrow(/not people of this profile: nobody/);
    const d = h.delegate('dana', { credential: 'kubectl:prod', to: ['bob'], hours: 2, why: 'on call swap' }, (p) => p === 'bob');
    expect(h.delegations('dana')).toEqual([expect.objectContaining({ id: d.id, to: ['bob'] })]);
    expect(h.delegatedToMe('bob')).toHaveLength(1);
    // kept in links.json (names only)
    expect(JSON.parse(profileFile(join(dir, 'links.json')).read()!).delegations).toEqual([expect.objectContaining({ id: d.id, owner: 'dana', credential: 'kubectl:prod' })]);
    // bob has no link: his R command goes to dana's laptop, and asks dana even at R
    const run = h.run('bob', 'kubectl:prod', ['kubectl', 'get', 'pods'], { task: 'T-5', tier: 'R' });
    const got = await serveRaw(h, l, (j) => ({ code: 0, stdout: `for ${j.for}`, approval: { answer: 'yes', ms: 1 } }));
    expect(got.jobs).toEqual([expect.objectContaining({ for: 'bob', tier: 'R' })]);
    const r = await run;
    expect(r).toMatchObject({ code: 0, owner: 'dana', laptop: 'dana@mac', stdout: 'for bob' });
    expect(audit.find((a) => a.kind === 'link.run')!.data).toMatchObject({ person: 'bob', owner: 'dana', delegation: d.id });
    // another credential, another person: not delegated
    await expect(h.run('carol', 'kubectl:prod', ['kubectl', 'get', 'pods'])).rejects.toMatchObject({ code: 'offline', message: expect.stringMatching(/carol has no dop link/) });
    // turned off in the policy: the delegation no longer counts
    on = false;
    await expect(h.run('bob', 'kubectl:prod', ['kubectl', 'get', 'pods'])).rejects.toMatchObject({ message: expect.stringMatching(/bob has no dop link/) });
    on = true;
    // only its owner (or an admin) revokes it
    expect(() => h.revoke(d.id, 'bob')).toThrow(/only the person who delegated it/);
    expect(h.revoke(d.id, 'dana')).toBe(true);
    expect(h.revoke(d.id, 'dana')).toBe(false);
    await expect(h.run('bob', 'kubectl:prod', ['kubectl', 'get', 'pods'])).rejects.toMatchObject({ message: expect.stringMatching(/bob has no dop link/) });
    expect(audit.map((a) => a.kind)).toEqual(expect.arrayContaining(['link.delegated', 'link.revoked']));
  });

  it('delegation ends by itself at its end; the colleague\'s own link comes first', async () => {
    let t = Date.now();
    const { h } = hub({ delegation: () => true, now: () => t });
    const dl = laptop(h, 'dana', ['kubectl:prod']);
    const bl = laptop(h, 'bob', ['kubectl:prod']);
    h.delegate('dana', { credential: 'kubectl:prod', to: ['bob'], hours: 1 });
    const run = h.run('bob', 'kubectl:prod', ['kubectl', 'get', 'pods'], { tier: 'R' });
    const got = await serveRaw(h, bl, () => ({ code: 0, stdout: 'mine' }));
    expect(got.jobs[0]).not.toHaveProperty('for');
    expect(await run).toMatchObject({ stdout: 'mine' });
    expect((await run).owner).toBeUndefined();
    void dl;
    t += 2 * 3_600_000;
    expect(h.delegations('dana')).toEqual([]);
  });
});
