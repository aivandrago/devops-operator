/**
 * Keys from a terminal in raw mode: arrows, page keys, Enter, Esc, Backspace, Tab, Ctrl-C, pasted text and characters.
 * A key split across two reads (a slow link) is joined: an incomplete escape sequence waits for the next read.
 */

export type Key =
  | { name: 'up' | 'down' | 'left' | 'right' | 'pgup' | 'pgdn' | 'home' | 'end' | 'enter' | 'esc' | 'backspace' | 'delete' | 'tab' | 'backtab' | 'ctrl-c' | 'ctrl-u' | 'ctrl-l' | 'ctrl-d' }
  | { name: 'char'; ch: string }
  | { name: 'paste'; text: string };

const CSI: Record<string, Key['name']> = {
  A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'backtab',
  '1~': 'home', '7~': 'home', '4~': 'end', '8~': 'end', '5~': 'pgup', '6~': 'pgdn', '3~': 'delete',
};

export class KeyReader {
  private rest = '';

  /** The keys in this chunk; an unfinished escape sequence stays for the next one (flush() ends it as Esc). */
  feed(chunk: string | Buffer): Key[] {
    let s = this.rest + chunk.toString();
    this.rest = '';
    const out: Key[] = [];
    while (s.length) {
      // bracketed paste: everything up to the end marker is text
      if (s.startsWith('\x1b[200~')) {
        const end = s.indexOf('\x1b[201~');
        if (end < 0) { this.rest = s; break; }
        out.push({ name: 'paste', text: s.slice(6, end) });
        s = s.slice(end + 6);
        continue;
      }
      if (s[0] === '\x1b') {
        if (s.length === 1) { this.rest = s; break; }
        if (s[1] === '[' || s[1] === 'O') {
          const m = /^\x1b[[O]([0-9;]*)([~A-Za-z])/.exec(s);
          if (!m) {
            // unfinished: wait for more, unless it can no longer become a sequence
            if (/^\x1b[[O][0-9;]*$/.test(s)) { this.rest = s; break; }
            out.push({ name: 'esc' });
            s = s.slice(1);
            continue;
          }
          const params = m[1]!.split(';')[0]!;
          const name = CSI[m[2] === '~' ? `${params}~` : m[2]!];
          if (name) out.push({ name } as Key);
          s = s.slice(m[0].length);
          continue;
        }
        // Alt+key or a lone Esc followed by a key: Esc, then the key
        out.push({ name: 'esc' });
        s = s.slice(1);
        continue;
      }
      const c = s.codePointAt(0)!;
      const len = c > 0xffff ? 2 : 1;
      s = s.slice(len);
      if (c === 13 || c === 10) out.push({ name: 'enter' });
      else if (c === 127 || c === 8) out.push({ name: 'backspace' });
      else if (c === 9) out.push({ name: 'tab' });
      else if (c === 3) out.push({ name: 'ctrl-c' });
      else if (c === 4) out.push({ name: 'ctrl-d' });
      else if (c === 21) out.push({ name: 'ctrl-u' });
      else if (c === 12) out.push({ name: 'ctrl-l' });
      else if (c >= 32) out.push({ name: 'char', ch: String.fromCodePoint(c) });
    }
    return out;
  }

  /** Nothing more came after an Esc: it was the Esc key. */
  flush(): Key[] {
    if (!this.rest) return [];
    const r = this.rest;
    this.rest = '';
    return r === '\x1b' ? [{ name: 'esc' }] : r.startsWith('\x1b[200~') ? [{ name: 'paste', text: r.slice(6) }] : [{ name: 'esc' }];
  }

  get waiting(): boolean { return this.rest.length > 0; }
}
