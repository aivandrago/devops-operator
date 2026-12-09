import { createServer, connect, type Server } from 'node:net';
import type { Io } from './commands.js';

export const EGRESS_RELAY_HELP = `devops-operator egress-relay --listen <host:port> --to <host:port>

Forwards TCP from the workers' internal network to core's egress proxy when core runs outside Docker (from source on
macOS, say). It sits on both networks and carries bytes only to that one address: the workers still reach nothing but
the proxy, and the proxy still checks every task's token and hosts. See compose.host-core.yaml.`;

function hostPort(s: string): { host: string; port: number } | undefined {
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(s);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) return undefined;
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port: Number(m[2]) };
}

export function startRelay(listen: { host: string; port: number }, to: { host: string; port: number }): Promise<Server> {
  const server = createServer((c) => {
    const s = connect(to.port, to.host);
    c.pipe(s).pipe(c);
    c.on('error', () => s.destroy());
    s.on('error', () => c.destroy());
    c.on('close', () => s.destroy());
    s.on('close', () => c.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen.port, listen.host, () => resolve(server));
  });
}

export async function egressRelay(args: string[], io: Io): Promise<number> {
  let listen = '';
  let to = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') { io.out(EGRESS_RELAY_HELP); return 0; }
    const v = args[++i];
    if (v === undefined) { io.err(`${a} needs a value`); return 2; }
    if (a === '--listen') listen = v;
    else if (a === '--to') to = v;
    else { io.err(`unknown option ${a}\n\n${EGRESS_RELAY_HELP}`); return 2; }
  }
  const l = hostPort(listen);
  const t = hostPort(to);
  if (!l || !t) { io.err(EGRESS_RELAY_HELP); return 2; }
  const server = await startRelay(l, t);
  io.out(`egress-relay ${listen} → ${to}`);
  await new Promise<void>((resolve) => {
    const stop = () => server.close(() => resolve());
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  return 0;
}
