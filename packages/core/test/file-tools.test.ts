import { describe, expect, it } from 'vitest';
import { WorkerPool } from '../src/index.js';
import { READ_CAP, readSlice, replaceOnce, searchHits, wholeNumber } from '../src/file-tools.js';
import { ShellDocker } from './shell-docker.js';

describe('the agent reads a large file in parts', () => {
  const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  it('gives a small file whole, as it is', () => {
    expect(readSlice(text)).toEqual({ text });
  });

  it('gives the lines asked for and says where to read on', () => {
    const r = readSlice(text, { from: 3, lines: 2 });
    expect(r.text).toBe('line 3\nline 4');
    expect(r.note).toBe('[lines 3-4 of 10. Read on with from_line=5, or use find_in_files to jump to a line.]');
    expect(readSlice(text, { from: 9 }).note).toBe('[lines 9-10 of 10.]');
    expect(readSlice(text, { from: 11 }).note).toContain('past its end');
  });

  it('cuts a file longer than the cap at a whole line and points to the next one', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `${i + 1}`.padEnd(40, '.')).join('\n');
    const r = readSlice(big);
    expect(r.text.length).toBeLessThanOrEqual(READ_CAP);
    const shown = r.text.split('\n').length;
    expect(r.text.split('\n').at(-1)).toBe(`${shown}`.padEnd(40, '.'));
    expect(r.note).toBe(`[lines 1-${shown} of 5000. Read on with from_line=${shown + 1}, or use find_in_files to jump to a line.]`);
    // reading on from there gives the next line first
    expect(readSlice(big, { from: shown + 1 }).text.startsWith(`${shown + 1}.`)).toBe(true);
  });

  it('shows a single line longer than the cap cut, not nothing', () => {
    const r = readSlice('x'.repeat(100), { cap: 10 });
    expect(r.text).toBe('xxxxxxxxxx … [line cut at 10 characters]');
    expect(r.note).toBe('[lines 1-1 of 1.]');
  });

  it('takes whole numbers only', () => {
    expect(wholeNumber(undefined, 'lines')).toBeUndefined();
    expect(wholeNumber(' 12 ', 'lines')).toBe(12);
    expect(() => wholeNumber('-1', 'lines')).toThrow('lines must be a whole number');
    expect(() => wholeNumber('3; rm', 'from_line')).toThrow('whole number');
  });
});

describe('search hits and exact edits', () => {
  it('shows the path in the work folder, the line, and the text around the match in a long line', () => {
    const long = `${'a'.repeat(400)}<b>Playbooks today</b>${'z'.repeat(400)}`;
    const r = searchHits(`/work/repo/site/index.html:739:${long}\n/work/repo/README.md:3:  Playbooks today: see the site\n`, 'playbooks TODAY');
    expect(r.more).toBe(false);
    expect(r.hits[0]).toMatch(/^repo\/site\/index\.html:739: …a+<b>Playbooks today<\/b>z+…$/);
    expect(r.hits[0]!.length).toBeLessThan(400);
    expect(r.hits[1]).toBe('repo/README.md:3: Playbooks today: see the site');
    expect(searchHits('/work/a:1:x\n/work/b:2:x\n', 'x', { max: 1 })).toEqual({ hits: ['a:1: x'], more: true });
  });

  it('replaces a passage that appears once, and refuses one that is missing or appears more than once', () => {
    expect(replaceOnce('one two three', 'two', '2')).toBe('one 2 three');
    expect(replaceOnce('one two three', ' two', '')).toBe('one three');
    expect(() => replaceOnce('one two', 'four', 'x')).toThrow('old_text is not in the file');
    expect(() => replaceOnce('a b a b a', 'a', 'x')).toThrow('old_text appears 3 times');
    expect(() => replaceOnce('a', '', 'x')).toThrow('old_text is empty');
  });
});

describe('searching the work folder of a worker', () => {
  it('finds lines ignoring case, never in .git, node_modules or the credentials folder', async () => {
    const docker = new ShellDocker();
    const pool = new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' });
    const task = 'T-1';
    await pool.put(task, { 'git/credentials': 'https://x:Playbooks-secret@git.example.com\n' });
    await pool.writeFile(task, 'repo/site/index.html', '<html>\n<div><b>Playbooks today</b><span>Unknown ticket</span></div>\n</html>\n');
    await pool.writeFile(task, 'repo/.git/HEAD', 'playbooks\n');
    await pool.writeFile(task, 'repo/node_modules/x/index.js', 'playbooks\n');
    const out = await pool.searchFiles(task, '.', 'PLAYBOOKS today');
    expect(out).toBe('/work/repo/site/index.html:2:<div><b>Playbooks today</b><span>Unknown ticket</span></div>\n');
    expect(await pool.searchFiles(task, 'repo/site/index.html', 'unknown ticket')).toMatch(/^\/work\/repo\/site\/index\.html:2:/);
    expect(await pool.searchFiles(task, 'repo', 'not there')).toBe('');
    // the text is an argument, never shell
    expect(await pool.searchFiles(task, 'repo', '$(touch /work/pwned)')).toBe('');
    expect(await pool.listFiles(task, '.')).not.toContain('pwned');
    await expect(pool.searchFiles(task, '.dop', 'x')).rejects.toThrow('the credentials folder is not readable');
    await expect(pool.searchFiles(task, 'repo', '')).rejects.toThrow('nothing to search for');
  });
});
