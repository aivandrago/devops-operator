import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WorkerPool, downloadArchive, readArchive, resolveBase, resolveRef, writeTar } from '../src/index.js';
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
    await expect(downloadArchive({ ...o, ref: 'master' })).rejects.toThrow('master is not a branch, tag or commit of acme/dop-sandbox (read twice); its default branch is main');
    const d = await downloadArchive({ ...o, ref: 'master', orDefault: true });
    expect(d).toMatchObject({ ref: 'main', commit: SHA, missing: 'master', defaultBranch: 'main' });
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

describe('the default branch is the one the host reports, never an assumed master (resolveRef)', () => {
  const at = 'https://git.example.com/api/v1/repos/acme/app';
  const q = (ref: string) => `${at}/commits?sha=${ref}&limit=1&stat=false&files=false&verification=false`;
  const OLD = 'b'.repeat(40);
  const NEW = 'c'.repeat(40);
  const o = (fetch: (u: string, i?: RequestInit) => Promise<Response>) => ({ host: 'gitea' as const, url: 'https://git.example.com', token: 't', repo: 'acme/app', fetch });

  it('a repository whose default branch is main: no ref and "master" both give main', async () => {
    const h = host({ [at]: json({ default_branch: 'main' }), [q('main')]: json([{ sha: SHA }]) });
    expect(await resolveRef(o(h.fetch))).toEqual({ ref: 'main', commit: SHA, defaultBranch: 'main' });
    expect(await resolveRef({ ...o(h.fetch), ref: 'master', orDefault: true })).toEqual({ ref: 'main', commit: SHA, missing: 'master', defaultBranch: 'main' });
  });

  it('a repository whose default branch is master: no ref and "main" both give master', async () => {
    const h = host({ [at]: json({ default_branch: 'master' }), [q('master')]: json([{ sha: SHA }]) });
    expect(await resolveRef(o(h.fetch))).toMatchObject({ ref: 'master', commit: SHA });
    expect(await resolveRef({ ...o(h.fetch), ref: 'main', orDefault: true })).toMatchObject({ ref: 'master', commit: SHA, missing: 'main' });
    expect(await resolveRef({ ...o(h.fetch), ref: 'master', orDefault: true })).toEqual({ ref: 'master', commit: SHA, defaultBranch: 'master' });
  });

  it('an old master that still exists beside the default main is not taken: main is', async () => {
    const h = host({ [at]: json({ default_branch: 'main' }), [q('main')]: json([{ sha: NEW }]), [q('master')]: json([{ sha: OLD }]) });
    expect(await resolveRef({ ...o(h.fetch), ref: 'master', orDefault: true })).toMatchObject({ ref: 'main', commit: NEW, missing: 'master' });
    // named without orDefault (a pinned checkout of the same task) it is what was asked for
    expect(await resolveRef({ ...o(h.fetch), ref: 'master' })).toMatchObject({ ref: 'master', commit: OLD });
  });

  it('a default branch renamed since the first read: read once more, the new name is taken', async () => {
    let reads = 0;
    const h = host({ [at]: () => new Response(JSON.stringify({ default_branch: ++reads === 1 ? 'main' : 'trunk' })), [q('trunk')]: json([{ sha: NEW }]) });
    expect(await resolveRef(o(h.fetch))).toEqual({ ref: 'trunk', commit: NEW, defaultBranch: 'trunk' });
    expect(reads).toBe(2);
  });

  it('a branch that does not exist: read twice, then an error that names the default branch', async () => {
    const h = host({ [at]: json({ default_branch: 'main' }), [q('main')]: json([{ sha: SHA }]) });
    const e = await resolveRef({ ...o(h.fetch), ref: 'release-9' }).catch((x: Error & { notFound?: boolean }) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe('release-9 is not a branch, tag or commit of acme/app (read twice); its default branch is main: name an existing branch, or leave the ref out for the default branch');
    expect((e as { notFound?: boolean }).notFound).toBe(true);
    expect(h.calls.filter((c) => c.url === q('release-9'))).toHaveLength(2);
    // a branch pushed between the two reads is found on the second
    let n = 0;
    const late = host({ [at]: json({ default_branch: 'main' }), [q('fix-1')]: () => (++n === 1 ? new Response('{"message":"Not Found"}', { status: 404 }) : new Response(JSON.stringify([{ sha: NEW }]))) });
    expect(await resolveRef({ ...o(late.fetch), ref: 'fix-1' })).toEqual({ ref: 'fix-1', commit: NEW });
  });

  it('GitHub too: the default branch from the repository, not a name', async () => {
    const h = host({ 'https://api.github.com/repos/acme/app': json({ default_branch: 'develop' }), 'https://api.github.com/repos/acme/app/commits/develop': json({ sha: SHA }) });
    expect(await resolveRef({ host: 'github', token: 'x', repo: 'acme/app', ref: 'master', orDefault: true, fetch: h.fetch })).toMatchObject({ ref: 'develop', missing: 'master', commit: SHA });
  });

});

describe('the base of a pull request (resolveBase): the default branch the host reports, or a branch it has', () => {
  /** A writer that knows a default branch (which may change between reads) and the branches there are. */
  const writer = (defaults: string[], branches: string[][]) => {
    let d = 0;
    let b = 0;
    const asked: string[] = [];
    return {
      asked,
      async defaultBranch() { asked.push('default'); return defaults[Math.min(d++, defaults.length - 1)]!; },
      async hasBranch(_repo: string, name: string) { asked.push(name); return branches[Math.min(b++, branches.length - 1)]!.includes(name); },
    };
  };
  it('main default: "master", "main" and none are main; master default: "main" is master', async () => {
    expect(await resolveBase(writer(['main'], [['main']]), 'acme/app', 'master')).toEqual({ base: 'main', was: 'master' });
    expect(await resolveBase(writer(['main'], [['main']]), 'acme/app', 'main')).toEqual({ base: 'main' });
    expect(await resolveBase(writer(['main'], [['main']]), 'acme/app', '')).toEqual({ base: 'main' });
    expect(await resolveBase(writer(['master'], [['master']]), 'acme/app', 'main')).toEqual({ base: 'master', was: 'main' });
  });
  it('an old master beside the default main is not the base; a renamed default branch is read as it is now', async () => {
    expect(await resolveBase(writer(['main'], [['main', 'master']]), 'acme/app', 'master')).toEqual({ base: 'main', was: 'master' });
    expect(await resolveBase(writer(['trunk'], [['trunk']]), 'acme/app', 'main')).toEqual({ base: 'trunk', was: 'main' });
  });
  it('a named branch must exist: asked twice, then refused with the default branch named; a writer that cannot ask keeps it', async () => {
    expect(await resolveBase(writer(['main'], [['main', 'release-2']]), 'acme/app', 'release-2')).toEqual({ base: 'release-2' });
    const late = writer(['main'], [['main'], ['main', 'release-3']]);
    expect(await resolveBase(late, 'acme/app', 'release-3')).toEqual({ base: 'release-3' });
    const gone = writer(['main'], [['main']]);
    await expect(resolveBase(gone, 'acme/app', 'release-9')).rejects.toThrow('acme/app has no branch release-9 (read twice); its default branch is main: the pull request needs an existing base branch');
    expect(gone.asked).toEqual(['release-9', 'release-9', 'default']);
    expect(await resolveBase({}, 'acme/app', 'master')).toEqual({ base: 'master' });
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
