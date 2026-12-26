/**
 * A fake Docker whose "container" is a real temporary folder: /work in every argv is that folder, and the file
 * commands of the worker pool (put, checkout, read, write, list) run in a real shell. Commands under `timeout` (the
 * agent's commands) are answered by `commands`. Every exec is recorded with its env and stdin, so a test can check what
 * reached the worker.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import type { ContainerSpec, DockerPort, ExecRequest } from '../src/index.js';

export class ShellDocker implements DockerPort {
  readonly root = new Map<string, string>();
  readonly specs = new Map<string, ContainerSpec>();
  readonly execs: { id: string; argv: string[]; env: string[]; workdir?: string; stdin?: Buffer }[] = [];
  private n = 0;
  constructor(private readonly commands: (argv: string[], workdir: string) => { code?: number; stdout?: string; stderr?: string } = () => ({})) {}
  async create(spec: ContainerSpec) {
    const id = `c${++this.n}`;
    this.specs.set(id, spec);
    this.root.set(id, realpathSync(mkdtempSync(`${tmpdir()}/dop-worker-`)));
    return id;
  }
  async start() {}
  async exec(id: string, req: ExecRequest) {
    const stdin = req.stdin === undefined ? undefined : Buffer.from(req.stdin);
    this.execs.push({ id, argv: req.argv, env: req.env ?? [], ...(req.workdir ? { workdir: req.workdir } : {}), ...(stdin ? { stdin } : {}) });
    const dir = this.root.get(id)!;
    if (req.argv[0] === 'timeout') {
      const r = this.commands(req.argv.slice(6), req.workdir ?? '/work');
      return { code: r.code ?? 0, stdout: Buffer.from(r.stdout ?? ''), stderr: Buffer.from(r.stderr ?? '') };
    }
    const argv = req.argv.map((a) => a.replaceAll('/work', dir));
    try {
      const out = execFileSync(argv[0]!, argv.slice(1), { ...(stdin ? { input: stdin } : {}), stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
      return { code: 0, stdout: Buffer.from(out.toString('utf8').replaceAll(dir, '/work')), stderr: Buffer.alloc(0) };
    } catch (e) {
      const x = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
      return { code: x.status ?? 1, stdout: x.stdout ?? Buffer.alloc(0), stderr: Buffer.from(String(x.stderr ?? '').replaceAll(dir, '/work')) };
    }
  }
  async remove(id: string) { this.specs.delete(id); }
  async list(labels: Record<string, string>) {
    return [...this.specs.entries()].filter(([, s]) => Object.entries(labels).every(([k, v]) => s.labels[k] === v)).map(([id, s]) => ({ id, labels: s.labels }));
  }
  async inspect() { return undefined; }
  /** The folder of the task's worker. */
  dir(): string { return [...this.root.values()].at(-1)!; }
  /** Everything core sent to the worker, as one string: argv, env and stdin. */
  sent(): string { return this.execs.map((e) => [...e.argv, ...e.env, e.stdin?.toString('latin1') ?? ''].join('\n')).join('\n'); }
}

/** A repository as `git archive` / GitHub put it: one top folder, made by the real tar. */
export function repoArchive(top: string, files: Record<string, string>, extra?: (dir: string) => void): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'dop-repo-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, top, p, '..'), { recursive: true });
    writeFileSync(join(dir, top, p), c);
  }
  extra?.(join(dir, top));
  return gzipSync(execFileSync('tar', ['-c', '-f', '-', '-C', dir, top], { maxBuffer: 64 * 1024 * 1024 }));
}
