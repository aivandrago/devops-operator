/**
 * The order of Inbox → Needs you (owner 2026-12-29): what waits for a person's
 * Approve comes first, then what waits for an answer, then the rest, and the knowledge questions last. Within a group:
 * production first, then the urgency, then the oldest first. One place for the order: the dashboard reads it from
 * /api/inbox (`needOrder`), the voice answer (whats_waiting) sorts with it, the tests pin it.
 *
 * - **approve**: a step of a task (W1), a settings change (also a right the chat asks for), a server command, a SQL
 *   change, an issue to file, a profile change, sign-ins to connect (Claude of this profile among them), a credentials file to trust, a fix dop drafted
 *   that a person approves (fix-ready, the same cause again, a draft to run).
 * - **answer**: a decision, a task's question (Before I start, the agent's ask), dop's clarifying question, a task
 *   nothing fits (the person picks how it goes on), a failure with no playbook.
 * - **other**: a blocked task, a message to send, new security findings, a locked or broken credentials file, work
 *   that waits on an issue, a failure to investigate.
 * - **knowledge**: the review questions (learned facts, proposals, To review, knowledge after a task, imports).
 *
 * The pinned Production row (SPEC §11.6) stays above everything while production is red: it is not a row of a group.
 */

export type NeedGroup = 'approve' | 'answer' | 'other' | 'knowledge';
/** The groups, top to bottom. */
export const NEED_GROUPS: readonly NeedGroup[] = ['approve', 'answer', 'other', 'knowledge'];

/** The group of each section of Needs you (the dashboard's data-sec); a section not listed is `other`. */
export const NEED_GROUP_OF: Readonly<Record<string, NeedGroup>> = {
  approvals: 'approve',
  config: 'approve',
  ssh: 'approve',
  sql: 'approve',
  issues: 'approve',
  profiles: 'approve',
  clicreds: 'approve',
  claude: 'approve',
  'failures:fix-ready': 'approve',
  'failures:same-cause': 'approve',
  'failures:draft-fix': 'approve',
  decisions: 'answer',
  questions: 'answer',
  clarify: 'answer',
  playbook: 'answer',
  'failures:needs-playbook': 'answer',
  knowledge: 'knowledge',
};

/** The group of a section, or of a section's kind (`failures` with its need: `failures:fix-ready`). */
export function needGroup(sec: string, kind?: string): NeedGroup {
  return (kind ? NEED_GROUP_OF[`${sec}:${kind}`] : undefined) ?? NEED_GROUP_OF[sec] ?? 'other';
}

/** A row of Needs you as the order sees it. */
export interface NeedOrderItem {
  sec: string;
  /** The section's kind, when its group depends on it (a failure's need). */
  kind?: string;
  /** It changes production (a step or a change in a production environment). */
  prod?: boolean;
  /** Urgency: 0 the most urgent (critical), 3 the least; unknown is 2. */
  rank?: number;
  /** Since when it waits (ms); unknown sorts last in its place. */
  at?: number | null;
}

/** Whether an environment name is production (prod, production, prod-eu…). */
export const isProdEnv = (env: string | null | undefined): boolean => !!env && /^prod/i.test(env);

/** The sort key: group, production first, urgency, then the oldest first. */
export function needSortKey(x: NeedOrderItem): [number, number, number, number] {
  const rank = typeof x.rank === 'number' && x.rank >= 0 ? x.rank : 2;
  return [NEED_GROUPS.indexOf(needGroup(x.sec, x.kind)), x.prod ? 0 : 1, rank, typeof x.at === 'number' && Number.isFinite(x.at) ? x.at : Number.MAX_SAFE_INTEGER];
}

/** Compare two rows by needSortKey. */
export function compareNeeds(a: NeedOrderItem, b: NeedOrderItem): number {
  const ka = needSortKey(a), kb = needSortKey(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
  return 0;
}

/** The rows in the order of Needs you; a stable sort, so equal rows keep the order they came in. */
export function sortNeeds<T extends NeedOrderItem>(xs: readonly T[]): T[] {
  return xs.map((x, i) => ({ x, i })).sort((a, b) => compareNeeds(a.x, b.x) || a.i - b.i).map((y) => y.x);
}

/** What /api/inbox says of the order (the dashboard sorts with it). */
export function needOrderView(): { groups: readonly NeedGroup[]; of: Readonly<Record<string, NeedGroup>> } {
  return { groups: NEED_GROUPS, of: NEED_GROUP_OF };
}
