/**
 * The step journal (SPEC §5.7.5): what an agent step already changed, so that a step started again after core stopped
 * (a deploy, a crash, a claim taken over) neither repeats a change nor forgets it.
 *
 * Only calls that change something are journaled: `run`, `ssh_run` and MCP tools of a write tier, when the policy lets
 * them run (a tool's `journal`, model.ts). Each gets a row before it runs (intent) and its result after it (done or
 * error), both fenced by the step's claim. When the step starts again in the same attempt (no retry by a person since):
 *
 * - **in doubt**: a row with an intent and no result means the call may have run, or half run. The step blocks for a
 *   person, as a step core runs itself does (`step.core-run.started`); nothing runs again by itself.
 * - **recap**: otherwise the new session is told every journaled call and its result, as part of the step's prompt.
 * - **replay**: a call identical to a journaled one (same tool and argument hash) gets the recorded result and does not
 *   run again (audit `journal.replayed`). Each recorded call is given back once per session: a call made twice before
 *   is given back twice, a third one runs.
 */
import { canonicalJson, sha256, type JournalRow } from '@devops-operator/state';

/**
 * The fields of a tool's input that only explain a call (for the person who approves it), not what it does; `rerun`
 * is the agent's reason to run a journaled call again.
 */
const PROSE = new Set(['why', 'risk', 'estimate', 'rerun']);
/** The input field with which the agent runs a journaled call again (after the recap), with its reason. */
export const RERUN_FIELD = 'rerun';
export const RERUN_DESCRIPTION = 'only to run again a call the journal recap of this step lists as already run, because its result no longer holds: one sentence why. Leave it out otherwise';
/** The arguments as the journal keeps them, and a result: redacted, then cut to these lengths. */
export const JOURNAL_ARGS_MAX = 2000;
export const JOURNAL_RESULT_MAX = 4000;
/** The recap lists at most this many calls, each result cut to this. */
const RECAP_CALLS = 40;
const RECAP_RESULT = 400;

/** A value that is JSON text (ssh_run's argv, an MCP tool's arguments) in its canonical form, so spacing does not count. */
function norm(v: string): unknown {
  const s = v.trim();
  if (!/^[[{]/.test(s)) return v;
  try { return JSON.parse(s) as unknown; } catch { return v; }
}

/** What makes two calls the same call: the tool and its arguments, without the prose fields. */
export function journalArgs(input: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (!PROSE.has(k) && v !== undefined && v !== '') out[k] = norm(String(v));
  return out;
}

/**
 * The hash of a call: sha256 of the tool's name, its canonical arguments and, for a command whose effect depends on
 * the work folder, that state when it is called (`state`, callState). A push after new commits is another call.
 */
export function journalHash(tool: string, input: Record<string, string>, state?: string): string {
  return sha256(canonicalJson({ tool, args: journalArgs(input), ...(state !== undefined ? { state } : {}) }));
}

/** What of the work folder a command's effect depends on: its git state (a push, another git write) and the files it reads. */
export interface CallState { git?: { kind: 'push' | 'local'; dir?: string }; files: string[] }
const MAX_STATE_FILES = 10;
/** A path core can hash: relative, inside the work folder, not stdin or a URL. */
export const plainPath = (p: string): boolean => !!p && p !== '-' && !p.startsWith('/') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(p) && !p.split('/').includes('..');
/** The values of an option, as `-f x`, `-f=x`, `--filename x`, `--filename=x`. */
function optionValues(args: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    const eq = names.find((n) => a.startsWith(`${n}=`));
    if (eq) out.push(a.slice(eq.length + 1));
    else if (names.includes(a) && k + 1 < args.length) out.push(args[++k]!);
  }
  return out;
}

/**
 * The state a changing command depends on, from its argv: git push → HEAD and the remote refs; another git write →
 * this worker, HEAD and the status; kubectl apply/create/replace -f, helm install/upgrade -f/--values and terraform
 * apply <plan file> → the hash of those files. Other commands: none (the arguments alone are the call).
 */
export function callState(argv: string[]): CallState {
  const [cmd, ...rest] = argv;
  if (cmd === 'git') {
    // git [-C dir] [-c k=v] <sub> …: the folder and the subcommand
    let dir: string | undefined;
    let k = 0;
    while (k < rest.length && rest[k]!.startsWith('-')) {
      if ((rest[k] === '-C' || rest[k] === '-c') && k + 1 < rest.length) { if (rest[k] === '-C') dir = rest[k + 1]; k += 2; } else k++;
    }
    const sub = rest[k];
    if (!sub) return { files: [] };
    return { git: { kind: sub === 'push' ? 'push' : 'local', ...(dir ? { dir } : {}) }, files: [] };
  }
  let files: string[] = [];
  if (cmd === 'kubectl' && ['apply', 'create', 'replace'].includes(rest[0] ?? '')) files = optionValues(rest, ['-f', '--filename']);
  else if (cmd === 'helm' && ['install', 'upgrade'].includes(rest[0] ?? '')) files = optionValues(rest, ['-f', '--values']);
  else if (cmd === 'terraform' && rest[0] === 'apply') {
    const pos = rest.slice(1).filter((a, k, all) => !a.startsWith('-') && !(k > 0 && /^-(var|var-file|target|replace|state|lock-timeout)$/.test(all[k - 1]!)));
    files = pos.slice(-1);
  }
  return { files: [...new Set(files)].slice(0, MAX_STATE_FILES) };
}

export const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 20)}… [cut at ${max}]` : s);

/** The rows of one attempt of a step (the audit seq of its last retry; 0: none). */
export const attemptRows = (rows: JournalRow[], attempt: number): JournalRow[] => rows.filter((r) => r.attempt === attempt);

/** What a step that starts again finds in its journal: the call in doubt (the first one), else what already ran. */
export type JournalEntry = { kind: 'fresh' } | { kind: 'in-doubt'; row: JournalRow } | { kind: 'recap'; rows: JournalRow[] };
export function journalEntry(rows: JournalRow[], attempt: number): JournalEntry {
  const mine = attemptRows(rows, attempt);
  const doubt = mine.find((r) => r.state === 'intent');
  if (doubt) return { kind: 'in-doubt', row: doubt };
  return mine.length ? { kind: 'recap', rows: mine } : { kind: 'fresh' };
}

/** A recorded call given back to an identical call: the first one of this attempt not yet given in this session. */
export function replayOf(rows: JournalRow[], tool: string, argsHash: string, session: string, given: Set<number>): JournalRow | undefined {
  return rows.find((r) => r.session !== session && r.state !== 'intent' && r.tool === tool && r.argsHash === argsHash && !given.has(r.n));
}

/** One call in words: `ssh_run on web-1: ["systemctl","restart","nginx"]`. */
export function callLine(r: Pick<JournalRow, 'tool' | 'target' | 'args'>): string {
  let what = r.args;
  try {
    const a = JSON.parse(r.args) as Record<string, unknown>;
    const main = a.command ?? a.argv ?? a.arguments;
    if (main !== undefined) what = typeof main === 'string' ? main : JSON.stringify(main);
  } catch { /* the text as kept */ }
  return `${r.tool}${r.target ? ` on ${r.target}` : ''}: ${cut(what, 300)}`;
}

/** The reason a step blocks with when a call is in doubt; the Needs-you item and the failure analysis show it. */
export function inDoubtReason(r: JournalRow): string {
  return `core stopped during a changing call of this step, so it may have run, or half ran, and the result is not known: ${callLine(r)} (started ${new Date(r.intentAt).toISOString()}). Nothing runs again by itself: look at the target, then retry the step`;
}

/**
 * The recap for the step's prompt: what already ran in this step, oldest first. `woken`: the step waited (an answer, a
 * watch) and goes on, rather than being cut off by core stopping.
 */
export function journalRecap(rows: JournalRow[], woken = false): string {
  if (!rows.length) return '';
  const shown = rows.slice(-RECAP_CALLS);
  const lines = shown.map((r, i) => {
    const res = (r.result ?? '').replace(/\s+/g, ' ').trim();
    return `${i + 1}. ${callLine(r)} → ${r.state === 'done' ? 'done' : 'failed'} at ${new Date(r.endedAt ?? r.intentAt).toISOString()}${res ? `: ${cut(res, RECAP_RESULT)}` : ''}`;
  });
  return [
    `${woken ? 'This step ran before it waited.' : 'This step started before and was cut off (core stopped or restarted).'} Core keeps a journal of the changing calls of a step; these already ran${rows.length > shown.length ? ` (the last ${shown.length} of ${rows.length})` : ''}:`,
    ...lines,
    `Do not repeat what is done: check the state where you need to, then go on with what is left. A call identical to one above is not run again: you get its recorded result. Only when such a result no longer holds and the call must run again, add "${RERUN_FIELD}" to the call with one sentence why (it is audited and goes through the same rules and approvals).`,
  ].join('\n');
}

/** What the agent is told for a call that was not run again. */
export function replayText(r: JournalRow): string {
  return `[not run again: this exact call already ran in this step (journal call ${r.n}, ${new Date(r.endedAt ?? r.intentAt).toISOString()}); its recorded result follows. If it must run again, call it with "${RERUN_FIELD}" and one sentence why]\n${r.result ?? ''}`;
}
