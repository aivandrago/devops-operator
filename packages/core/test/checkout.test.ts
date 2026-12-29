import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WorkerPool, downloadArchive, readArchive, writeTar } from '../src/index.js';
import { ShellDocker, repoArchive } from './shell-docker.js';

const SHA = 'a'.repeat(40);

describe('readArchive', () => {
  it('plain files only, the top folder stripped; links, .git and credential files left out', () => {
    const long = `modules/${'very-long-folder-name/'.repeat(6)}main.tf`;
    const gz = repoArchive('dop-sandbox', {
      'main.tf': 'resource "random_pet" "x" {}\n',
      'versions.tf': 'terraform {}\n',
      [long]: '# deep\n',
      'scripts/run.sh': '#!/bin/sh\n',
      '.env': 'TOKEN=x',
      '.env.example': 'TOKEN=',
      'terraform.tfstate': '{}',
      'secrets/deploy.pem': 'key',
      '.git/config': '[core]',
    }, (d) => {
      execFileSync('chmod', ['+x', join(d, 'scripts/run.sh')]);
      symlinkSync('../../.dop/token', join(d, 'link.tf'));
    });
    const t = readArchive(gz);
    expect(t.files.map((f) => f.path).sort()).toEqual(['.env.example', 'main.tf', long, 'scripts/run.sh', 'versions.tf'].sort());
    expect(t.skipped.secret.sort()).toEqual(['.env', 'secrets/deploy.pem', 'terraform.tfstate']);
    expect(t.skipped.links).toBe(1);
    expect(t.skipped.git).toBe(1);
    expect(t.files.find((f) => f.path === 'scripts/run.sh')!.mode).toBe(0o755);
    expect(t.files.find((f) => f.path === 'main.tf')!.mode).toBe(0o644);
    expect(t.bytes).toBe(t.files.reduce((n, f) => n + f.data.length, 0));
  });

  it('size and file-count limits; not an archive', () => {
    const gz = repoArchive('r', { 'a.tf': 'x'.repeat(5000), 'b.tf': 'y', 'c.tf': 'z' });
    expect(() => readArchive(gz, { maxBytes: 4000, maxFiles: 100 })).toThrow('the repository is larger than 4 KiB');
    expect(() => readArchive(gz, { maxBytes: 1e6, maxFiles: 2 })).toThrow('more than 2 files');
    expect(() => readArchive(Buffer.from('nope'))).toThrow('not a gzip file');
    expect(() => readArchive(gzipSync(Buffer.alloc(1024, 7)))).toThrow('not a tar file');
  });

  it('the tar core writes is extracted by the real tar as is, long names too', () => {
    const long = `a/${'b'.repeat(120)}/c.tf`;
    const tar = writeTar([{ path: 'main.tf', mode: 0o644, data: Buffer.from('one\n') }, { path: long, mode: 0o755, data: Buffer.from('two\n') }, { path: 'é.tf', mode: 0o644, data: Buffer.from('three\n') }]);
    const dir = mkdtempSync(join(tmpdir(), 'dop-x-'));
    execFileSync('tar', ['-x', '-f', '-', '-C', dir], { input: tar });
    expect(readFileSync(join(dir, 'main.tf'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(dir, long), 'utf8')).toBe('two\n');
    expect(statSync(join(dir, long)).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(dir, 'é.tf'), 'utf8')).toBe('three\n');
    // and read back by core: no top folder to strip when the files have none in common
    expect(readArchive(gzipSync(tar)).files.map((f) => f.path)).toEqual(['main.tf', long, 'é.tf']);
  });
});

/** A host that answers by path; records every request with its Authorization header. */
function host(routes: Record<string, () => Response>) {
  const calls: { url: string; auth?: string; redirect?: string }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, auth: (init.headers as Record<string, string> | undefined)?.Authorization, redirect: init.redirect! });
    const u = new URL(url);
    const hit = routes[`${u.origin}${u.pathname}${u.search}`] ?? routes[`${u.origin}${u.pathname}`];
    return hit ? hit() : new Response('{"message":"Not Found"}', { status: 404 });
  };
  return { calls, fetch };
}
const json = (v: unknown) => () => new Response(JSON.stringify(v));

describe('downloadArchive', () => {
  const gz = repoArchive('dop-sandbox', { 'main.tf': 'x' });

  it('Gitea: the default branch pinned to its commit, the archive of that commit, the token only to Gitea', async () => {
    const h = host({
      'https://git.example.com/api/v1/repos/acme/dop-sandbox': json({ default_branch: 'main' }),
      'https://git.example.com/api/v1/repos/acme/dop-sandbox/commits?sha=main&limit=1&stat=false&files=false&verification=false': json([{ sha: SHA }]),
      [`https://git.example.com/api/v1/repos/acme/dop-sandbox/archive/${SHA}.tar.gz`]: () => new Response(new Uint8Array(gz)),
    });
    const d = await downloadArchive({ host: 'gitea', url: 'https://git.example.com/', token: 'tok-123', repo: 'acme/dop-sandbox', fetch: h.fetch });
    expect(d).toMatchObject({ ref: 'main', commit: SHA });
    expect(Buffer.compare(d.gz, gz)).toBe(0);
    expect(h.calls.every((c) => c.auth === 'token tok-123' && c.redirect === 'manual')).toBe(true);
    await expect(downloadArchive({ host: 'gitea', url: 'https://git.example.com', token: 't', repo: 'acme/dop-sandbox', ref: '../x', fetch: h.fetch })).rejects.toThrow('not a branch, tag or commit');
    await expect(downloadArchive({ host: 'gitea', url: 'https://git.example.com', token: 't', repo: 'acme/dop-sandbox', fetch: h.fetch, maxBytes: 10 })).rejects.toThrow('larger than 1 KiB');
  });

  it('orDefault: a branch that does not exist gives the default branch, and says which; without it, not found', async () => {
    const at = 'https://git.example.com/api/v1/repos/acme/dop-sandbox';
    const h = host({
      [at]: json({ default_branch: 'main' }),
      [`${at}/commits?sha=main&limit=1&stat=false&files=false&verification=false`]: json([{ sha: SHA }]),
      [`${at}/archive/${SHA}.tar.gz`]: () => new Response(new Uint8Array(gz)),
    });
    const o = { host: 'gitea' as const, url: 'https://git.example.com', token: 't', repo: 'acme/dop-sandbox', fetch: h.fetch };
    await expect(downloadArchive({ ...o, ref: 'master' })).rejects.toThrow('master of acme/dop-sandbox: not found');
    const d = await downloadArchive({ ...o, ref: 'master', orDefault: true });
    expect(d).toMatchObject({ ref: 'main', commit: SHA, missing: 'master' });
    expect((await downloadArchive({ ...o, ref: 'main', orDefault: true })).missing).toBeUndefined();
  });

  it('an API redirect is refused; an archive redirect is followed once, without the token', async () => {
    const moved = host({ 'https://git.example.com/api/v1/repos/acme/old': () => new Response(null, { status: 301, headers: { location: 'https://git.example.com/api/v1/repos/evil/x' } }) });
    await expect(downloadArchive({ host: 'gitea', url: 'https://git.example.com', token: 't', repo: 'acme/old', fetch: moved.fetch })).rejects.toThrow('redirect');
    const gh = host({
      'https://api.github.com/repos/acme/infra/commits/v1.2.0': json({ sha: SHA }),
      [`https://api.github.com/repos/acme/infra/tarball/${SHA}`]: () => new Response(null, { status: 302, headers: { location: `https://codeload.github.com/acme/infra/legacy.tar.gz/${SHA}?token=signed` } }),
      [`https://codeload.github.com/acme/infra/legacy.tar.gz/${SHA}`]: () => new Response(new Uint8Array(gz)),
    });
    const d = await downloadArchive({ host: 'github', token: 'ghs_x', repo: 'acme/infra', ref: 'v1.2.0', fetch: gh.fetch });
    expect(d.commit).toBe(SHA);
    expect(gh.calls.map((c) => c.auth)).toEqual(['Bearer ghs_x', 'Bearer ghs_x', undefined]);
    const http = host({
      'https://api.github.com/repos/acme/infra/commits/main': json({ sha: SHA }),
      [`https://api.github.com/repos/acme/infra/tarball/${SHA}`]: () => new Response(null, { status: 302, headers: { location: 'http://elsewhere.example/x.tgz' } }),
    });
    await expect(downloadArchive({ host: 'github', token: 'ghs_x', repo: 'acme/infra', ref: 'main', fetch: http.fetch })).rejects.toThrow('not https');
  });
});

describe('WorkerPool.putTree', () => {
  it('replaces the folder with the files through stdin, as the worker user; never the work folder or the credentials', async () => {
    const d = new ShellDocker();
    const pool = new WorkerPool({ docker: d, workspace: 'acme', image: 'x' });
    await pool.put('T-1', { token: 'secret' });
    await pool.writeFile('T-1', 'repo/old.tf', 'old');
    await pool.putTree('T-1', 'repo', writeTar([{ path: 'main.tf', mode: 0o644, data: Buffer.from('new\n') }]));
    expect(await pool.listFiles('T-1', 'repo')).toEqual(['repo', 'repo/main.tf']); // the old checkout is gone
    expect((await pool.readFile('T-1', 'repo/main.tf')).text).toBe('new\n');
    const x = d.execs.at(-3)!;
    expect(x.argv.slice(-2)).toEqual(['checkout', '/work/repo']);
    expect(x.env).toEqual([]);
    await expect(pool.putTree('T-1', '.', Buffer.alloc(0))).rejects.toThrow('not the work folder itself');
    await expect(pool.putTree('T-1', '.dop', Buffer.alloc(0))).rejects.toThrow('credentials folder');
    await expect(pool.putTree('T-1', '../etc', Buffer.alloc(0))).rejects.toThrow('without ".."');
  });
});
