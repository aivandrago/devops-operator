/**
 * Live values only by a fresh read (SPEC §5.10.25). An image or commit tag, a disk or memory percentage, a pod count or
 * a pod status changes by the minute: the chat may state one as current only when a tool read in this answer returned
 * it. Code checks it after the answer, no model:
 *
 * - `liveValues` finds such values in a text (fixed patterns, below).
 * - `checkLive` sorts the answer's values: supplied by this answer's reads (fine), or not; for the latter the newest
 *   past source that holds it (a step result, an earlier answer, an earlier read, a fact) with its time, and the
 *   earlier read that returned it, which core may run again with the same input.
 * - `markLive` writes the visible note after each value no read supplied: "(as of <time>, not re-read)".
 *
 * A value the person wrote in their own question is theirs, not a claim of dop: it is not marked.
 */

export type LiveKind = 'tag' | 'commit' | 'percent' | 'pods' | 'status';
export interface LiveValue { kind: LiveKind; text: string; index: number }

// an image reference with its tag: name:1.25.3, registry/app:v2, app:abc123de; never a time (14:02) or a port (host:8080)
const IMAGE = /(?<![\w./:-])((?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*[a-z][a-z0-9._-]*):([\w][\w.-]{0,127})(?![\w:/])/gi;
// a version: v1.4, v1.4.2, 1.4.2, 1.4.2-rc.1 (four numbers are an address: not a version)
const VERSION = /(?<![\w.])(v\d+\.\d+(?:\.\d+)?(?:[-+][\w.]*[\w])?|\d+\.\d+\.\d+(?:[-+][\w.]*[\w])?)(?!\.?\d)(?![\w])/g;
// a commit: 7 to 40 hex characters with a digit and a letter
const COMMIT = /(?<![\w])([0-9a-f]{7,40})(?![\w])/g;
const PERCENT = /(?<![\w.])(\d{1,3}(?:\.\d+)?)\s?%/g;
const RESOURCE = /\b(disk|disks|mem|memory|ram|cpu|storage|space|usage|used|full|load|inode|inodes|utili[sz]ation|swap|filesystem|volume|pvc|heap|capacity|free)\b|диск|памят|процессор|занят|свобод/i;
const PODS = /(?<![\w./])(\d{1,5}\s*\/\s*\d{1,5}\s*(?:pods?|ready|replicas?|running|available|up)\b|\d{1,5}\s+(?:pods?|replicas?)\b|replicas:\s*\d{1,5})/gi;
// the statuses of pods and nodes as Kubernetes writes them; the three plain words only inside a sentence
const STATUS = /(?<![\w])(CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|OOMKilled|Evicted|Terminating|ContainerCreating|NotReady|Running|Pending|Completed)(?![\w])/g;
const PLAIN = new Set(['Running', 'Pending', 'Completed']);
const NOT_IMAGE = /^(task|service|org|node|finding|ask|work|chat|step|repo|env|cloud|host|cluster|runner|company|team|department|https?|ssh|git|file|mailto|ftp|tcp|udp)$/i;

const norm = (v: LiveValue): string => (v.kind === 'status' ? v.text : v.text.toLowerCase().replace(/\s+/g, ''));

/** The live values of a text, in order, each once. */
export function liveValues(text: string): LiveValue[] {
  const out: LiveValue[] = [];
  const add = (kind: LiveKind, t: string, index: number) => {
    const v = { kind, text: t, index };
    // a value inside one already found (the tag of an image, a version of a commit) is the same value
    if (out.some((o) => index >= o.index && index + t.length <= o.index + o.text.length)) return;
    if (out.some((o) => norm(o) === norm(v))) return;
    out.push(v);
  };
  for (const m of text.matchAll(IMAGE)) {
    const tag = m[2]!;
    // a port, a tag without a number (latest, main), a node or context id (service:billing, task:MCP-14), a link
    if (/^\d{1,5}$/.test(tag) || !/\d/.test(tag) || NOT_IMAGE.test(m[1]!)) continue;
    add('tag', m[0], m.index!);
  }
  for (const m of text.matchAll(VERSION)) add('tag', m[1]!, m.index!);
  for (const m of text.matchAll(COMMIT)) if (/\d/.test(m[1]!) && /[a-f]/.test(m[1]!)) add('commit', m[1]!, m.index!);
  for (const m of text.matchAll(PERCENT)) {
    const around = text.slice(Math.max(0, m.index! - 60), m.index! + m[0].length + 40);
    if (RESOURCE.test(around)) add('percent', `${m[1]}%`, m.index!);
  }
  for (const m of text.matchAll(PODS)) add('pods', m[1]!.replace(/\s+/g, ' '), m.index!);
  for (const m of text.matchAll(STATUS)) {
    if (PLAIN.has(m[1]!)) {
      // at the start of a sentence, a line or a list item it is an English word ("Running the check…"), not a status
      const before = text.slice(0, m.index!).replace(/[ \t*_`"'(•-]+$/, '');
      if (!before || /[.!?\n]$/.test(before)) continue;
    }
    add('status', m[1]!, m.index!);
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Does a text hold this value (the same tag, commit, status; a percentage to within rounding)? */
export function holds(text: string, v: LiveValue): boolean {
  if (v.kind === 'status') return new RegExp(`(?<![\\w])${v.text}(?![\\w])`).test(text);
  if (v.kind === 'percent') {
    const want = Number(v.text.replace('%', ''));
    for (const m of text.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%/g)) if (Math.abs(Number(m[1]) - want) < 0.5 || Math.round(Number(m[1])) === Math.round(want)) return true;
    return false;
  }
  if (v.kind === 'pods') {
    const nums = v.text.match(/\d+/g) ?? [];
    const flat = text.toLowerCase().replace(/\s+/g, '');
    return flat.includes(norm(v)) || (nums.length === 2 && flat.includes(`${nums[0]}/${nums[1]}`));
  }
  const t = text.toLowerCase();
  const x = v.text.toLowerCase();
  // an image tag: the tag alone is enough (a read may print the image with its registry)
  if (v.kind === 'tag' && x.includes(':')) return t.includes(x) || t.includes(x.slice(x.lastIndexOf(':')));
  return t.includes(x);
}

/** A source of past values: what it was, when, and (an earlier read) the tool and input that produced it. */
export interface PastSource { text: string; at: number; read?: { tool: string; input: Record<string, string> } }

export interface LiveCheck {
  /** Values the answer states that no read of this answer supplied. */
  stale: { value: LiveValue; at?: number; read?: { tool: string; input: Record<string, string> } }[];
  /** Values a read of this answer supplied. */
  fresh: LiveValue[];
}

/**
 * Sort the live values of an answer. `reads`: the outputs of this answer's tool reads (not the knowledge search);
 * `question`: the person's own words; `past`: where an old value may come from, with its time.
 */
export function checkLive(o: { answer: string; reads: string[]; question: string; past: PastSource[] }): LiveCheck {
  const out: LiveCheck = { stale: [], fresh: [] };
  for (const v of liveValues(o.answer)) {
    if (holds(o.question, v)) continue;
    if (o.reads.some((r) => holds(r, v))) { out.fresh.push(v); continue; }
    const from = o.past.filter((p) => holds(p.text, v)).sort((a, b) => b.at - a.at);
    const read = from.find((p) => p.read)?.read;
    out.stale.push({ value: v, ...(from[0] ? { at: from[0].at } : {}), ...(read ? { read } : {}) });
  }
  return out;
}

/**
 * The answer with a visible note after the first mention of each value no read supplied: "(as of <time>, not re-read)",
 * "(not read in this answer)" when no past source holds it, or, when core read it again and the reading of now does not
 * show it, "(as of <time>; a fresh read at <time> does not show it)". A note never splits a `code span` or **bold**; a
 * value inside a fenced code block gets its note on a line after the block, so the block stays as written.
 */
export function markLive(answer: string, stale: (LiveCheck['stale'][number] & { reread?: number })[], when: (at: number) => string): string {
  const note = (s: (typeof stale)[number]) => (s.reread !== undefined
    ? `(as of ${s.at !== undefined ? when(s.at) : 'an earlier reading'}; a fresh read at ${when(s.reread)} does not show it)`
    : s.at !== undefined ? `(as of ${when(s.at)}, not re-read)` : '(not read in this answer)');
  // the fenced code blocks: [start, end of the closing fence line]
  const fences: [number, number][] = [];
  for (const m of answer.matchAll(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm)) fences.push([m.index!, m.index! + m[0].length]);
  const inserts: { at: number; text: string }[] = [];
  const after = new Map<number, string[]>();
  for (const s of stale) {
    const f = fences.find(([a, b]) => s.value.index >= a && s.value.index < b);
    if (f) { after.set(f[1], [...(after.get(f[1]) ?? []), `${s.value.text} ${note(s)}`]); continue; }
    let end = s.value.index + s.value.text.length;
    while (end < answer.length && /[`*_]/.test(answer[end]!)) end++;
    inserts.push({ at: end, text: ` ${note(s)}` });
  }
  for (const [at, lines] of after) inserts.push({ at, text: `\n${lines.join('; ')}` });
  let text = answer;
  for (const x of inserts.sort((a, b) => b.at - a.at)) text = `${text.slice(0, x.at)}${x.text}${text.slice(x.at)}`;
  return text;
}
