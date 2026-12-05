/**
 * The task's ssh agent inside its worker (SPEC §4, §9.1.3), without mounting anything into the container.
 *
 * The agent and the key stay in core. A small relay runs in the worker as a long exec (perl, from Debian's perl-base):
 * it listens on RELAY_SOCK (mode 600, in the worker's tmpfs) and carries every agent connection over the exec's
 * stdin/stdout to core, which connects it to the task's real agent socket. Frames, both ways:
 *   type (1 byte: R ready, O open, D data, C close) · connection id (u32 BE) · length (u32 BE) · data
 * So a command in the worker can sign with the key (only for the hosts ssh-add allowed), but never read it; when the
 * relay stops (task end, Blocked, Failed) the socket is gone with the container.
 */
import net from 'node:net';
import type { AttachedExec, DockerPort } from './docker.js';

export const RELAY_SOCK = '/work/.dop/ssh/agent.sock';

/** The relay script; it is no secret, so argv is fine. */
export const RELAY_PL = String.raw`
use strict; use warnings; use IO::Socket::UNIX; use IO::Select; use Socket;
my $path = shift; unlink $path; umask 077;
my $l = IO::Socket::UNIX->new(Type => SOCK_STREAM, Local => $path, Listen => 16) or die "listen $path: $!\n";
chmod 0600, $path;
binmode STDIN; binmode STDOUT;
my $sel = IO::Select->new($l, \*STDIN);
my (%c, %id); my $next = 1; my $buf = '';
sub put { my ($fh, $d) = @_; my $o = 0; while ($o < length $d) { my $w = syswrite($fh, $d, length($d) - $o, $o); return 0 unless defined $w; $o += $w; } 1 }
sub frame { my ($t, $i, $d) = @_; $d = '' unless defined $d; put(\*STDOUT, pack('aNN', $t, $i, length $d) . $d) or exit 0; }
sub drop { my $i = shift; my $s = delete $c{$i} or return; delete $id{fileno $s}; $sel->remove($s); close $s; }
frame('R', 0);
while (1) {
  for my $h ($sel->can_read) {
    if ($h == $l) { my $s = $l->accept or next; my $i = $next++; $c{$i} = $s; $id{fileno $s} = $i; $sel->add($s); frame('O', $i); next; }
    if (fileno($h) == fileno(STDIN)) {
      my $n = sysread(STDIN, $buf, 65536, length $buf);
      if (!$n) { unlink $path; exit 0; }
      while (length($buf) >= 9) {
        my ($t, $i, $len) = unpack('aNN', $buf);
        last if length($buf) < 9 + $len;
        my $d = substr($buf, 9, $len); substr($buf, 0, 9 + $len) = '';
        if ($t eq 'D' && $c{$i}) { if (!put($c{$i}, $d)) { drop($i); frame('C', $i); } }
        elsif ($t eq 'C') { drop($i); }
      }
      next;
    }
    my $i = $id{fileno $h}; next unless defined $i;
    my $d; my $n = sysread($h, $d, 65536);
    if (!$n) { drop($i); frame('C', $i); } else { frame('D', $i, $d); }
  }
}
`;

const SETUP = 'umask 077 && mkdir -p /work/.ssh /work/.dop/ssh && printf "Include /work/.dop/ssh/config\\n" > /work/.ssh/config && exec perl -e "$1" "$2"';

function frame(t: string, id: number, d: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.alloc(9);
  h.write(t, 0, 'latin1');
  h.writeUInt32BE(id, 1);
  h.writeUInt32BE(d.length, 5);
  return Buffer.concat([h, d]);
}

export class AgentRelay {
  private readonly conns = new Map<number, net.Socket>();
  private constructor(private readonly exec: AttachedExec, readonly agentSocket: string) {}

  /** Start the relay in the container and wait until its socket listens. */
  static async start(docker: DockerPort, container: string, agentSocket: string, opts: { user?: string; timeoutMs?: number } = {}): Promise<AgentRelay> {
    if (!docker.attach) throw new Error('this Docker endpoint cannot attach to an exec: ssh credentials need it');
    const exec = await docker.attach(container, { argv: ['/bin/sh', '-c', SETUP, 'dop-ssh-relay', RELAY_PL, RELAY_SOCK], ...(opts.user ? { user: opts.user } : {}) });
    const relay = new AgentRelay(exec, agentSocket);
    await relay.pump(opts.timeoutMs ?? 10_000);
    return relay;
  }

  private pump(timeoutMs: number): Promise<void> {
    let buf: Buffer = Buffer.alloc(0);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the ssh agent relay did not start in the worker')), timeoutMs);
      void this.exec.closed.then((stderr) => {
        clearTimeout(t);
        for (const c of this.conns.values()) c.destroy();
        this.conns.clear();
        reject(new Error(`the ssh agent relay stopped${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`));
      });
      this.exec.onStdout((chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        while (buf.length >= 9) {
          const len = buf.readUInt32BE(5);
          if (buf.length < 9 + len) break;
          const type = String.fromCharCode(buf[0]!);
          const id = buf.readUInt32BE(1);
          const data = buf.subarray(9, 9 + len);
          buf = buf.subarray(9 + len);
          if (type === 'R') { clearTimeout(t); resolve(); } else this.onFrame(type, id, Buffer.from(data));
        }
      });
    });
  }

  private onFrame(type: string, id: number, data: Buffer): void {
    if (type === 'O') {
      const c = net.connect(this.agentSocket);
      this.conns.set(id, c);
      c.on('data', (d: Buffer) => this.exec.write(frame('D', id, d)));
      const gone = () => { if (this.conns.delete(id)) this.exec.write(frame('C', id)); };
      c.on('end', gone);
      c.on('error', gone);
      c.on('close', gone);
    } else if (type === 'D') {
      this.conns.get(id)?.write(data);
    } else if (type === 'C') {
      const c = this.conns.get(id);
      this.conns.delete(id);
      c?.end();
    }
  }

  /** Stop the relay: stdin closes, the relay removes its socket and exits; open connections end. */
  async close(): Promise<void> {
    for (const c of this.conns.values()) c.destroy();
    this.conns.clear();
    this.exec.end();
    await Promise.race([this.exec.closed, new Promise((r) => setTimeout(r, 3000))]);
  }
}
