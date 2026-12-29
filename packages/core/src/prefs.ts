/**
 * Per-person UI preferences kept on the server (SPEC §11.5): how the dashboard and the terminal app look for one
 * person, the same in every browser and on every terminal they sign in from.
 *
 * - Two scopes: `global` (the same in every profile of this server: theme, background, chat panel, the terminal's
 *   choices) and `profile` (one profile: ranges, filters, folded sections).
 * - Only the keys below, each with its own check: a preference is never free text, so nothing secret or long can be
 *   kept here, and the global scope holds no value that names anything of a profile (people of two client profiles
 *   with one name share only their look).
 * - A person only: never an API token, an MCP token or a seat (the API refuses them).
 * - One 600 file in the data root, written whole through a temporary file.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DAY_RANGES, dayRange } from './day-range.js';

export type PrefScope = 'global' | 'profile';
export type PrefValue = string | boolean | Record<string, boolean>;

const oneOf = (...xs: string[]) => (v: unknown) => typeof v === 'string' && xs.includes(v);
const bool = (v: unknown) => typeof v === 'boolean';
const word = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9._:-]{0,47}$/i.test(v);
/** Folded sections: section id -> open (true) or folded (false); at most 200 of them. */
const folds = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 200
  && Object.entries(v as Record<string, unknown>).every(([k, x]) => /^[a-z0-9][a-z0-9._:/-]{0,63}$/i.test(k) && typeof x === 'boolean');

/**
 * `norm`: a value of before that still reads, as what it means now (kept files and old browsers never fail on it);
 * applied when a preference is read and before it is checked on a write.
 */
export const PREF_KEYS: Record<string, { scope: PrefScope; check: (v: unknown) => boolean; about: string; norm?: (v: unknown) => unknown }> = {
  theme: { scope: 'global', check: oneOf('haze', 'light', 'dark', 'system', 'slate', 'night', 'neon', 'forest', 'plum', 'paper'), about: 'haze (the default), light (day), dark (dusk), system, or a skin: slate, night, neon, forest, plum (over dusk) or paper (over haze) (your menu, Settings → Appearance)' },
  bg: { scope: 'global', check: oneOf('space', 'plain'), about: 'the background: space or plain' },
  chatPanel: { scope: 'global', check: oneOf('side', 'drawer'), about: 'the chat beside the page, or a drawer that opens on demand' },
  chatFolded: { scope: 'global', check: bool, about: 'the chat beside the page folded to a slim rail (its header button, or c); the Inbox and a job page alike' },
  updateNotice: { scope: 'global', check: bool, about: 'a quiet line when a new dop is out (Appearance → New versions); off: the dashboard does not ask' },
  updateSeen: { scope: 'global', check: (v) => typeof v === 'string' && /^\d+\.\d+\.\d+(-[0-9a-z.-]{1,40})?$/i.test(v), about: 'the version whose "is out" line was dismissed' },
  'tui.numbers': { scope: 'global', check: bool, about: 'the terminal app shows the exact numbers next to the bars (i)' },
  'tui.start': { scope: 'global', check: oneOf('inbox', 'dev', 'tasks', 'sources', 'fleet', 'proposals', 'audit', 'knowledge'), about: 'the first screen of the terminal app' },
  'tui.ascii': { scope: 'global', check: bool, about: 'the terminal app draws with ASCII only' },
  range: { scope: 'profile', check: oneOf(...Object.keys(DAY_RANGES)), about: 'Inbox → History: the time range (24h, 7d or 30d)', norm: (v) => dayRange(v) ?? v },
  days: { scope: 'profile', check: oneOf('30', '90'), about: 'Inbox → Findings: the days' },
  usage: { scope: 'profile', check: oneOf('1', '7', '30'), about: 'Usage: the days' },
  pollRange: { scope: 'profile', check: word, about: 'Pollers: the range' },
  kmapHeat: { scope: 'profile', check: (v) => v === '' || word(v), about: 'Knowledge map: the heat layer' },
  kmapShape: { scope: 'profile', check: word, about: 'Knowledge map: the shape' },
  taskState: { scope: 'profile', check: word, about: 'All tasks: the state filter' },
  workOpen: { scope: 'profile', check: bool, about: 'Inbox → Our development: open or folded' },
  connsOpen: { scope: 'profile', check: bool, about: 'Connections → All sign-ins: open or folded' },
  svcFilter: { scope: 'profile', check: oneOf('all', 'ok', 'attention', 'unset'), about: 'Connections → All sign-ins: the state filter' },
  feedFilter: { scope: 'profile', check: word, about: 'Sources → feeds: the state filter' },
  folded: { scope: 'profile', check: folds, about: 'sections opened or folded by hand' },
  flipped: { scope: 'profile', check: folds, about: 'flip cards turned to their details by hand (card id -> true)' },
};

/**
 * Keys of features that are gone (the Canvas, removed 2026-12-29): a kept value is never read, and an old browser or
 * an old file that still sends one is not refused; the key is dropped without a word.
 */
const RETIRED = new Set(['canvas', 'canvasLayer', 'canvasCostDays']);

/** Kept preferences as they read now: a value of before as what it means today; a retired key is left out. */
function normAll(xs: Record<string, PrefValue> | undefined): Record<string, PrefValue> {
  const out: Record<string, PrefValue> = {};
  for (const [k, v] of Object.entries(xs ?? {})) { if (RETIRED.has(k)) continue; const n = PREF_KEYS[k]?.norm; out[k] = n ? n(v) as PrefValue : v; }
  return out;
}

export class PrefError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface PersonPrefs { global: Record<string, PrefValue>; profiles: Record<string, Record<string, PrefValue>>; at: number }
interface PrefFile { v: 1; people: Record<string, PersonPrefs> }

/** What one person has: both scopes, and whether anything was kept yet (the dashboard moves its browser's choices then). */
export interface PrefView { global: Record<string, PrefValue>; profile: Record<string, PrefValue>; stored: boolean }

const MAX_BYTES = 16 * 1024;

export class UiPrefs {
  private mem: PrefFile = { v: 1, people: {} };

  /** `path`: the file (in the data root); without one the preferences live while the process runs (tests). */
  constructor(private readonly path?: string, private readonly now: () => number = Date.now) {}

  private read(): PrefFile {
    if (!this.path) return this.mem;
    try { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) as PrefFile : { v: 1, people: {} }; } catch { return { v: 1, people: {} }; }
  }

  private write(f: PrefFile): void {
    if (!this.path) { this.mem = f; return; }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  get(person: string, profile: string): PrefView {
    const p = this.read().people[person];
    const global = normAll(p?.global), mine = normAll(p?.profiles[profile]);
    return { global, profile: mine, stored: Object.keys(global).length > 0 || Object.keys(mine).length > 0 };
  }

  /**
   * Change some keys: a value sets it, null removes it. `migrate`: the browser's own choices on its first visit;
   * only keys not kept yet are written (the server wins). A key of the wrong scope or a bad value refuses the whole call.
   */
  put(person: string, profile: string, patch: { global?: unknown; profile?: unknown }, migrate = false): PrefView {
    const f = this.read();
    const cur: PersonPrefs = f.people[person] ?? { global: {}, profiles: {}, at: 0 };
    const next: PersonPrefs = { global: { ...cur.global }, profiles: { ...cur.profiles, [profile]: { ...(cur.profiles[profile] ?? {}) } }, at: this.now() };
    for (const k of RETIRED) { delete next.global[k]; delete next.profiles[profile]![k]; }
    for (const scope of ['global', 'profile'] as const) {
      const part = patch[scope];
      if (part === undefined) continue;
      if (!part || typeof part !== 'object' || Array.isArray(part)) throw new PrefError(400, `${scope}: an object of preferences`);
      const into = scope === 'global' ? next.global : next.profiles[profile]!;
      for (const [k, raw] of Object.entries(part as Record<string, unknown>)) {
        if (RETIRED.has(k)) continue;
        const def = PREF_KEYS[k];
        if (!def) throw new PrefError(400, `unknown preference "${k.slice(0, 40)}" (${Object.keys(PREF_KEYS).join(', ')})`);
        if (def.scope !== scope) throw new PrefError(400, `${k} is a ${def.scope} preference, not ${scope}`);
        if (raw === null) { if (!migrate) delete into[k]; continue; }
        const v = def.norm ? def.norm(raw) : raw;
        if (!def.check(v)) throw new PrefError(400, `${k}: not a value it takes (${def.about})`);
        if (migrate && into[k] !== undefined) continue;
        into[k] = v as PrefValue;
      }
    }
    if (!Object.keys(next.profiles[profile]!).length) delete next.profiles[profile];
    if (JSON.stringify(next).length > MAX_BYTES) throw new PrefError(413, 'too many preferences for one person');
    f.people[person] = next;
    this.write(f);
    return this.get(person, profile);
  }

  /** A person removed from every profile: their preferences go too. */
  forget(person: string): boolean {
    const f = this.read();
    if (!f.people[person]) return false;
    delete f.people[person];
    this.write(f);
    return true;
  }
}
