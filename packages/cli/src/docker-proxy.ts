import type { Io } from './commands.js';

export const DOCKER_PROXY_HELP = `dop server docker-proxy --listen <socket> --image <ref|prefix@> --workspace <ws> [options]

Runs the restricted Docker API proxy. Core talks to Docker only through this socket: it may create hardened worker
containers of the allowed images, and start, exec, inspect and remove only containers with its workspace label.
Everything else is refused (403) and logged.

  --listen <path>       socket to serve (core's DOCKER_HOST)
  --upstream <path>     Docker socket (default /var/run/docker.sock)
  --image <ref>         allowed image; repeat; a prefix ending in "@" or ":" allows pinned digests or tags
  --workspace <ws>      workspace served; repeat
  --network <name>      network a worker may join besides "none"; repeat
  --db-image <ref>      the db-runner image (sql_query's database clients); repeat; same forms as --image
  --db-network <name>   network only a db-runner container may join (it reaches the databases); repeat`;

export async function dockerProxy(args: string[], io: Io): Promise<number> {
  const multi: Record<string, string[]> = { image: [], workspace: [], network: [], 'db-image': [], 'db-network': [] };
  let listen = '';
  let upstream = '/var/run/docker.sock';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = args[i + 1];
    if (a === '--help' || a === '-h') { io.out(DOCKER_PROXY_HELP); return 0; }
    if (v === undefined) { io.err(`${a} needs a value\n\n${DOCKER_PROXY_HELP}`); return 2; }
    if (a === '--listen') listen = v;
    else if (a === '--upstream') upstream = v;
    else if (a.startsWith('--') && multi[a.slice(2)]) multi[a.slice(2)]!.push(v);
    else { io.err(`unknown option ${a}\n\n${DOCKER_PROXY_HELP}`); return 2; }
    i++;
  }
  if (!listen || !multi.image!.length || !multi.workspace!.length) { io.err(DOCKER_PROXY_HELP); return 2; }
  const { DockerProxy } = await import('@devops-operator/core');
  const proxy = new DockerProxy({ upstream, images: multi.image!, workspaces: multi.workspace!, networks: multi.network!, dbImages: multi['db-image']!, dbNetworks: multi['db-network']!, log: (l) => io.err(l) });
  await proxy.listen(listen);
  io.out(`docker-proxy on ${listen} → ${upstream}; images ${[...multi.image!, ...multi['db-image']!].join(', ')}; workspaces ${multi.workspace!.join(', ')}`);
  await new Promise<void>((resolve) => {
    const stop = () => { void proxy.close().then(resolve); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  return 0;
}
