/**
 * The knowledge of a conversation (SPEC §5.10.25). A task's chat gets what a step of that task gets (knowledge.ts): the
 * facts and docs of the task's service, the nodes above it and the services it depends on, ranked against the person's
 * question and the ticket's title, cut to the Policy's `context.knowledgeTokens` (default 2 000); a chat without a task
 * (a free question, a finding, a Slack ask, a work item) gets the company's facts. Both get search_knowledge and
 * read_doc in the same scopes (searching is local: $0), never propose_fact: what a person states is kept with
 * remember_fact. The knowledge is in the system prompt, so its tokens count toward the reply's cost limit.
 *
 * `knowledgeOfTask` is the one path for a task's knowledge outside a step: the chat (and its answer_task_question
 * drafts) and Suggest answers (ask-suggest.ts) both use it.
 */
import type { Catalogue } from '@devops-operator/resources';
import type { KnowledgeStore, StateStore } from '@devops-operator/state';
import { assembleKnowledge, knowledgeBudget, knowledgeTools, KnowledgeTree, resolveTaskService, scopesOf, taskService, type Assembled, type Scopes } from './knowledge.js';
import { agentReadsInternal } from './knowledge-repos.js';
import { knowledgeBoost } from './knowledge-used.js';
import type { AgentTool } from './model.js';

/** Searches one chat answer may make (local, $0; a cap so a loop cannot fill the reply with them). */
export const CHAT_SEARCHES = 6;

export interface TaskKnowledgeOf {
  tree: KnowledgeTree;
  scopes: Scopes;
  service?: string;
  a: Assembled;
}

/**
 * The knowledge of a task (or, without a key, of the company), assembled as for a step: the task's service and scopes,
 * the Policy's budget unless one is given, the ranking boost of what Done tasks cited.
 */
export function knowledgeOfTask(o: { store: StateStore; cat: Catalogue; workspace: string; know: KnowledgeStore; key?: string; query: string; budget?: number; count?: boolean; tools?: boolean; agent?: string; read?: string[] }): TaskKnowledgeOf {
  const tree = new KnowledgeTree(o.cat, o.workspace, o.know);
  const service = o.key ? taskService(o.store, o.key)?.service ?? (() => { try { return resolveTaskService(o.store, o.cat, o.workspace, o.key!, o.know); } catch { return undefined; } })() : undefined;
  const scopes: Scopes = { ...scopesOf(tree, o.key ?? '', service, o.read), ...(o.agent && agentReadsInternal(o.cat, o.workspace, o.agent) ? { internal: true } : {}) };
  const a = assembleKnowledge({ tree, know: o.know, scopes, query: o.query, budget: o.budget ?? knowledgeBudget(o.cat, o.workspace), boost: knowledgeBoost(o.store, o.know),
    ...(o.count === false ? { count: false } : {}), ...(o.tools === false ? { tools: false } : {}) });
  return { tree, scopes, ...(service ? { service } : {}), a };
}

/** What one chat answer is given: the text for its system prompt, the two tools, and what it was given and found. */
export interface ChatKnowledgeTurn {
  text: string;
  tools: AgentTool[];
  /** Refs put into the prompt. */
  given: Set<string>;
  /** Refs search_knowledge and read_doc returned in this answer. */
  searched: Set<string>;
  /** The facts given or found, with the time each was last changed: a past source of live values. */
  facts: () => { text: string; at: number }[];
  service?: string;
}

/**
 * The knowledge of one chat answer. `task`: the key of the conversation's task (none: the company's facts). `question`:
 * the person's question; `extra`: more words to rank by (the questions a task waits for).
 */
export function chatKnowledgeTurn(o: { store: StateStore; cat: Catalogue; workspace: string; know: KnowledgeStore; task?: string; question: string; extra?: string; chat: string; by: string; agent: string; read?: string[]; redact: (s: string) => string }): ChatKnowledgeTurn {
  const title = o.task ? o.store.getTask(o.task)?.title ?? '' : '';
  const query = [o.question, title, o.extra ?? ''].filter(Boolean).join('\n').slice(0, 4000);
  const k = knowledgeOfTask({ store: o.store, cat: o.cat, workspace: o.workspace, know: o.know, ...(o.task ? { key: o.task } : {}), query, agent: o.agent, ...(o.read ? { read: o.read } : {}) });
  const given = new Set(k.a.items.map((i) => i.ref));
  const searched = new Set<string>();
  let searches = 0;
  const tools = knowledgeTools({
    tree: k.tree, know: o.know, scopes: k.scopes, task: o.task ?? '', step: 'chat', agent: o.agent, propose: [], redact: o.redact,
    boost: knowledgeBoost(o.store, o.know), cap: CHAT_SEARCHES, used: () => searches,
    audit: (kind, data) => {
      const d = data as { hits?: string[]; id?: string; refused?: string };
      if (kind === 'knowledge.search' && !d.refused) { searches++; for (const h of d.hits ?? []) searched.add(h); }
      if (kind === 'knowledge.read' && d.id) searched.add(d.id);
      o.store.audit({ ...(o.task ? { task: o.task } : {}), actor: 'chat', kind, data: { ...data, workspace: o.workspace, chat: o.chat, by: o.by } });
    },
  }).filter((t) => t.name === 'search_knowledge' || t.name === 'read_doc');
  const text = k.a.text
    ? `${k.a.text}\n\nCite each fact or doc you rely on by its id in brackets, as [F12] or [D7]. A fact is what the team wrote down, not a reading of now: an image, a version, disk or memory, a pod count or status in it is as old as the fact.`
    : '';
  const facts = () => [...given, ...searched].filter((r) => r.startsWith('F')).flatMap((r) => {
    const f = o.know.getFact(Number(r.slice(1)));
    return f ? [{ text: f.text, at: f.updated }] : [];
  });
  return { text, tools, given, searched, facts, ...(k.service ? { service: k.service } : {}) };
}
