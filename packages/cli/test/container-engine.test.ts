/**
 * Docker or Podman for `dop local …` (docs/laptop.md, Podman): which one is used, how compose reaches it, and the
 * message of each failure. The probes are mocked: a table of commands and what they print.
 */
import { describe, expect, it } from 'vitest';
import { MSG, detectEngine, wantedEngine, type Capture, type DetectOpts, type Env, type ProbeResult } from '../src/container-engine.js';

const DV = 'docker version --format {{.Server.Version}}';
const PV = 'podman version --format {{.Client.Version}}';
const MI = 'podman machine inspect --format {{.State}}|{{.ConnectionInfo.PodmanSocket.Path}}|{{.Rootful}}';
const PI = 'podman info --format {{.Host.Security.Rootless}}|{{.Host.RemoteSocket.Path}}|{{.Host.RemoteSocket.Exists}}';
const PING = 'podman info --format {{.Version.Version}}';
const SOCK = '/var/folders/ab/T/podman/podman-machine-default-api.sock';
const PROVIDER = '>>>> Executing external compose provider "/opt/homebrew/bin/docker-compose". Please see podman-compose(1) for how to disable this message. <<<<\n';

/** A machine of commands: argv joined by spaces → what it prints. A program not named anywhere is not on PATH (127). */
function machine(table: Record<string, Partial<ProbeResult>>) {
  const seen: { argv: string[]; env?: Env }[] = [];
  const programs = new Set(Object.keys(table).map((k) => k.split(' ')[0]));
  const capture: Capture = (argv, env) => {
    seen.push({ argv, ...(env ? { env } : {}) });
    const hit = table[argv.join(' ')];
    if (hit) return { code: 0, out: '', err: '', ...hit };
    return programs.has(argv[0]!) ? { code: 1, out: '', err: `unknown: ${argv.join(' ')}` } : { code: 127, out: '', err: 'ENOENT' };
  };
  return { capture, seen };
}

const opts = (m: { capture: Capture }, o: Partial<DetectOpts> = {}): DetectOpts => ({ env: {}, platform: 'darwin', home: '/Users/second', capture: m.capture, readlink: () => undefined, exists: () => true, ...o });

const podmanMac = (extra: Record<string, Partial<ProbeResult>> = {}) => ({
  [PV]: { out: '6.2.1\n' },
  [MI]: { out: `running|${SOCK}|false\n` },
  [PING]: { out: '6.2.1\n' },
  ...extra,
});

describe('which engine', () => {
  it('auto: Docker whose daemon answers, with the compose plugin', () => {
    const m = machine({ [DV]: { out: '29.5.2' }, 'docker compose version': { out: 'Docker Compose version v5.8.1' }, ...podmanMac() });
    const e = detectEngine(opts(m));
    expect(e).toMatchObject({ name: 'docker', compose: ['docker', 'compose'], composeEnv: {}, cli: 'docker' });
    expect(m.seen.some((s) => s.argv[0] === 'podman')).toBe(false);
  });

  it('auto: Docker with docker-compose (v2, standalone) when the plugin is not there', () => {
    const m = machine({ [DV]: { out: '29.5.2' }, 'docker-compose version': { out: 'Docker Compose version v5.8.1' } });
    expect(detectEngine(opts(m))).toMatchObject({ name: 'docker', compose: ['docker-compose'] });
  });

  it("auto on a second macOS user: the main user's Docker is refused, so Podman's own machine is used", () => {
    const m = machine({
      [DV]: { code: 1, err: 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock' },
      ...podmanMac({ 'podman compose version': { err: PROVIDER, out: 'Docker Compose version 5.8.1\n' } }),
    });
    const e = detectEngine(opts(m));
    expect(e).toMatchObject({ name: 'podman', compose: ['podman', 'compose'], cli: 'podman', rootless: true });
    // DOCKER_HOST even for podman compose: a DOCKER_HOST of another engine in the environment would win otherwise
    expect(e).toMatchObject({ composeEnv: { DOCKER_HOST: `unix://${SOCK}`, PODMAN_COMPOSE_WARNING_LOGS: 'false' } });
  });

  it('podman compose only when its provider is docker-compose; else docker-compose itself at the machine socket', () => {
    const m = machine(podmanMac({ 'podman compose version': { out: 'podman-compose version 1.5.0\npodman version 6.2.1' }, 'docker-compose version': { out: 'Docker Compose version v5.8.1' } }));
    const e = detectEngine(opts(m, { env: { DOP_CONTAINER_ENGINE: 'podman' } }));
    expect(e).toMatchObject({ name: 'podman', compose: ['docker-compose'], composeEnv: { DOCKER_HOST: `unix://${SOCK}` } });
    expect(m.seen.find((s) => s.argv.join(' ') === 'docker-compose version')!.env).toEqual({ DOCKER_HOST: `unix://${SOCK}` });
  });

  it('…or the docker compose plugin at the machine socket', () => {
    const m = machine(podmanMac({ 'docker compose version': { out: 'Docker Compose version v5.8.1' } }));
    expect(detectEngine(opts(m, { flag: 'podman' }))).toMatchObject({ compose: ['docker', 'compose'], composeEnv: { DOCKER_HOST: `unix://${SOCK}` } });
  });

  it('podman-compose alone is refused, with what to install', () => {
    const m = machine(podmanMac({ 'podman compose version': { out: 'podman-compose version 1.5.0' } }));
    expect(detectEngine(opts(m, { flag: 'podman' }))).toEqual({ error: MSG.podmanCompose() });
    expect(MSG.podmanCompose()).toContain('brew install docker-compose');
  });

  it('a rootful machine is not rootless', () => {
    const m = machine(podmanMac({ [MI]: { out: `running|${SOCK}|true` }, 'podman compose version': { out: 'Docker Compose version 5.8.1' } }));
    expect(detectEngine(opts(m, { flag: 'podman' }))).toMatchObject({ rootless: false });
  });

  it('Linux, rootless: the socket from podman info', () => {
    const m = machine({ [PV]: { out: '5.4.0' }, [PI]: { out: 'true|/run/user/1000/podman/podman.sock|true' }, [PING]: { out: '5.4.0' }, 'docker-compose version': { out: 'Docker Compose version v2.40.0' } });
    expect(detectEngine(opts(m, { platform: 'linux', home: '/home/anna', flag: 'podman' }))).toMatchObject({ name: 'podman', rootless: true, compose: ['docker-compose'], composeEnv: { DOCKER_HOST: 'unix:///run/user/1000/podman/podman.sock' } });
  });

  it('the flag wins over DOP_CONTAINER_ENGINE, which wins over the last up; auto finds one again', () => {
    expect(wantedEngine({ flag: 'docker', env: { DOP_CONTAINER_ENGINE: 'podman' }, saved: 'podman' })).toEqual({ want: 'docker', from: '--engine' });
    expect(wantedEngine({ env: { DOP_CONTAINER_ENGINE: 'Podman' }, saved: 'docker' })).toEqual({ want: 'podman', from: 'DOP_CONTAINER_ENGINE' });
    expect(wantedEngine({ env: {}, saved: 'podman' })).toEqual({ want: 'podman', from: 'the last dop local up' });
    expect(wantedEngine({ flag: 'auto', env: {}, saved: 'podman' })).toEqual({ from: '--engine' });
    expect(wantedEngine({ env: { DOP_CONTAINER_ENGINE: 'rkt' } })).toBe('DOP_CONTAINER_ENGINE: docker, podman or auto (got rkt)');
  });

  it('a docker that is Podman (podman-docker) counts as Podman', () => {
    const m = machine({ [DV]: { out: '6.2.1', err: 'Emulate Docker CLI using podman. Create /etc/containers/nodocker to quiet msg.' }, ...podmanMac({ 'podman compose version': { out: 'Docker Compose version 5.8.1' } }) });
    expect(detectEngine(opts(m))).toMatchObject({ name: 'podman' });
  });
});

describe('what is missing, precisely', () => {
  it('neither CLI', () => {
    const e = detectEngine(opts(machine({})));
    expect(e).toEqual({ error: MSG.noEngine('darwin') });
    expect(MSG.noEngine('darwin')).toContain('neither docker nor podman');
    expect(MSG.noEngine('linux')).toContain('systemctl --user enable --now podman.socket');
  });

  it('Docker without compose', () => {
    const e = detectEngine(opts(machine({ [DV]: { out: '29.5.2' } }), { platform: 'linux', home: '/home/a' }));
    expect(e).toEqual({ error: MSG.composeMissing('linux') });
    expect(MSG.composeMissing('linux')).toContain('docker-compose-plugin');
  });

  it('the daemon is not running: the command that starts it', () => {
    const r = { code: 1, err: 'Cannot connect to the Docker daemon at unix:///Users/second/.orbstack/run/docker.sock. Is the docker daemon running?' };
    const e = detectEngine(opts(machine({ [DV]: r })));
    expect('error' in e && e.error).toContain('open -a OrbStack');
    const l = detectEngine(opts(machine({ [DV]: { code: 1, err: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' } }), { platform: 'linux', home: '/home/a' }));
    expect('error' in l && l.error).toContain('sudo systemctl start docker');
  });

  it("another macOS user's Docker: by the socket's path, or by where /var/run/docker.sock points", () => {
    const a = detectEngine(opts(machine({ [DV]: { code: 1, err: 'Cannot connect to the Docker daemon at unix:///Users/main/.orbstack/run/docker.sock. Is the docker daemon running?' } })));
    expect('error' in a && a.error).toContain('belongs to another user (main)');
    expect('error' in a && a.error).toContain('OrbStack and Docker Desktop run for the macOS user who started them');
    const b = detectEngine(opts(machine({ [DV]: { code: 1, err: 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock' } }), { readlink: (p) => (p === '/var/run/docker.sock' ? '/Users/main/.docker/run/docker.sock' : undefined) }));
    expect('error' in b && b.error).toContain('/var/run/docker.sock → /Users/main/.docker/run/docker.sock');
    // as a second macOS user sees it while the main user's Docker Desktop is not running (Docker CLI 29)
    const real = 'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory';
    const c = detectEngine(opts(machine({ [DV]: { code: 1, err: real } }), { readlink: (p) => (p === '/var/run/docker.sock' ? '/Users/main/.docker/run/docker.sock' : undefined) }));
    expect('error' in c && c.error).toContain('The Docker here belongs to another user (main): /var/run/docker.sock → /Users/main/.docker/run/docker.sock');
  });

  it('permission denied on Linux: the docker group, or rootless Podman', () => {
    const e = detectEngine(opts(machine({ [DV]: { code: 1, err: 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock' } }), { platform: 'linux', home: '/home/a' }));
    expect('error' in e && e.error).toContain('sudo usermod -aG docker $USER');
  });

  it('Podman without a machine: init with the sizes, then start', () => {
    const e = detectEngine(opts(machine({ [PV]: { out: '6.2.1' }, [MI]: { code: 125, err: 'Error: podman-machine-default: VM does not exist' } })));
    expect(e).toEqual({ error: MSG.podmanNoMachine() });
    expect(MSG.podmanNoMachine()).toContain('podman machine init --cpus 4 --memory 4096');
  });

  it('a stopped machine: podman machine start', () => {
    const e = detectEngine(opts(machine({ [PV]: { out: '6.2.1' }, [MI]: { out: `stopped|${SOCK}|false` } })));
    expect(e).toEqual({ error: MSG.podmanMachineStopped('stopped') });
    expect(MSG.podmanMachineStopped('stopped')).toContain('podman machine start');
  });

  it('Linux without the API socket: systemctl --user enable --now podman.socket', () => {
    const m = machine({ [PV]: { out: '5.4.0' }, [PI]: { out: 'true|/run/user/1000/podman/podman.sock|false' } });
    const e = detectEngine(opts(m, { platform: 'linux', home: '/home/a', flag: 'podman' }));
    expect('error' in e && e.error).toContain('systemctl --user enable --now podman.socket');
  });

  it('Linux: podman info says the socket exists, but no file is there (no systemd)', () => {
    const m = machine({ [PV]: { out: '6.2.1' }, [PI]: { out: 'true|/run/user/1000/podman/podman.sock|true' }, [PING]: { out: '6.2.1' }, 'docker-compose version': { out: 'Docker Compose version v5' } });
    expect(detectEngine(opts(m, { platform: 'linux', home: '/home/a', flag: 'podman', exists: () => false }))).toEqual({ error: MSG.podmanNoSocket(true, '/run/user/1000/podman/podman.sock') });
  });

  it("someone else's Podman socket: permission denied", () => {
    const m = machine(podmanMac({ [PING]: { code: 125, err: 'Error: dial unix /x.sock: connect: permission denied' } }));
    expect(detectEngine(opts(m, { flag: 'podman' }))).toEqual({ error: MSG.podmanSocketDenied(SOCK) });
  });

  it('no compose for Podman at all', () => {
    expect(detectEngine(opts(machine(podmanMac()), { flag: 'podman' }))).toEqual({ error: MSG.podmanComposeMissing() });
  });

  it('asked for an engine that is not there', () => {
    expect(detectEngine(opts(machine({ [DV]: { out: '29' } }), { flag: 'podman' }))).toEqual({ error: MSG.noPodman() });
    expect(detectEngine(opts(machine(podmanMac()), { env: { DOP_CONTAINER_ENGINE: 'docker' } }))).toEqual({ error: MSG.noDocker() });
    expect(detectEngine(opts(machine({}), { flag: 'lxc' }))).toEqual({ error: '--engine: docker, podman or auto (got lxc)' });
  });

  it("auto, both broken: Podman's message (the one to fix), Docker's reason after it", () => {
    const m = machine({ [DV]: { code: 1, err: 'Cannot connect to the Docker daemon at unix:///Users/main/.docker/run/docker.sock.' }, [PV]: { out: '6.2.1' }, [MI]: { out: `stopped|${SOCK}|false` } });
    const e = detectEngine(opts(m));
    expect('error' in e && e.error).toMatch(/^Podman's machine is stopped[\s\S]*\(Docker: The Docker here belongs to another user \(main\)/);
  });
});
