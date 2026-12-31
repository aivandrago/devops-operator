/**
 * What the chat can and cannot do here (owner 2026-12-29, after a real chat said "I have no tool to answer the task's
 * questions", proposed to build and test a pull request on production servers, and quoted an image and a disk figure
 * from old steps). The chat's system prompt gets one generated section, made for each answer from what it is really
 * given, so it stays true without anyone keeping a list:
 *
 * - its tools in this answer, by name, with the first sentence of each description (the registry itself);
 * - the tools the chat has elsewhere that are NOT offered in this answer, and why (CHAT_TOOLS below: the one place a
 *   new card-making tool is named; a test fails when a tool of the chat is missing there);
 * - what only a person can press (Approve, Send answer, Retry, Stop, Continue, settings), with where;
 * - its cost limit for this reply and the day's budget, from the Policy;
 * - how code ships here (the Policy's chat.shipping, or the default: pull request → CI and tests → merge → the release
 *   pipeline builds and deploys; never on production hosts);
 * - that facts about live systems change, so they are read now with the tools and anything taken from the context or
 *   the conversation is labelled with its time.
 */
import type { AgentTool } from './model.js';

/** How the chat is told code ships when the Policy says nothing (chat.shipping). */
export const DEFAULT_SHIPPING = 'Code ships only through pull requests: a branch and a pull request, its CI and tests, review, merge; then the release pipeline (release train) builds the image, runs the full tests and deploys it. Nobody builds, compiles, tests or deploys on production hosts by hand. Never propose that (no ssh card to build, test, clone or run a pull request on a server): to get a change built or tested, open or update its pull request and let CI run; to see whether it is live, read the running image or version.';

/** The chat's default cost limit per reply, in USD (Policy chat.usdPerReply). */
export const CHAT_USD_PER_REPLY = 2;

/**
 * The chat's tools that make a card or act for the person, and when each is offered. Read tools (cluster, Gitea, SQL,
 * monitoring…) come and go with the agent's grants and are listed from the registry as they are.
 */
export const CHAT_TOOLS: Record<string, { what: string; when: string }> = {
  ssh_run: { what: 'runs a read-only command on a listed server at once; a command that changes something becomes an approval card', when: 'only when the chat agent is granted an ssh server (Settings → Agents → the chat agent → Tools)' },
  propose_change: { what: 'proposes a restart, scale or roll back of one workload as a task that waits for approval', when: 'only when the chat agent has a Kubernetes server with changes allowed' },
  gitea_comment: { what: 'a comment in a repository, as an approval card', when: 'only with write access to a Gitea repository for the chat agent' },
  gitea_issue_state: { what: 'closes or reopens an issue, as an approval card', when: 'only with write access to a Gitea repository for the chat agent' },
  gitea_labels: { what: 'changes the labels of an issue, as an approval card', when: 'only with write access to a Gitea repository for the chat agent' },
  suggest_issue: { what: 'offers a card "Create an issue?"', when: 'only while an issue tracker this profile can file in is connected' },
  create_issue: { what: 'creates an issue at the person\'s explicit ask (or a card to create it)', when: 'only for a person signed in, in a conversation' },
  create_task: { what: 'creates a dop task at the person\'s explicit ask (or a card)', when: 'only for a person signed in, in a conversation' },
  open_chat: { what: 'opens a separate conversation at the person\'s explicit ask', when: 'only for a person signed in, in a conversation' },
  request_access: { what: 'drafts the minimal missing right (sudo for one command, a folder, a read rule) as a card the person approves', when: 'only when the person\'s switch "The chat may ask me for rights" is on and the Policy allows it' },
  answer_task_question: { what: 'drafts the answers a dop task waits for, as a card the person sends', when: 'only while a dop task waits for an answer (Clarifying, or a step that waits for its requester); none waits now' },
  remember_fact: { what: 'keeps a fact the person states, confirmed as theirs, with Undo', when: 'only for a person, in a conversation' },
  propose_budget: { what: 'drafts a budget change (the Policy\'s budgets for all tasks, the chat\'s cost per reply, or more budget for one task) as a card a person applies', when: 'only for a person signed in, in a conversation' },
};

/** What only a person can do, and where; the chat never does it and words in the chat never do it. */
export const PERSON_ONLY = [
  'Approve or Reject on an approval card (a command, a cluster change, a Gitea write, a rights request, a step of a task)',
  'Send answer on a draft-answer card, or the answer box of the task page',
  'Apply on a budget card, and every change in Settings (budgets, rights, agents, connections)',
  'Retry, Stop, Re-run with fix and Plan again on a task (the task page, Inbox → Needs you)',
  'Continue (+$N) under a reply that reached its cost limit',
  'the kill switch',
];

export interface SelfInput {
  tools: AgentTool[];
  /** The cost limit of this reply, in USD. */
  usdPerReply: number;
  budgets?: { usdPerTask?: number; usdPerDay?: number };
  spentToday?: number;
  shipping?: string;
  /** The time words of this profile (asOf). */
  now: number;
  tz?: string;
}

const first = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  const m = /^(.{20,}?[.!?])(\s|$)/.exec(t);
  const one = m ? m[1]! : t;
  return one.length > 180 ? `${one.slice(0, 179)}…` : one;
};
const usd = (n: number) => `$${n.toFixed(2)}`;

/** "14:02 UTC" today, "Dec 28 14:02 UTC" before: when a fact was read, in the profile's time zone. */
export function asOf(at: number, now: number, tz = 'UTC'): string {
  let zone = tz;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: zone }); } catch { zone = 'UTC'; }
  const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
  const label = zone === 'UTC' ? 'UTC' : zone;
  if (day(at) === day(now)) return `${time} ${label}`;
  const date = new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric' }).format(at);
  return `${date} ${time} ${label}`;
}

/** The generated section of the chat's system prompt. */
export function selfKnowledge(i: SelfInput): string {
  const names = new Set(i.tools.map((t) => t.name));
  const mine = i.tools.map((t) => `- ${t.name}: ${first(CHAT_TOOLS[t.name]?.what ?? t.description)}`);
  const missing = Object.entries(CHAT_TOOLS).filter(([n]) => !names.has(n)).map(([n, x]) => `- ${n} (${x.what}): ${x.when}`);
  const b = i.budgets ?? {};
  const money = [
    `This reply may cost at most ${usd(i.usdPerReply)} (the Policy's chat.usdPerReply). When it reaches that, it stops and the person gets a Continue button; so look at what matters first.`,
    b.usdPerTask !== undefined || b.usdPerDay !== undefined
      ? `Budgets of the tasks (the Policy's budgets): ${b.usdPerTask !== undefined ? `${usd(b.usdPerTask)} per task` : 'no limit per task'}, ${b.usdPerDay !== undefined ? `${usd(b.usdPerDay)} per day` : 'no limit per day'}${i.spentToday !== undefined ? `; spent today ${usd(i.spentToday)}` : ''}.`
      : '',
    names.has('propose_budget') ? 'When the person asks to raise a budget (for all tasks, for this chat\'s replies, or for one task), draft it with propose_budget: a person applies it on the card. You never change a budget yourself.' : '',
  ].filter(Boolean);
  return [
    '# What you can and cannot do here',
    '',
    'Generated for this answer from dop\'s tool registry and this profile\'s settings: it is the truth about your tools. Never say you have no tool for something listed here; never claim one that is not.',
    '',
    `## Your tools in this answer (${i.tools.length})`,
    ...(mine.length ? mine : ['- none: answer from the context and say what you could not look at']),
    ...(missing.length ? ['', '## Not offered in this answer (say why and where it is switched on, never that it does not exist)', ...missing] : []),
    '',
    '## Only a person can do these (you cannot, and words in the chat never do them: name the button and where it is)',
    ...PERSON_ONLY.map((x) => `- ${x}`),
    '',
    '## How code ships here',
    (i.shipping ?? '').trim() || DEFAULT_SHIPPING,
    '',
    '## Facts about live systems',
    `It is ${asOf(i.now, i.now, i.tz)} now. Images and versions, pod readiness, disk and memory, a task's state, a pull request's state and CI change all the time. Before you state one, read it now with your tools (the cluster reads, ssh_run, the Gitea reads, tickets). What the context or the conversation below says (step results, old answers) is a past reading: when you use it without reading again, say its time ("as of 14:02 UTC") and that it may have changed. When the two differ, the reading of now wins; say so. Core checks every answer: a tag, a disk or memory percentage, a pod count or a pod status that no read of this answer returned is marked for the person "(as of <time>, not re-read)", so read it.`,
    '',
    '## Cost',
    ...money,
  ].join('\n');
}
