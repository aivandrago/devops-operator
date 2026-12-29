/**
 * The search of the Inbox (owner 2026-12-29): one query matches a task by its key
 * (OPS-4, owner/repo#12, a bare 15) or by words in its title, its plan's steps, the questions asked on it and the
 * signed-in person's chat messages about it. Plain lower-case substring tests only: no regular expression is built
 * from what was typed, so nothing in a query can change how it matches.
 */
import type { StateStore, Task } from '@devops-operator/state';
import { listAsks } from './task-knowledge.js';

/** The longest query read; the rest is ignored (a pasted page is not a search). */
export const SEARCH_MAX = 200;

export interface SearchQuery {
  /** The query as typed, trimmed and cut to SEARCH_MAX. */
  text: string;
  /** Its words, lower-case: every one must be found. */
  words: string[];
  /** A key form: the whole key (OPS-4, acme/api#41, work-7), or only its number (15, #15). */
  key?: { full?: string; num?: number };
}

/** Read a query: null when there is nothing to look for. */
export function searchQuery(raw: unknown): SearchQuery | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, SEARCH_MAX).trim();
  if (!text) return null;
  const words = text.toLowerCase().split(' ').filter(Boolean);
  const q: SearchQuery = { text, words };
  if (/^#?\d{1,9}$/.test(text)) q.key = { num: Number(text.replace('#', '')) };
  else if (/^[A-Za-z][A-Za-z0-9_.]*-\d{1,9}$/.test(text) || /^[\w.-]+\/[\w.-]+#\d{1,9}$/.test(text)) q.key = { full: text.toLowerCase() };
  return q;
}

/** The number at the end of a key after its "-" or "#" (OPS-15, acme/api#15, work-15), or null. */
function keyNum(key: string): number | null {
  const m = /[-#](\d{1,9})$/.exec(key);
  return m ? Number(m[1]) : null;
}

/** Whether `key` is the key the query names: the same key (any case), or a key ending in the bare number. */
export function keyMatches(key: string, q: SearchQuery): boolean {
  if (!q.key) return false;
  if (q.key.full !== undefined) return key.toLowerCase() === q.key.full;
  return keyNum(key) === q.key.num;
}

/** Whether every word of the query is in one of the texts (lower-case, as plain substrings). */
export function wordsIn(q: SearchQuery, ...texts: (string | undefined | null)[]): boolean {
  const all = texts.filter((x): x is string => typeof x === 'string' && x.length > 0).join('\n').toLowerCase();
  return q.words.every((w) => all.includes(w));
}

/** Where a task matched, with the line that matched (cut short): the page says it beside the row. */
export interface TaskMatch { in: 'key' | 'title' | 'step' | 'question' | 'chat'; text: string }

const clip = (s: string) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 140 ? `${t.slice(0, 139)}…` : t; };

/**
 * The tasks of the list that match, each with where. `chats` gives the texts of the viewer's own conversations by
 * task key (another person's chat is never searched). A key query matches the key only; words match the key, the
 * title, then the steps, the questions and the chats.
 */
export function searchTasks(store: StateStore, tasks: Task[], q: SearchQuery, chats: Map<string, string[]> = new Map()): Map<string, TaskMatch> {
  const out = new Map<string, TaskMatch>();
  if (q.key) {
    for (const t of tasks) if (keyMatches(t.key, q)) out.set(t.key, { in: 'key', text: t.key });
    // a bare number is a word too ("500" in "HTTP 500"): it may also match in the title
    if (q.key.full !== undefined) return out;
  }
  const keys = new Set(tasks.map((t) => t.key));
  // the questions of every task, read once (one audit read for the whole list)
  const asks = new Map<string, string[]>();
  for (const a of listAsks(store)) {
    if (!keys.has(a.task)) continue;
    const l = asks.get(a.task) ?? [];
    l.push(...a.questions.map((x) => x.text), ...(a.answers ?? []).map((x) => x.text));
    asks.set(a.task, l);
  }
  for (const t of tasks) {
    if (out.has(t.key)) continue;
    if (wordsIn(q, t.key, t.title)) { out.set(t.key, { in: 'title', text: clip(t.title || t.key) }); continue; }
    const plan = store.getPlan(t.key);
    const steps = plan ? plan.steps.map((s) => `${s.id}: ${s.do}`) : [];
    const step = steps.find((s) => wordsIn(q, s)) ?? (wordsIn(q, ...steps) ? steps.join(' · ') : undefined);
    if (step) { out.set(t.key, { in: 'step', text: clip(step) }); continue; }
    const qs = asks.get(t.key) ?? [];
    const qa = qs.find((s) => wordsIn(q, s)) ?? (qs.length && wordsIn(q, ...qs) ? qs.join(' · ') : undefined);
    if (qa) { out.set(t.key, { in: 'question', text: clip(qa) }); continue; }
    const cm = chats.get(t.key) ?? [];
    const c = cm.find((s) => wordsIn(q, s));
    if (c) out.set(t.key, { in: 'chat', text: clip(c) });
  }
  return out;
}

/** The viewer's own chat messages about tasks, by task key (a conversation whose context is task:<key>). */
export function chatTextsByTask(store: StateStore, workspace: string, viewer: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of store.listChats(workspace, viewer)) {
    if (!c.context.startsWith('task:')) continue;
    const key = c.context.slice('task:'.length);
    const l = out.get(key) ?? [];
    l.push(...store.chatMessages(workspace, c.id).map((m) => m.text));
    out.set(key, l);
  }
  return out;
}
