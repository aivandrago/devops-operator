// #334: stage_file takes a file from the checkout of up to 4 MiB (a built page of a few MB); a content the agent writes
// itself stays at 256 KiB. Redaction and the path rules run on the whole file. The files are built here.
import { describe, expect, it } from 'vitest';
import { makeRedactor } from '../src/index.js';
import { draftTools, MAX_CHANGE_FILE, MAX_FILE, MAX_FILES, sizeText, type Draft } from '../src/outputs.js';

const MiB = 1024 * 1024;
const signal = new AbortController().signal;
const setup = (files: Record<string, string> = {}) => {
  const draft: Draft = { files: [] };
  const redact = makeRedactor();
  const checkedOut = (_repo: string, path: string) => (path in files ? Promise.resolve(files[path]!) : Promise.reject(new Error(`${path}: no such file`)));
  const tools = draftTools({ kind: 'pull-request', host: 'gitea', credential: 'gitea-sandbox', repo: 'acme/web' } as never, draft, { redact: (s) => redact(s), now: () => 0, checkedOut });
  return { draft, stage: (input: Record<string, string>) => tools.find((t) => t.name === 'stage_file')!.run(input, signal) };
};
const line = 'const a = 1; // a line of a built file\n';
const big = (bytes: number) => line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);

describe('stage_file size limits', () => {
  it('4 MiB from the checkout, 256 KiB for a content given; 20 files', () => {
    expect(MAX_CHANGE_FILE).toBe(4 * MiB);
    expect(MAX_FILE).toBe(256 * 1024);
    expect(MAX_FILES).toBe(20);
    expect([sizeText(MAX_CHANGE_FILE), sizeText(MAX_FILE)]).toEqual(['4 MiB', '256 KiB']);
  });

  it('stages a ~2 MiB file from the checkout whole', async () => {
    const text = big(2 * MiB).replace('const a = 1;', 'const a = 2;');
    const s = setup({ 'ui/index.html': text });
    const r = await s.stage({ path: 'ui/index.html' });
    expect(r.isError).toBeUndefined();
    expect(r.text).toBe(`staged ui/index.html (${2 * MiB} bytes, 1 file staged)`);
    expect(s.draft.files).toEqual([{ path: 'ui/index.html', content: text }]);
  });

  it('from the checkout: just under and at 4 MiB staged, 4 MiB + 1 byte refused naming the limit', async () => {
    const s = setup({ 'a.js': big(4 * MiB - 1), 'b.js': big(4 * MiB), 'c.js': big(4 * MiB + 1) });
    expect((await s.stage({ path: 'a.js' })).isError).toBeUndefined();
    expect((await s.stage({ path: 'b.js' })).isError).toBeUndefined();
    const r = await s.stage({ path: 'c.js' });
    expect(r).toEqual({ text: 'refused: c.js is larger than 4 MiB', isError: true });
    expect(s.draft.files.map((f) => [f.path, f.content.length])).toEqual([['a.js', 4 * MiB - 1], ['b.js', 4 * MiB]]);
  });

  it('a content the agent gives stays at 256 KiB, and the answer says how to stage a larger file', async () => {
    const s = setup();
    expect((await s.stage({ path: 'a.js', content: big(256 * 1024) })).isError).toBeUndefined();
    const r = await s.stage({ path: 'b.js', content: big(256 * 1024 + 1) });
    expect(r).toEqual({ text: 'refused: b.js is larger than 256 KiB: change it in your checkout and stage it without content (up to 4 MiB)', isError: true });
    expect(s.draft.files.map((f) => f.path)).toEqual(['a.js']);
  });

  it('redaction runs on the whole file from the checkout, also past its first MiB', async () => {
    const key = `AKIA${'Z'.repeat(16)}`;
    const s = setup({ 'dist/app.js': `${big(3 * MiB)}const k = "${key}";\n` });
    expect((await s.stage({ path: 'dist/app.js' })).isError).toBeUndefined();
    const staged = s.draft.files[0]!.content;
    expect(staged).not.toContain(key);
    expect(staged.startsWith(big(3 * MiB))).toBe(true);
  });

  it('the path rules still hold for a large file from the checkout', async () => {
    const s = setup({ '.env': big(2 * MiB), 'x/../y.js': 'y' });
    expect((await s.stage({ path: '.env' })).isError).toBe(true);
    expect((await s.stage({ path: 'x/../y.js' })).isError).toBe(true);
    expect(s.draft.files).toEqual([]);
  });

  it('a binary file from the checkout is refused, whatever its size', async () => {
    const s = setup({ 'logo.png': `\u0000${big(MiB)}` });
    expect((await s.stage({ path: 'logo.png' })).text).toContain('logo.png is a binary file');
  });
});
