/**
 * Dashboard skins (SPEC §11.0a): every skin block in ui/app.css (`:root[data-skin=<id>]`) over its base theme
 * (`:root`, then `:root[data-theme=<base>]` unless the base is Day) keeps the body and status text readable: --ink,
 * --mute and every status colour at 4.5:1 or more (WCAG AA) on --bg, --panel and --sel, and --prit on --pri. The skin
 * list is the page's own SKINS table, so a new skin is checked as soon as it is added. No browser needed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PREF_KEYS } from '@devops-operator/core';

// the page's script (SKINS, the Appearance choices) and its style sheet
const HTML = readFileSync(join(import.meta.dirname, '../ui/shell.js'), 'utf8');
const CSS = readFileSync(join(import.meta.dirname, '../ui/app.css'), 'utf8');
const SKINS = JSON.parse(/const SKINS = (\{[^}]*\});/.exec(HTML)![1]!.replace(/(\w+):/g, '"$1":').replace(/'/g, '"')) as Record<string, string>;

/** The custom properties a rule sets (first rule with exactly this selector), comments left out. */
function vars(selector: string): Record<string, string> {
  const at = CSS.indexOf(`${selector}{`);
  if (at < 0) return {};
  const start = at + selector.length + 1;
  const body = CSS.slice(start, CSS.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
/** The colours of a skin as the page resolves them (var(--x) followed within the same set). */
function look(skin: string): Record<string, string> {
  const base = SKINS[skin]!;
  const v = { ...vars(':root'), ...(base === 'light' ? {} : vars(`:root[data-theme=${base}]`)), ...vars(`:root[data-skin=${skin}]`) };
  const get = (k: string, depth = 0): string => { const x = v[k]!; const m = /^var\((--[\w-]+)\)$/.exec(x ?? ''); return m && depth < 5 ? get(m[1]!, depth + 1) : x; };
  return Object.fromEntries(Object.keys(v).map((k) => [k, get(k)]));
}
const rgb = (c: string): [number, number, number] => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
  if (!m) throw new Error(`not a hex colour: ${c}`);
  const h = m[1]!.length === 3 ? [...m[1]!].map((x) => x + x).join('') : m[1]!;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
};
const lum = (c: string) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; const [r, g, b] = rgb(c); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

const TEXT = ['--ink', '--mute'];
const STATUS = ['--run', '--runt', '--you', '--yout', '--ok', '--okt', '--bad', '--badt', '--wt'];
const SURFACES = ['--bg', '--panel', '--sel'];

describe('dashboard skins', () => {
  it('six skins, each over dusk or haze, each with its own CSS block, each a theme preference and a choice in Appearance', () => {
    expect(Object.keys(SKINS).sort()).toEqual(['forest', 'neon', 'night', 'paper', 'plum', 'slate']);
    for (const [id, base] of Object.entries(SKINS)) {
      expect(['dark', 'haze'], id).toContain(base);
      expect(Object.keys(vars(`:root[data-skin=${id}]`)).length, id).toBeGreaterThan(10);
      expect(PREF_KEYS.theme!.check(id), id).toBe(true);
      expect(HTML, id).toMatch(new RegExp(`\\['${id}', '[A-Z]\\w+', '`));
    }
    expect(PREF_KEYS.theme!.check('pink')).toBe(false);
  });

  it.each(Object.keys(SKINS))('%s: --ink, --mute and every status colour 4.5:1 on --bg, --panel and --sel; --prit on --pri', (skin) => {
    const v = look(skin);
    const low: string[] = [];
    for (const fg of [...TEXT, ...STATUS]) for (const bg of SURFACES) {
      const r = ratio(v[fg]!, v[bg]!);
      if (r < 4.5) low.push(`${fg} ${v[fg]} on ${bg} ${v[bg]}: ${r.toFixed(2)}`);
    }
    const p = ratio(v['--prit']!, v['--pri']!);
    if (p < 4.5) low.push(`--prit ${v['--prit']} on --pri ${v['--pri']}: ${p.toFixed(2)}`);
    expect(low).toEqual([]);
  });
});
