/**
 * `dop server toolbox pin`: the digest of the workers' image (DOP_TOOLBOX), so it can be pinned. doctor warns while
 * it is a tag: a tag can be moved, a digest names exactly the image that was checked.
 */
import { execFile } from 'node:child_process';
import type { Io } from './commands.js';
import { TOOLBOX_DEFAULT } from './execution.js';
import { parse } from './task.js';

export const TOOLBOX_HELP = `dop server toolbox: the workers' image

usage:
  toolbox pin [--image <ref>] [--from auto|local|registry]

  pin       prints the line to use, DOP_TOOLBOX=<image>@sha256:<digest>, for the image in --image, else DOP_TOOLBOX,
            else ${TOOLBOX_DEFAULT}
  --from    where the digest comes from:
              local     the image on this machine: Docker (docker image inspect), or the node's containerd
                        (crictl inspecti, ctr -n k8s.io): the image the workers run when it is pulled IfNotPresent
              registry  the registry's manifest of the tag now (anonymous, or a public image)
              auto      local first, then the registry (default)

Put the printed line into core's environment (compose: .env or compose.workers.yaml; Kubernetes: the DOP_TOOLBOX
value in kubernetes/base/core.yaml) and restart core. doctor then stops warning.`;

export interface ImageRef { registry: string; repository: string; tag?: string; digest?: string }

/** docker.io/library/x:m8, x:m8, ghcr.io/o/x@sha256:… → registry, repository, tag or digest (Docker's defaults). */
export function parseImage(ref: string): ImageRef {
  let rest = ref.trim();
  let digest: string | undefined;
  const at = rest.indexOf('@');
  if (at >= 0) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  const first = rest.split('/')[0]!;
  const hasRegistry = rest.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  let registry = hasRegistry ? first : 'docker.io';
  let repository = hasRegistry ? rest.slice(first.length + 1) : rest;
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
  if (!repository || !/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(repository)) throw new Error(`"${ref}" is not an image reference`);
  if (digest && !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`"${digest}" is not a sha256 digest`);
  return { registry, repository, ...(tag ? { tag } : !digest ? { tag: 'latest' } : {}), ...(digest ? { digest } : {}) };
}

const name = (r: ImageRef) => `${r.registry}/${r.repository}`;
/** The same repository, however it is written (docker.io/library/x and x are one). */
const sameRepo = (a: string, r: ImageRef) => { try { return name(parseImage(a)) === name(r); } catch { return false; } };

export type Run = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;
type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string> }) => Promise<{ status: number; headers: { get(n: string): string | null }; json(): Promise<unknown> }>;

const run0: Run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 127) : 0, stdout: String(stdout) }));
});

const DIGEST = /sha256:[0-9a-f]{64}/;

/** The digest of the image on this machine: Docker, then the node's containerd (crictl, ctr). */
export async function localDigest(r: ImageRef, run: Run = run0): Promise<{ digest: string; from: string } | undefined> {
  const ref = `${name(r)}:${r.tag}`;
  const short = r.registry === 'docker.io' ? `${r.repository.replace(/^library\//, '')}:${r.tag}` : ref;
  for (const want of [ref, short]) {
    const d = await run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', want]);
    if (d.code === 0) {
      try {
        const hit = (JSON.parse(d.stdout) as string[] | null ?? []).find((x) => sameRepo(x.split('@')[0]!, r));
        if (hit) return { digest: DIGEST.exec(hit)![0], from: 'Docker on this machine' };
      } catch { /* not JSON */ }
    }
  }
  const c = await run('crictl', ['inspecti', '-o', 'json', ref]);
  if (c.code === 0) {
    try {
      const j = JSON.parse(c.stdout) as { status?: { repoDigests?: string[] } };
      const hit = (j.status?.repoDigests ?? []).find((x) => sameRepo(x.split('@')[0]!, r));
      if (hit) return { digest: DIGEST.exec(hit)![0], from: "the node's containerd (crictl)" };
    } catch { /* not JSON */ }
  }
  const t = await run('ctr', ['-n', 'k8s.io', 'images', 'ls', `name==${ref}`]);
  if (t.code === 0) {
    const line = t.stdout.split('\n').find((l) => l.startsWith(`${ref} `) || l.startsWith(`${ref}\t`));
    const m = line ? DIGEST.exec(line) : null;
    if (m) return { digest: m[0], from: "the node's containerd (ctr)" };
  }
  return undefined;
}

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** The registry's digest of the tag now: a HEAD of the manifest, with an anonymous pull token when it asks for one. */
export async function registryDigest(r: ImageRef, f: Fetch = (u, i) => fetch(u, i) as never): Promise<string> {
  const host = r.registry === 'docker.io' ? 'registry-1.docker.io' : r.registry;
  const url = `https://${host}/v2/${r.repository}/manifests/${r.tag}`;
  let res = await f(url, { method: 'HEAD', headers: { Accept: ACCEPT } });
  if (res.status === 401) {
    const ch = res.headers.get('www-authenticate') ?? '';
    const p = Object.fromEntries([...ch.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    if (!/^Bearer/i.test(ch) || !p.realm) throw new Error(`${host} wants a sign-in this command does not do: use --from local after a docker pull`);
    const t = new URL(p.realm);
    if (p.service) t.searchParams.set('service', p.service);
    t.searchParams.set('scope', p.scope ?? `repository:${r.repository}:pull`);
    const tr = await f(t.toString());
    if (tr.status !== 200) throw new Error(`${host}: no pull token (HTTP ${tr.status}); a private image: use --from local after a docker pull`);
    const j = await tr.json() as { token?: string; access_token?: string };
    res = await f(url, { method: 'HEAD', headers: { Accept: ACCEPT, Authorization: `Bearer ${j.token ?? j.access_token ?? ''}` } });
  }
  if (res.status !== 200) throw new Error(`${host} answered HTTP ${res.status} for ${r.repository}:${r.tag}`);
  const d = res.headers.get('docker-content-digest') ?? '';
  if (!DIGEST.test(d)) throw new Error(`${host} sent no digest for ${r.repository}:${r.tag}`);
  return DIGEST.exec(d)![0];
}

/** The pinned reference: the repository as it was written, and the digest (the tag is dropped: the digest decides). */
export function pinned(ref: string, digest: string): string {
  const base = ref.split('@')[0]!;
  const colon = base.lastIndexOf(':');
  return `${colon > base.lastIndexOf('/') ? base.slice(0, colon) : base}@${digest}`;
}

export async function toolbox(args: string[], io: Io, deps: { run?: Run; fetch?: Fetch; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const fl = parse(args);
  const sub = fl.pos[0];
  if (!sub || sub === 'help' || fl.f.help !== undefined) { io.out(TOOLBOX_HELP); return sub ? 0 : 2; }
  if (sub !== 'pin') { io.err(TOOLBOX_HELP); return 2; }
  const env = deps.env ?? process.env;
  const ref = fl.f.image || env.DOP_TOOLBOX || TOOLBOX_DEFAULT;
  const from = fl.f.from ?? 'auto';
  if (!['auto', 'local', 'registry'].includes(from)) { io.err('--from is auto, local or registry'); return 2; }
  let r: ImageRef;
  try { r = parseImage(ref); } catch (e) { io.err((e as Error).message); return 2; }
  if (r.digest) { io.err(`${ref} is pinned already`); io.out(`DOP_TOOLBOX=${ref}`); return 0; }
  let found: { digest: string; from: string } | undefined;
  if (from !== 'registry') found = await localDigest(r, deps.run);
  if (!found && from !== 'local') {
    try { found = { digest: await registryDigest(r, deps.fetch), from: `the registry ${r.registry}` }; } catch (e) { io.err((e as Error).message); }
  }
  if (!found) {
    io.err(`no digest for ${ref}${from === 'local' ? ' on this machine' : ''}: pull or import it first (docker pull, or k3s ctr images import), or try --from ${from === 'local' ? 'registry' : 'local'}`);
    return 1;
  }
  io.err(`${ref}: ${found.digest} (from ${found.from})`);
  io.out(`DOP_TOOLBOX=${pinned(ref, found.digest)}`);
  return 0;
}
