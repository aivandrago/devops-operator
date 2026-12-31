/** Three kurwa-server processes on this machine: a real cluster for the tests (DOP_TEST_KURWA_SERVER names the binary). */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = () => mkdtempSync(join(tmpdir(), 'dop-kc-'));
const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Not exited yet (a process killed by a signal keeps exitCode null). */
const live = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
export interface TestCluster { addrs: string[]; http: string[]; root: string; kill(i: number): Promise<void>; start(i: number): void; pid(i: number): number | undefined; leader(): Promise<number | null>; stop(): Promise<void> }
/**
 * Up and with a leader, or a clear error. A port picked free can be taken by another test before the replica binds it
 * (test files run in parallel, each with clusters of its own): a replica that exits while starting, or a cluster with no
 * leader in time, is stopped and started again on new ports.
 */
export async function threeReplicas(bin: string, tries = 3, extra: string[] = []): Promise<TestCluster> {
  let why = '';
  for (let k = 0; k < tries; k++) {
    const r = await startThree(bin, extra);
    if ('cluster' in r) return r.cluster;
    why = r.why;
  }
  throw new Error(`three kurwa-server replicas did not start in ${tries} tries: ${why}`);
}
async function startThree(bin: string, extra: string[]): Promise<{ cluster: TestCluster } | { why: string }> {
  const root = tmp();
  const ports: { client: number; peer: number; http: number }[] = [];
  for (let i = 0; i < 3; i++) ports.push({ client: await freePort(), peer: await freePort(), http: await freePort() });
  const peers = ports.map((p) => `127.0.0.1:${p.peer}`).join(',');
  const procs: (ChildProcess | undefined)[] = [];
  const tail = ['', '', ''];
  const start = (i: number) => {
    const p = ports[i]!;
    const c = spawn(bin, ['--id', String(i), '--dir', join(root, `r${i}`), '--peers', peers, '--client', `127.0.0.1:${p.client}`, '--peer', `127.0.0.1:${p.peer}`, '--http', `127.0.0.1:${p.http}`, '--heartbeat-ms', '50', '--election-ms', '300-600', '--auto-enable-version', ...extra], { stdio: ['ignore', 'ignore', 'pipe'] });
    c.stderr!.on('data', (d) => { tail[i] = (tail[i] + String(d)).slice(-400); if (process.env.KURWA_TEST_LOG) process.stderr.write(d); });
    procs[i] = c;
  };
  for (let i = 2; i >= 0; i--) start(i);
  const status = async (i: number) => { try { return (await (await fetch(`http://127.0.0.1:${ports[i]!.http}/status`, { signal: AbortSignal.timeout(1000) })).json()) as { status: { state: string; id: number; leader: number | null; voters: number[] } }; } catch { return null; } };
  const stopAll = async () => {
    for (const c of procs) if (c && live(c)) c.kill('SIGKILL');
    await Promise.all(procs.map((c) => (c && c.exitCode === null && c.signalCode === null ? new Promise((r) => c.once('exit', r)) : null)));
    rmSync(root, { recursive: true, force: true });
  };
  let ready = false;
  for (let t = 0; t < 300 && !ready; t++) {
    const gone = procs.findIndex((c) => !c || !live(c));
    if (gone >= 0) { await stopAll(); return { why: `replica ${gone} exited while starting (${tail[gone]!.trim().split('\n').pop() ?? ''})` }; }
    const st = await Promise.all([0, 1, 2].map(status));
    ready = st.every((s) => s && s.status.voters.length === 3 && s.status.leader !== null);
    if (!ready) await sleep(100);
  }
  if (!ready) { await stopAll(); return { why: 'no leader with three voters in time' }; }
  return { cluster: {
    addrs: ports.map((p) => `127.0.0.1:${p.client}`), http: ports.map((p) => `127.0.0.1:${p.http}`), root, start,
    pid: (i) => procs[i]?.pid,
    async kill(i) { const c = procs[i]; if (c && live(c)) { c.kill('SIGKILL'); await new Promise((r) => c.once('exit', r)); } procs[i] = undefined; },
    async leader() { for (let i = 0; i < 3; i++) { const s = await status(i); if (s?.status.state === 'Leader') return s.status.id; } return null; },
    async stop() {
      for (const c of procs) if (c && live(c)) c.kill('SIGTERM');
      await Promise.all(procs.map((c) => (c && live(c) ? new Promise((r) => c.once('exit', r)) : null)));
      rmSync(root, { recursive: true, force: true });
    },
  } };
}
