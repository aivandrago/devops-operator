/**
 * The task's files in a real container (set DOP_DOCKER_IT to an image with sh, readlink -f and find, e.g. alpine:3.20 or
 * node:22-bookworm-slim): a checked-out repository may hold a symlink to the credentials folder, and the file tools
 * must not follow it there.
 */
import { describe, expect, it } from 'vitest';
import { DockerApi, WorkerPool, makeRedactor } from '../src/index.js';

const IMAGE = process.env.DOP_DOCKER_IT;

describe.runIf(!!IMAGE)('the work folder in a real worker', () => {
  it('reads, writes and lists the checkout; never the credentials, not even through a symlink', async () => {
    const docker = new DockerApi();
    const ws = `it${Date.now() % 100000}`;
    const pool = new WorkerPool({ docker, workspace: ws, image: IMAGE!, network: 'none', cmd: ['sleep', 'infinity'] });
    const task = 'IT-1';
    try {
      await pool.put(task, { 'git/credentials': 'https://x-access-token:ghs_SECRET@github.com\n' });
      await pool.writeFile(task, 'repo/src/price.js', 'export const vat = 20;\n');
      expect((await pool.readFile(task, 'repo/src/price.js')).text).toBe('export const vat = 20;\n');
      expect(await pool.listFiles(task, 'repo')).toEqual(['repo', 'repo/src', 'repo/src/price.js']);
      expect(await pool.listFiles(task)).not.toContain('.dop');

      // a repository with a link into the credentials folder
      const r = await pool.run(task, ['ln', '-s', '/work/.dop/git/credentials', 'leak'], { redact: makeRedactor(), dir: 'repo' });
      expect(r.code).toBe(0);
      await expect(pool.readFile(task, 'repo/leak')).rejects.toThrow('the credentials folder is not readable');
      await expect(pool.writeFile(task, 'repo/leak', 'x')).rejects.toThrow('the credentials folder is not readable');
      await pool.run(task, ['ln', '-s', '/etc', 'out'], { redact: makeRedactor(), dir: 'repo' });
      await expect(pool.readFile(task, 'repo/out/passwd')).rejects.toThrow('outside the work folder');
      await expect(pool.readFile(task, '.dop/git/credentials')).rejects.toThrow('not readable');
      await expect(pool.readFile(task, '../etc/passwd')).rejects.toThrow('without ".."');

      // commands run in the folder asked for
      expect((await pool.run(task, ['pwd'], { redact: makeRedactor(), dir: 'repo/src' })).stdout.trim()).toBe('/work/repo/src');
    } finally {
      await pool.release(task);
    }
  }, 60_000);
});
