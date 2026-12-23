/**
 * The terminal side of the TUI: colours in dop's Nordic palette (truecolor, 256 or 16 colours, or none), text width,
 * and a screen that rewrites only the lines that changed (a slow link carries little).
 *
 * No background colours on text: the terminal's own background stays, so the same screen reads in light and dark
 * terminals. Selection and the title bar use reverse video or the palette's ink-blue with white.
 */

export type Depth = 0 | 16 | 256 | 24;
export type Theme = 'dark' | 'light' | 'auto';

/** Colour depth from the environment: NO_COLOR, COLORTERM, TERM, or DOP_COLOR=0|16|256|24 to force it. */
export function colorDepth(env: NodeJS.ProcessEnv = process.env): Depth {
  const forced = env.DOP_COLOR;
  if (forced && ['0', '16', '256', '24'].includes(forced)) return Number(forced) as Depth;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0;
  if (env.TERM === 'dumb') return 0;
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 24;
  // iTerm2, WezTerm, kitty and Ghostty speak truecolor without saying so in COLORTERM over ssh
  if (/^(iTerm\.app|WezTerm|ghostty)$/.test(env.TERM_PROGRAM ?? '') || /kitty|ghostty/.test(env.TERM ?? '')) return 24;
  if (/256/.test(env.TERM ?? '')) return 256;
  return 16;
}

/** Light or dark terminal: DOP_THEME, else COLORFGBG ("15;0" = light text on dark), else auto (mid tones). */
export function themeOf(env: NodeJS.ProcessEnv = process.env): Theme {
  const t = (env.DOP_THEME ?? '').toLowerCase();
  if (t === 'dark' || t === 'light') return t;
  const bg = Number((env.COLORFGBG ?? '').split(';').at(-1));
  if (Number.isInteger(bg) && (env.COLORFGBG ?? '').includes(';')) return bg === 7 || bg === 15 ? 'light' : 'dark';
  return 'auto';
}

export type Role = 'ink' | 'mute' | 'pri' | 'you' | 'ok' | 'bad' | 'run' | 'warn' | 'violet' | 'teal';

/** dop's palette (the dashboard's calm control panel: slate blue, ochre, sage, brick): light terminal, dark terminal, and mid tones that read on both. */
const PALETTE: Record<'light' | 'dark' | 'auto', Record<Role, string>> = {
  light: { ink: '#252b33', mute: '#4f5866', pri: '#3d5a80', you: '#7e5300', ok: '#3c6650', bad: '#953a2d', run: '#2f4a6c', warn: '#7e5300', violet: '#424b86', teal: '#2f5e5c' },
  dark: { ink: '#faf8f3', mute: '#a6aaaf', pri: '#bccde1', you: '#e0c083', ok: '#b3cba9', bad: '#eaab96', run: '#a9bed6', warn: '#e0c083', violet: '#bfc3ec', teal: '#a3cfcb' },
  auto: { ink: '', mute: '#8c939c', pri: '#6f8cb0', you: '#c29a4a', ok: '#6e9a7e', bad: '#c9705f', run: '#6f8cb0', warn: '#c29a4a', violet: '#8088c4', teal: '#5e9a97' },
};
/** The 16-colour fallback: the nearest ANSI colour of each role. */
const ANSI16: Record<Role, number> = { ink: 39, mute: 90, pri: 34, you: 33, ok: 32, bad: 31, run: 94, warn: 33, violet: 35, teal: 36 };

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** The xterm-256 index nearest to a colour (the 6×6×6 cube or the grey ramp). */
export function to256(hex: string): number {
  const [r, g, b] = rgb(hex);
  const lv = [0, 95, 135, 175, 215, 255];
  const near = (v: number) => lv.reduce((bi, x, i) => (Math.abs(x - v) < Math.abs(lv[bi]! - v) ? i : bi), 0);
  const [cr, cg, cb] = [near(r), near(g), near(b)];
  const cube = 16 + 36 * cr + 6 * cg + cb;
  const dc = (lv[cr]! - r) ** 2 + (lv[cg]! - g) ** 2 + (lv[cb]! - b) ** 2;
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const gv = 8 + grey * 10;
  const dg = (gv - r) ** 2 + (gv - g) ** 2 + (gv - b) ** 2;
  return dg < dc ? 232 + grey : cube;
}

export interface Paint {
  depth: Depth;
  theme: Theme;
  fg(role: Role, s: string): string;
  bold(s: string): string;
  dim(s: string): string;
  rev(s: string): string;
  /** The title bar: white on dop's ink-blue (or reverse video without colour). */
  bar(s: string): string;
}

export function paint(depth: Depth, theme: Theme): Paint {
  const pal = PALETTE[theme];
  const code = (role: Role): string => {
    const hex = pal[role];
    if (depth === 0) return '';
    if (!hex || depth === 16) return role === 'ink' ? '' : `\x1b[${ANSI16[role]}m`;
    if (depth === 256) return `\x1b[38;5;${to256(hex)}m`;
    const [r, g, b] = rgb(hex);
    return `\x1b[38;2;${r};${g};${b}m`;
  };
  const wrap = (open: string, close: string) => (s: string) => (open ? `${open}${s}${close}` : s);
  const barOpen = depth === 0 ? '\x1b[7m' : depth === 24 ? '\x1b[1;38;2;255;255;255;48;2;61;90;128m' : depth === 256 ? `\x1b[1;38;5;231;48;5;${to256('#3d5a80')}m` : '\x1b[1;97;44m';
  return {
    depth, theme,
    fg: (role, s) => { const c = code(role); return c ? `${c}${s}\x1b[39m` : s; },
    bold: wrap('\x1b[1m', '\x1b[22m'),
    dim: depth === 0 ? (s) => s : wrap('\x1b[2m', '\x1b[22m'),
    rev: wrap('\x1b[7m', '\x1b[27m'),
    bar: wrap(barOpen, '\x1b[0m'),
  };
}

// ---------------------------------------------------------------- glyphs: Unicode blocks or ASCII

/**
 * What the terminal can draw. `text`: the whole frame in ASCII when the locale is not UTF-8 (LANG=C) or DOP_ASCII=1;
 * `bars`: the bars and sparklines in ASCII also on a 16-colour terminal or the Linux console, whose fonts often miss
 * the eighth blocks. DOP_ASCII=0 forces Unicode everywhere.
 */
export interface Glyphs { text: 'utf' | 'ascii'; bars: 'utf' | 'ascii' }

export function glyphsOf(env: NodeJS.ProcessEnv = process.env, depth: Depth = colorDepth(env)): Glyphs {
  if (env.DOP_ASCII === '0') return { text: 'utf', bars: 'utf' };
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  const text = env.DOP_ASCII === '1' || (locale !== '' && !/utf-?8/i.test(locale)) || /^vt\d/.test(env.TERM ?? '') ? 'ascii' : 'utf';
  const bars = text === 'ascii' || depth === 16 || env.TERM === 'linux' ? 'ascii' : 'utf';
  return { text, bars };
}

const ASCII_OF: Record<string, string> = {
  '●': '*', '○': 'o', '◆': '+', '◇': '+', '■': '#', '▲': '^', '✓': 'v', '–': '-', '—': '-', '─': '-', '│': '|', '╭': '+', '╮': '+', '╰': '+', '╯': '+',
  '…': '~', '·': '|', '↑': '^', '↓': 'v', '←': '<', '→': '>', '↳': '>', '▸': '>', '▾': 'v', '•': '*', '“': '"', '”': '"', '‘': "'", '’': "'", '×': 'x',
  '█': '#', '▓': '!', '░': '.', '▁': '_', '€': 'E', '£': 'L', 'é': 'e', 'è': 'e', 'á': 'a', 'ö': 'o', 'ü': 'u', 'ä': 'a',
};
/** A frame line in ASCII for a terminal without UTF-8: known signs get a look-alike, others `?` (wide ones `??`), widths stay. */
export function asciify(s: string): string {
  return s.replace(/[^\x00-\x7f]/gu, (c) => ASCII_OF[c] ?? (charWidth(c.codePointAt(0)!) === 2 ? '??' : charWidth(c.codePointAt(0)!) === 0 ? '' : '?'));
}

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];

/**
 * A thin bar of one value of a maximum (`part` 0…1) in `cols` columns: the filled part and the rest. Unicode fills in
 * eighths of a column (▏▎▍▌▋▊▉█) on a light shade; ASCII is `[###.....]`.
 */
export function meter(part: number, cols: number, mode: 'utf' | 'ascii'): { fill: string; rest: string } {
  const p = Number.isFinite(part) ? Math.max(0, Math.min(1, part)) : 0;
  if (mode === 'ascii') {
    const inner = Math.max(1, cols - 2);
    const n = p > 0 ? Math.max(1, Math.round(p * inner)) : 0;
    return { fill: `[${'#'.repeat(n)}`, rest: `${'.'.repeat(inner - n)}]` };
  }
  const e = p > 0 ? Math.max(1, Math.round(p * cols * 8)) : 0;
  const full = Math.floor(e / 8);
  const fill = '█'.repeat(full) + EIGHTHS[e % 8]!;
  return { fill, rest: '░'.repeat(Math.max(0, cols - full - (e % 8 ? 1 : 0))) };
}

/**
 * One bar in segments sized by count (largest remainder; a part with any count gets a column at least). Each part
 * keeps its own sign, so the parts differ without colour too.
 */
export function segments(parts: { n: number; ch: string }[], cols: number): string[] {
  const total = parts.reduce((a, x) => a + Math.max(0, x.n), 0);
  if (!total) return parts.map(() => '');
  const live = parts.filter((x) => x.n > 0).length;
  const room = Math.max(cols, live);
  const exact = parts.map((x) => (x.n > 0 ? (x.n / total) * room : 0));
  const size = exact.map((x, i) => (parts[i]!.n > 0 ? Math.max(1, Math.floor(x)) : 0));
  let left = room - size.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).filter(([, i]) => parts[i]!.n > 0).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) size[order[k]![1]]!++;
  // too many columns (each small part took one): the biggest give back
  while (left < 0) { const i = size.indexOf(Math.max(...size)); size[i]!--; left++; }
  return parts.map((x, i) => x.ch.repeat(size[i]!));
}

/** A sparkline of values (oldest first): ▂…█ by size, ▁ for none (ASCII `.:-=+*#`, `_` for none). */
export function spark(values: number[], mode: 'utf' | 'ascii'): string[] {
  const top = Math.max(1, ...values);
  const lv = mode === 'ascii' ? '.:-=+*#' : '▂▃▄▅▆▇█';
  return values.map((v) => (v > 0 ? [...lv][Math.min(lv.length - 1, Math.max(0, Math.ceil((v / top) * lv.length) - 1))]! : mode === 'ascii' ? '_' : '▁'));
}

// ---------------------------------------------------------------- text width

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/y;

/** Two columns for East Asian wide characters and most emoji; none for combining marks. */
export function charWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

/** Columns a string takes on screen, escape sequences not counted. */
export function width(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length;) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(s);
    if (m) { i += m[0].length; continue; }
    const cp = s.codePointAt(i)!;
    w += charWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return w;
}

/** Cut to `cols` columns (with … when cut) and pad with spaces to exactly `cols`; escape sequences are kept. */
export function fit(s: string, cols: number, pad = true): string {
  if (cols <= 0) return '';
  let w = 0;
  let out = '';
  const total = width(s);
  const room = total > cols ? cols - 1 : cols;
  for (let i = 0; i < s.length;) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(s);
    if (m) { out += m[0]; i += m[0].length; continue; }
    const cp = s.codePointAt(i)!;
    const cw = charWidth(cp);
    if (w + cw > room) break;
    out += String.fromCodePoint(cp);
    w += cw;
    i += cp > 0xffff ? 2 : 1;
  }
  if (total > cols) { out += '…'; w += 1; }
  // no colour leaks into the next cell
  if (out.includes('\x1b[')) out += '\x1b[0m';
  return pad && w < cols ? out + ' '.repeat(cols - w) : out;
}

/** Plain text: control characters of remote text never reach the terminal (a title could carry an escape sequence). */
export function clean(s: unknown): string {
  return String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\t/g, '  ');
}

/** Words to lines of at most `cols` columns. */
export function wrap(text: string, cols: number): string[] {
  const out: string[] = [];
  for (const para of clean(text).split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (width(line + word) > cols && line.trim()) { out.push(line.trimEnd()); line = word.trimStart(); } else line += word;
      while (width(line) > cols) { out.push(fit(line, cols, false).replace(/…$/, '')); line = line.slice(Math.max(1, cols - 1)); }
    }
    out.push(line.trimEnd());
  }
  return out;
}

// ---------------------------------------------------------------- the screen

export interface Out { write(s: string): unknown; columns?: number; rows?: number }

/**
 * The alternate screen, drawn line by line: a frame rewrites only the lines that differ from the last frame, in one
 * write. A resize (or redraw()) draws everything again.
 */
export class Screen {
  private last: string[] = [];
  private on = false;

  /** Every line in ASCII (a terminal without UTF-8): also the … of a cut line. */
  ascii = false;

  constructor(private readonly out: Out) {}

  get cols(): number { return Math.max(20, this.out.columns ?? 80); }
  get rows(): number { return Math.max(8, this.out.rows ?? 24); }

  enter(): void {
    if (this.on) return;
    this.on = true;
    // alternate screen, no cursor, no line wrap; bracketed paste so a pasted code arrives as text
    this.out.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J');
    this.last = [];
  }

  leave(): void {
    if (!this.on) return;
    this.on = false;
    this.out.write('\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l');
  }

  redraw(): void { this.last = []; this.out.write('\x1b[2J'); }

  /** Draw a frame: `lines` are cut or padded to the screen. Returns the bytes written (0: nothing changed). */
  draw(lines: string[]): number {
    const rows = this.rows;
    const cols = this.cols;
    let buf = '';
    for (let i = 0; i < rows; i++) {
      const l = this.ascii ? asciify(fit(lines[i] ?? '', cols)) : fit(lines[i] ?? '', cols);
      if (this.last[i] === l) continue;
      buf += `\x1b[${i + 1};1H\x1b[0m${l}`;
      this.last[i] = l;
    }
    this.last.length = rows;
    if (buf) this.out.write(buf);
    return buf.length;
  }
}
