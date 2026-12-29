/**
 * A native dop's workers (docs/laptop.md, dop under a second user on a laptop; A dedicated dop user): the mounts per
 * engine (rootless Podman keep-id and :z, Docker --user uid:gid), read-only unless ticked, never the home itself, never
 * outside the home unless allowed, never another user's folder; --whole-home read-only with the startup files
 * read-only over every read-write subfolder; the warnings of a home that looks like a person's;
 * --whole-home shows what agents get without waiting; with the Policy opt-in it asks again when that changes.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dirProblem, LocalFolders, mountPlan, parseDirs, PROTECTED_DIRS } from '../src/local-mounts.js';
import { homeInventory, homeWarnings, sshFingerprint, WholeHomeGate, type HomeInventory } from '../src/whole-home.js';

const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
function home() {
  const h = realpathSync(mkdtempSync(join(tmpdir(), 'dop-home-')));
  for (const d of ['src/app', 'notes', '.ssh', '.config/gh', '.config/fish', 'work/.git']) mkdirSync(join(h, d), { recursive: true });
  writeFileSync(join(h, '.bashrc'), '# fixture\n');
  writeFileSync(join(h, '.gitconfig'), '[user]\n');
  writeFileSync(join(h, '.ssh', 'config'), 'Host x\n');
  return h;
}

describe('local folders in a native dop\'s workers', () => {
  it('rootless Podman on Linux: keep-id, :z, read-only unless ticked', () => {
    const h = home();
    const p = mountPlan({ engine: 'podman', rootless: true, platform: 'linux', uid, gid, home: h, dirs: [{ path: join(h, 'src/app'), rw: false }, { path: join(h, 'notes'), rw: true }] });
    expect(p.problems).toEqual([]);
    expect(p.userns).toBe('keep-id');
    expect(p.user).toBe(`${uid}:${gid}`);
    expect(p.binds).toEqual([`${h}/src/app:/work/local/app:ro,z`, `${h}/notes:/work/local/notes:rw,z`]);
  });
  it('Docker: --user uid:gid, no keep-id, no relabel; Podman on macOS: no :z', () => {
    const h = home();
    const d = mountPlan({ engine: 'docker', rootless: false, platform: 'linux', uid, gid, home: h, dirs: [{ path: join(h, 'src/app'), rw: true }] });
    expect(d.userns).toBeUndefined();
    expect(d.user).toBe(`${uid}:${gid}`);
    expect(d.binds).toEqual([`${h}/src/app:/work/local/app:rw`]);
    const m = mountPlan({ engine: 'podman', rootless: true, platform: 'darwin', uid, gid, home: h, dirs: [{ path: join(h, 'src/app'), rw: false }] });
    expect(m.binds).toEqual([`${h}/src/app:/work/local/app:ro`]);
  });
  it('refused: the home itself, a folder above it, outside it (unless allowed), a link out of it, .ssh read-write, not a folder', () => {
    const h = home();
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'dop-outside-')));
    symlinkSync(out, join(h, 'link-out'));
    expect(dirProblem(h, { home: h, uid })).toMatch(/whole home/);
    expect(dirProblem('/', { home: h, uid })).toMatch(/holds the home/);
    expect(dirProblem(out, { home: h, uid })).toMatch(/outside/);
    expect(dirProblem(join(h, 'link-out'), { home: h, uid })).toMatch(/outside/);
    expect(dirProblem(out, { home: h, uid, outside: true })).toBeUndefined();
    expect(dirProblem(join(h, '.bashrc'), { home: h, uid })).toMatch(/not a folder/);
    expect(dirProblem(join(h, 'nope'), { home: h, uid })).toMatch(/not a folder|not there/);
    // another user's folder: its owner is not this uid
    expect(dirProblem(join(h, 'notes'), { home: h, uid: uid + 1 })).toMatch(/another user|not yours|owner/);
    const p = mountPlan({ engine: 'docker', rootless: false, platform: 'linux', uid, gid, home: h, dirs: [{ path: out, rw: false }, { path: join(h, '.ssh'), rw: true }] });
    expect(p.binds).toEqual([]);
    expect(p.problems).toHaveLength(2);
  });
  it('a read-write folder that holds startup files: those stay read-only over it', () => {
    const h = home();
    const p = mountPlan({ engine: 'podman', rootless: true, platform: 'linux', uid, gid, home: h, dirs: [{ path: join(h, '.config'), rw: true }] });
    expect(p.binds[0]).toBe(`${h}/.config:/work/local/.config:rw,z`);
    expect(p.binds).toContain(`${h}/.config/fish:/work/local/.config/fish:ro,z`);
    // a startup folder not there yet is made (empty), so it is read-only too
    expect(p.make).toContain(join(h, '.config/autostart'));
    expect(p.binds).toContain(`${h}/.config/autostart:/work/local/.config/autostart:ro,z`);
  });
});

describe('--whole-home', () => {
  it('the whole home read-only, never relabelled; the tools pointed at it', () => {
    const h = home();
    const p = mountPlan({ engine: 'podman', rootless: true, platform: 'linux', uid, gid, home: h, dirs: [], wholeHome: { rw: [] } });
    expect(p.binds).toEqual([`${h}:/work/home:ro`]);
    expect(p.securityOpt).toEqual(['label=disable']);
    expect(p.env).toContain('GH_CONFIG_DIR=/work/home/.config/gh');
    expect(p.env).toContain('KUBECONFIG=/work/home/.kube/config');
    expect(p.env.join(' ')).toMatch(/AWS_SHARED_CREDENTIALS_FILE=\/work\/home\/.aws\/credentials/);
  });
  it('a read-write subfolder: the startup files and .ssh under it stay read-only; the home root and .ssh never read-write', () => {
    const h = home();
    mkdirSync(join(h, 'work', '.config', 'fish'), { recursive: true });
    const p = mountPlan({ engine: 'docker', rootless: false, platform: 'linux', uid, gid, home: h, dirs: [], wholeHome: { rw: ['work', '.', '.ssh', '.config', 'missing'] } });
    expect(p.binds[0]).toBe(`${h}:/work/home:ro`);
    expect(p.binds).toContain(`${h}/work:/work/home/work:rw`);
    expect(p.binds).toContain(`${h}/.config:/work/home/.config:rw`);
    for (const rel of PROTECTED_DIRS.filter((r) => r.startsWith('.config/'))) expect(p.binds).toContain(`${h}/${rel}:/work/home/${rel}:ro`);
    expect(p.binds.some((b) => b.startsWith(`${h}/.ssh:`) && b.endsWith(':rw'))).toBe(false);
    expect(p.problems.join('\n')).toMatch(/home folder itself stays read-only/);
    expect(p.problems.join('\n')).toMatch(/\.ssh is never read-write/);
    expect(p.problems.join('\n')).toMatch(/missing: not a folder/);
  });
  it('the ticks of the dashboard: only for folders the command line gave, .ssh never', () => {
    const h = home();
    const dataDir = mkdtempSync(join(tmpdir(), 'dop-lf-'));
    const lf = new LocalFolders({ DOP_WORKSPACE_DIRS: `${join(h, 'src/app')}\n${join(h, 'notes')}:rw`, DOP_WORKER_ENGINE: 'podman', DOP_WORKER_ROOTLESS: '1' }, { uid, gid, home: h, platform: 'linux' });
    lf.configure(join(dataDir, 'local-folders.json'));
    expect(parseDirs(`${h}/a:rw\n${h}/b`)).toEqual([{ path: `${h}/a`, rw: true }, { path: `${h}/b`, rw: false }]);
    expect(lf.plan().binds).toEqual([`${h}/src/app:/work/local/app:ro,z`, `${h}/notes:/work/local/notes:rw,z`]);
    lf.setRw('anna', join(h, 'src/app'), true);
    lf.setRw('anna', join(h, 'notes'), false);
    expect(lf.plan().binds).toEqual([`${h}/src/app:/work/local/app:rw,z`, `${h}/notes:/work/local/notes:ro,z`]);
    expect(() => lf.setRw('anna', join(h, 'work'), true)).toThrow(/not one of|not a local folder|command line/);
    chmodSync(dataDir, 0o700);
  });
  it('warnings: an admin, the first user, browser profiles', () => {
    const h = home();
    mkdirSync(join(h, '.mozilla'), { recursive: true });
    const w = homeWarnings({ home: h, uid: 1000, platform: 'linux', groups: ['anna', 'sudo'] });
    expect(w.join('\n')).toMatch(/sudo/);
    expect(w.join('\n')).toMatch(/1000/);
    expect(w.join('\n')).toMatch(/browser/i);
    expect(homeWarnings({ home: h, uid: 501, platform: 'darwin', groups: ['staff', 'admin'], exists: () => false }).join('\n')).toMatch(/501[\s\S]*admin|admin[\s\S]*501/);
    expect(homeWarnings({ home: h, uid: 1234, platform: 'linux', groups: ['dop'], exists: () => false })).toEqual([]);
  });
  it('by default nothing waits: the card is information, Got it hides it, a change brings it back and is logged', async () => {
    const h = home();
    writeFileSync(join(h, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtur dop@laptop\n');
    const fp = sshFingerprint('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtur dop@laptop');
    const scan = () => homeInventory({ home: h, user: 'dop', uid: 1000, platform: 'linux', groups: ['dop', 'sudo'], cli: async () => ({ at: 0, items: [{ id: 'gh:github.com:dop-bot', title: 'GitHub dop-bot (gh)', cli: 'gh', service: 'GitHub', host: 'github.com', account: 'dop-bot', type: 'github-token', scopes: ['repo'] }] } as any) });
    const dataDir = mkdtempSync(join(tmpdir(), 'dop-wh-'));
    const logs: string[] = [];
    const gate = new WholeHomeGate({ scan, statePath: join(dataDir, 'whole-home.json'), log: (x) => logs.push(x) });
    // before the scan finished: no wait either
    expect(gate.gate()).toBeUndefined();
    await gate.refresh();
    expect(gate.confirmRequired()).toBe(false);
    expect(gate.gate()).toBeUndefined();
    const [card] = gate.inbox(true) as any[];
    expect(card.info).toBe(true);
    expect(card.confirm).toBe(false);
    expect(card.warnings.join('\n')).toMatch(/1000[\s\S]*sudo/);
    const titles = card.items.map((x: any) => `${x.title} ${x.detail ?? ''}`).join('\n');
    expect(titles).toMatch(/dop-bot/);
    expect(titles).toContain(fp);
    const hl = gate.health();
    expect(hl.waiting).toBeNull();
    expect(hl.items?.length).toBe(card.items.length);
    // Got it: a person only, the hash of the list they read
    expect(() => gate.seen('mcp:x', [], card.hash)).toThrow();
    expect(() => gate.seen('anna', [], 'old-hash')).toThrow();
    gate.seen('anna', [], card.hash);
    expect(gate.inbox(true)).toEqual([]);
    // a new key: a log line, Health's last change, the card again; still nothing waits
    writeFileSync(join(h, '.ssh', 'id_rsa'), 'not a real key\n');
    await gate.refresh();
    expect(gate.gate()).toBeUndefined();
    expect(logs.join('\n')).toMatch(/changed[\s\S]*ssh:id_rsa[\s\S]*do not wait/);
    expect(gate.health().lastChange?.added).toEqual(['ssh:id_rsa']);
    const [again] = gate.inbox(true) as any[];
    expect(again.info).toBe(true);
    expect(again.changed.added).toEqual(['ssh:id_rsa']);
    // the opt-in (Policy spec.wholeHome.confirm: true) turns the gate on for the same state
    let on = false;
    gate.confirmWhen('acme', () => on);
    expect(gate.gate()).toBeUndefined();
    on = true;
    expect(gate.confirmRequired()).toBe(true);
    expect(gate.gate()).toMatch(/confirm/i);
  });
  it('with Policy spec.wholeHome.confirm: true the card asks for the typed name; sandbox agents wait; a new key asks again', async () => {
    const h = home();
    writeFileSync(join(h, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtur dop@laptop\n');
    const fp = sshFingerprint('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtur dop@laptop');
    expect(fp).toMatch(/^ssh-ed25519 SHA256:/);
    const scan = () => homeInventory({ home: h, user: 'dop', uid: 1234, platform: 'linux', groups: ['dop'], cli: async () => ({ at: 0, items: [{ id: 'gh:github.com:dop-bot', title: 'GitHub dop-bot (gh)', cli: 'gh', service: 'GitHub', host: 'github.com', account: 'dop-bot', type: 'github-token', scopes: ['repo'] }] } as any) });
    const dataDir = mkdtempSync(join(tmpdir(), 'dop-wh-'));
    const gate = new WholeHomeGate({ scan, statePath: join(dataDir, 'whole-home.json'), confirm: () => true });
    expect(gate.gate()).toMatch(/not finished/);
    await gate.refresh();
    expect(gate.gate()).toMatch(/confirm/i);
    const [card] = gate.inbox(true) as any[];
    expect(card.wholeHome).toBe(true);
    const titles = card.items.map((x: any) => `${x.kind} ${x.title} ${x.detail ?? ''}`).join('\n');
    expect(titles).toMatch(/GitHub/);
    expect(titles).toMatch(/dop-bot/);
    expect(titles).toContain(fp);
    expect(() => gate.confirm('anna', [], 'nobody', card.hash)).toThrow();
    expect(() => gate.confirm('mcp:x', [], 'dop', card.hash)).toThrow();
    expect(() => gate.confirm('anna', [], 'dop', 'old-hash')).toThrow();
    gate.confirm('anna', [], 'dop', card.hash);
    expect(gate.gate()).toBeUndefined();
    expect(gate.inbox(true)).toEqual([]);
    // a new key: asks again, the new one marked
    writeFileSync(join(h, '.ssh', 'id_rsa'), 'not a real key\n');
    await gate.refresh();
    expect(gate.gate()).toMatch(/changed|confirm/i);
    const [again] = gate.inbox(true) as any[];
    expect(again.changed.added.length).toBe(1);
    // a new gate over the same state (a restart): the confirmation of before is kept for the same set
    const g2 = new WholeHomeGate({ scan, statePath: join(dataDir, 'whole-home.json'), confirm: () => true });
    await g2.refresh();
    expect(g2.gate()).toMatch(/changed|confirm/i);
  });
});
