/**
 * Pure helpers of the agent's file tools (operator.ts fileTools): a part of a file by lines, search hits around the
 * match, an exact replacement. A large file (a built HTML page, a lock file) is too big for one tool answer: the agent
 * reads it in parts, finds the line first, and changes one passage instead of writing the whole file again.
 */

/** Characters one read answer carries at most; above it the answer says how to read on. */
export const READ_CAP = 60_000;

/** Lines `from` (1-based) to `from + lines - 1` of a text, cut at whole lines within `cap` characters. */
export function readSlice(text: string, o: { from?: number; lines?: number; cap?: number } = {}): { text: string; note?: string } {
  const cap = o.cap ?? READ_CAP;
  const all = text.split('\n');
  // a text that ends with a newline has no extra empty last line
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  const total = all.length;
  const from = Math.max(1, Math.floor(o.from ?? 1));
  const want = o.lines !== undefined ? Math.max(1, Math.floor(o.lines)) : Infinity;
  if (from === 1 && want >= total && text.length <= cap) return { text };
  if (from > total) return { text: '', note: `[the file has ${total} lines; from_line ${from} is past its end]` };
  const out: string[] = [];
  let size = 0;
  let last = from - 1;
  for (let i = from - 1; i < total && out.length < want; i++) {
    const line = all[i]!;
    if (out.length && size + line.length + 1 > cap) break;
    // a single line longer than the cap is shown cut
    out.push(line.length > cap ? `${line.slice(0, cap)} … [line cut at ${cap} characters]` : line);
    size += Math.min(line.length, cap) + 1;
    last = i + 1;
  }
  const more = last < total ? ` Read on with from_line=${last + 1}, or use find_in_files to jump to a line.` : '';
  return { text: out.join('\n'), note: `[lines ${from}-${last} of ${total}.${more}]` };
}

/** Parse a whole number the model sent as text; undefined when it sent none. */
export function wholeNumber(v: string | undefined, name: string): number | undefined {
  if (v === undefined || v === '') return undefined;
  if (!/^\d+$/.test(v.trim())) throw new Error(`${name} must be a whole number`);
  return Number(v.trim());
}

/** Characters shown on each side of a match in a long line. */
const AROUND = 150;

/**
 * grep -n output ("path:line:text") as hits for the agent: the path relative to the work folder, the line number, and
 * the text around the first match on that line (long lines of built files are cut to the part that matters).
 */
export function searchHits(out: string, needle: string, o: { home?: string; max?: number } = {}): { hits: string[]; more: boolean } {
  const home = o.home ?? '/work';
  const max = o.max ?? 100;
  const lower = needle.toLowerCase();
  const hits: string[] = [];
  let more = false;
  for (const raw of out.split('\n')) {
    if (!raw) continue;
    const m = /^(.*?):(\d+):(.*)$/s.exec(raw);
    if (!m) continue;
    if (hits.length >= max) { more = true; break; }
    const path = m[1]!.startsWith(`${home}/`) ? m[1]!.slice(home.length + 1) : m[1]!;
    const line = m[3]!;
    let text = line.trim();
    if (line.length > 2 * AROUND + needle.length) {
      const at = Math.max(0, line.toLowerCase().indexOf(lower));
      const a = Math.max(0, at - AROUND);
      const b = Math.min(line.length, at + needle.length + AROUND);
      text = `${a > 0 ? '…' : ''}${line.slice(a, b)}${b < line.length ? '…' : ''}`;
    }
    hits.push(`${path}:${m[2]}: ${text}`);
  }
  return { hits, more };
}

/** Replace `old` with `next` in `text`, where `old` must appear exactly once. */
export function replaceOnce(text: string, old: string, next: string): string {
  if (!old) throw new Error('old_text is empty');
  const at = text.indexOf(old);
  if (at < 0) throw new Error('old_text is not in the file: it must match exactly, spaces, quotes and line ends included (read that part with read_file first)');
  const again = text.indexOf(old, at + 1);
  if (again >= 0) {
    let n = 2;
    for (let i = text.indexOf(old, again + 1); i >= 0; i = text.indexOf(old, i + 1)) n++;
    throw new Error(`old_text appears ${n} times in the file: add the lines around it so it appears once`);
  }
  return text.slice(0, at) + next + text.slice(at + old.length);
}
