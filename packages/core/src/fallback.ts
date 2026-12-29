/**
 * When no playbook of the profile fits (SPEC §7.3): the built-in fallback the coordinator takes instead of ending the
 * task on "no playbook fits". Rules only, no model: a question gets `answer`, an ops alert its runbook (a full disk, a
 * failed systemd unit, a crash-looping pod), anything else `investigate`. All of them read first; nothing changes
 * without a person. When not even a fallback can run (no agent in the profile), the task waits in NeedsPlaybook and a
 * person decides: investigate read-only, pick a playbook, or draft a new one.
 */
import { builtinPlaybooksOf, OPS_RUNBOOKS, type BuiltinPlaybook, type Catalogue } from '@devops-operator/resources';

/**
 * A question: it starts with "read only:" or a question word, or the title ends with a question mark. "Do", "is", "can"
 * … count only with the question mark ("Do issue #334" is a request).
 */
const QUESTION = /^\s*(?:\[?read[ -]?only\]?\s*[:—-]|(?:why|how|what|where|which|when|who|whose)\b)/i;
const RUNBOOK: [BuiltinPlaybook, RegExp][] = [
  ['ops-disk-space', /\b(?:disk\s*space|diskspace\w*|diskwillfill\w*|filesystem\w*(?:spacefilling|almostoutofspace|full)|disk\s+(?:\d+\s*%\s*)?full|no space left|filling up|inodes?)\b|\bdisk\b.*\b\d{2,3}\s*%/i],
  ['ops-unit-failed', /\b(?:unitfailed|systemdunitfailed|systemd)\b|\b[\w@.-]+\.(?:service|timer|socket|mount)\b.*\bfail|\bunit\b.*\bfail/i],
  ['ops-pod-crashloop', /\b(?:crashloop\w*|kubepodcrashlooping|oomkilled|back-?off restarting|crash[- ]?looping)\b/i],
];

/** Is the ticket a question rather than a request to change something? */
export function isQuestion(title: string, body = ''): boolean {
  const t = title.replace(/^(?:ops|task|ticket)\s*:\s*/i, '');
  return QUESTION.test(t) || /\?\s*$/.test(t.trim()) || (!t.trim() && QUESTION.test(body));
}

/** The runbook an ops alert's text names, if any. */
export function runbookFor(title: string, body = ''): BuiltinPlaybook | undefined {
  const text = `${title}\n${body.slice(0, 2000)}`;
  return RUNBOOK.find(([, re]) => re.test(text))?.[0];
}

export interface FallbackPick { playbook: string; why: string }

/**
 * The fallback for a ticket, from the ones that can run in this workspace (`available`, built-in or the profile's own of
 * the same name), or undefined when none can.
 */
export function pickFallback(t: { title: string; body?: string }, available: string[], o: { ops?: boolean } = {}): FallbackPick | undefined {
  const has = (p: string) => available.includes(p);
  if (!o.ops && isQuestion(t.title, t.body) && has('answer')) return { playbook: 'answer', why: 'the ticket asks a question: dop researches and answers it, read-only' };
  const rb = runbookFor(t.title, t.body);
  if (rb && has(rb)) return { playbook: rb, why: `the ${rb === 'ops-disk-space' ? 'disk space' : rb === 'ops-unit-failed' ? 'failed unit' : 'crash loop'} runbook: read first, every fix waits for a person` };
  if (has('investigate')) return { playbook: 'investigate', why: 'no playbook of this profile fits: dop investigates read-only and proposes the fix' };
  if (isQuestion(t.title, t.body) && has('answer')) return { playbook: 'answer', why: 'the ticket asks a question: dop researches and answers it, read-only' };
  return undefined;
}

/** The fallbacks this workspace can run: built-in, or the profile's own playbook of the same name (it replaces the built-in). */
export function fallbacksOf(cat: Catalogue, workspace: string, own: string[], o: { ops?: boolean } = {}): string[] {
  const builtin = builtinPlaybooksOf(cat, workspace);
  const names = ['answer', 'investigate', ...OPS_RUNBOOKS];
  // an ops task (an alert) asks no question: answer is not one of its fallbacks
  return names.filter((n) => (builtin.includes(n as BuiltinPlaybook) || own.includes(n)) && !(o.ops && n === 'answer'));
}

/** What a person can do with a task that needs a playbook: the three buttons of its card. */
export const NEEDS_PLAYBOOK_ACTIONS = [
  { id: 'investigate', label: 'Investigate read-only' },
  { id: 'pick', label: 'Pick a playbook' },
  { id: 'draft', label: 'Draft a new playbook' },
] as const;
