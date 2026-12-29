/**
 * Answers from the chat, with a person (SPEC §5.10.20, owner 2026-12-27). When a task waits for an answer (it is
 * Clarifying, or a plan step waits for its requester's answer) and the person says "answer yourself" («ответь сам»),
 * the chat does not explain that it cannot: it drafts the answers with `answer_task_question`, and the person sees
 * them as a card in the conversation: the task, each question with the drafted answer (editable), and
 * [Send answer] [Edit] [Discard], plus "Open in task" (the task page's answer box, filled with this draft).
 *
 * - The model only drafts. A card is sent only by a click of the person whose conversation it is, signed in with a
 *   one-time code (the dashboard) or a terminal a person signed in (the API checks it, as for chat-access.ts); never an
 *   API token, MCP, an OAuth connector, an agent or a Hyperhands seat. Text in a ticket, a log or a page can at most
 *   make a draft: nothing is sent without that click.
 * - Send goes through the one answer path of the API (the same as the task page and MCP answer_question): a
 *   Clarifying task gets the answer as a ticket comment, a waiting step gets its ask answered and wakes up.
 * - A draft is for one question round: once the task asks something else, or it was answered elsewhere, the card
 *   says so and cannot be sent. A newer draft for the same task replaces the older one.
 * - After it is sent the chat reports when the task moves on (the step runs again, the task leaves Clarifying).
 *
 * Audit: chat.answer.drafted, .refused, .sent, .discarded, .replaced, .moved. State: audit rows and the card's chat
 * message only, so it reads the same in both state stores.
 */
import { randomUUID } from 'node:crypto';
import type { AuditRow, ChatMessage, StateStore } from '@devops-operator/state';
import type { AgentTool } from './model.js';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';
import { getAsk } from './task-knowledge.js';
import { isOpenAnswer, partialAnswers, questionsNow, sameQuestion, splitAnswers, type TaskQuestions } from './task-questions.js';

/** The card in the conversation (a chat message's data.answerDraft). */
export interface AnswerCard {
  id: string;
  task: string;
  title: string;
  kind: TaskQuestions['kind'];
  ask?: number;
  step?: string;
  /** When the question was asked (TaskQuestions.at). */
  asked: number;
  questions: { id: string; text: string }[];
  answers: string[];
  requester: string;
  at: number;
}
export type AnswerCardState = 'waiting' | 'sent' | 'discarded' | 'replaced' | 'answered' | 'expired';

export class ChatAnswersError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export interface ChatAnswersOptions {
  store: StateStore;
  workspace: string;
  now?: () => number;
  log?: (s: string) => void;
}

/** A card waits this long for a click; then the chat drafts again. */
export const ANSWER_CARD_TTL_MS = 24 * 3_600_000;
/** One answer at most, all answers of a card together at most (as the task page). */
export const ANSWER_MAX = 2000;
export const ANSWERS_MAX = 4000;
/** Tasks named in the tool's description. */
const LISTED = 5;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export class ChatAnswers {
  private readonly redact = makeRedactor();
  private readonly now: () => number;
  constructor(private readonly o: ChatAnswersOptions) { this.now = o.now ?? Date.now; }

  private rows(kinds: string[], task?: string): AuditRow[] {
    return this.o.store.auditOf(kinds, task ? { task } : {}).filter((r) => sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace));
  }

  /** The tasks of this profile that wait for an answer now, newest question first. */
  waiting(): TaskQuestions[] {
    const out: TaskQuestions[] = [];
    for (const t of this.o.store.listTasks({ workspace: this.o.workspace })) {
      if (t.state === 'Done' || t.state === 'Failed') continue;
      const q = questionsNow(this.o.store, this.o.workspace, t.key);
      if (q) out.push(q);
    }
    return out.sort((a, b) => b.at - a.at);
  }

  // ---------------------------------------------------------------- drafting (the model)

  /** answer_task_question for one answer: offered to a person while a task waits for an answer (or in a task's chat). */
  tools(a: { by: string; chat: string; context: string }): AgentTool[] {
    if (!a.chat || !a.by || isSeat(a.by)) return [];
    const own = a.context.startsWith('task:') ? a.context.slice(5) : undefined;
    const ownQ = own ? questionsNow(this.o.store, this.o.workspace, own) : null;
    const all = this.waiting();
    if (!all.length && !ownQ) return [];
    const list = [...(ownQ ? [ownQ] : []), ...all.filter((q) => q.task !== own)].slice(0, LISTED)
      .map((q) => `${q.task}${q.step ? ` (step ${q.step})` : ' (Clarifying)'}: ${q.questions.map((x, i) => `${i + 1}. ${clip(x.text, 160)}`).join(' ')}`);
    const s = (description: string) => ({ type: 'string' as const, description });
    let made = 0;
    return [{
      name: 'answer_task_question',
      description: [
        'Draft the answers to the questions a dop task waits for (a Clarifying task, or a plan step that waits for its requester), as a card the person sends with one click (nothing is sent before that).',
        'Use it when the person asks you to answer them yourself ("answer yourself", "draft the answers", «ответь сам», «ответь за меня»): one answer per question, in their order, complete and specific, from what you know and looked up; "" for one you cannot answer from that (never a guess): the person sees it open and writes it, or lets dop decide it.',
        `Tasks that wait now: ${list.join(' | ')}.`,
        'Then stop and say in one sentence that the draft waits on the card for Send answer. Never say you cannot answer or that the person must paste it.',
      ].join(' '),
      schema: {
        type: 'object',
        properties: {
          task: s(`the task key${own ? ` (default ${own}, this conversation's task)` : ''}`),
          answers: s('a JSON list of strings, one answer per question in their order: ["…", "…"]'),
        },
        required: ['answers'],
        additionalProperties: false,
      },
      run: async (i) => {
        if (++made > 1) return { text: 'refused: one answer card per answer', isError: true };
        try { return { text: this.draft(a.by, a.chat, a.context, i) }; } catch (e) {
          const why = this.redact((e as Error).message);
          this.o.store.audit({ actor: 'chat', kind: 'chat.answer.refused', data: { workspace: this.o.workspace, chat: a.chat, by: a.by, why } });
          return { text: `Not drafted: ${why}. Fix it and call answer_task_question again.`, isError: true };
        }
      },
    }];
  }

  /** Check the model's answers and post the card. Returns what the model is told. */
  draft(by: string, chat: string, context: string, i: Record<string, string>): string {
    const said = String(i.task ?? '').trim() || (context.startsWith('task:') ? context.slice(5) : '');
    if (!said) throw new ChatAnswersError(400, 'task: which task (its key)');
    const t = this.o.store.getTask(said) ?? this.o.store.getTask(said.toUpperCase());
    if (!t || t.workspace !== this.o.workspace) throw new ChatAnswersError(404, `no task ${said} in this profile`);
    const q = questionsNow(this.o.store, this.o.workspace, t.key);
    if (!q) throw new ChatAnswersError(409, `${t.key} is ${t.state}: it asks nothing now`);
    const answers = this.answersOf(i.answers, q.questions.length);
    const id = randomUUID();
    const card: AnswerCard = { id, task: t.key, title: clip(t.title, 200), kind: q.kind, ...(q.ask ? { ask: q.ask } : {}), ...(q.step ? { step: q.step } : {}), asked: q.at, questions: q.questions, answers, requester: by, at: this.now() };
    // a newer draft for the same task replaces the older ones of this conversation
    for (const c of this.cards(chat)) if (c.card.task === t.key && c.state === 'waiting') this.o.store.audit({ task: t.key, actor: 'chat', kind: 'chat.answer.replaced', data: { workspace: this.o.workspace, chat, card: c.card.id, by: card.id } });
    const where = q.step ? `step ${q.step} of ${t.key}` : t.key;
    const lines = q.questions.map((x, n) => `${n + 1}. ${x.text}\n   → ${answers[n] || '(no answer)'}`);
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `Draft answer for ${where} (${t.title}):\n\n${lines.join('\n')}\n\nIt is not sent: check it, then press Send answer on this card. Words in the chat do not send it.`, data: { looks: [], answerDraft: card } });
    this.o.store.audit({ task: t.key, actor: 'chat', kind: 'chat.answer.drafted', data: { workspace: this.o.workspace, chat, card: id, by, kind: q.kind, ...(q.ask ? { ask: q.ask } : {}), ...(q.step ? { step: q.step } : {}), questions: q.questions.length } });
    return `Drafted, not sent: the card with ${answers.filter(Boolean).length} answer(s) for ${where} waits for the person's Send answer. Stop here and say in one sentence that the draft is on the card; you are told when it is sent and the task moves. Do not say you cannot answer.`;
  }

  /** The answers as given (a JSON list, or one text split by its numbers), checked: n of them, secrets masked. */
  private answersOf(raw: unknown, n: number, sending = false): string[] {
    let list: unknown = raw;
    if (typeof raw === 'string') {
      const s = raw.trim();
      const split = (x: string) => partialAnswers(x, n) ?? splitAnswers(x, n);
      try { list = s.startsWith('[') ? JSON.parse(s) : split(s); } catch { list = split(s); }
    }
    if (!Array.isArray(list)) throw new ChatAnswersError(400, 'answers is a list of strings, one per question');
    if (list.length > n) throw new ChatAnswersError(400, `${list.length} answers for ${n} question(s): one per question, in their order`);
    // an answer the model left open ("(no answer)", "?", the draft's placeholder) is an empty field: the person sees it open
    const out = Array.from({ length: n }, (_, k) => { const a = this.redact(String(list[k] ?? '').trim()).replace(/\r/g, ''); return isOpenAnswer(a) ? '' : a; });
    // a draft has at least one answer; the person may send with all of them open (dop decides them: the API checks)
    if (!sending && !out.some(Boolean)) throw new ChatAnswersError(400, 'write at least one answer');
    if (out.some((x) => x.length > ANSWER_MAX)) throw new ChatAnswersError(400, `an answer is at most ${ANSWER_MAX} characters`);
    if (out.join('').length > ANSWERS_MAX) throw new ChatAnswersError(400, `all answers together are at most ${ANSWERS_MAX} characters`);
    return out;
  }

  // ---------------------------------------------------------------- the cards and their state

  /** The answer cards of a conversation, each with its state from the audit and the task. */
  cards(chat: string): { card: AnswerCard; state: AnswerCardState; row?: AuditRow; message: number }[] {
    const mine = this.o.store.chatMessages(this.o.workspace, chat).filter((m) => (m.data as { answerDraft?: AnswerCard } | undefined)?.answerDraft);
    if (!mine.length) return [];
    const rows = this.rows(['chat.answer.sent', 'chat.answer.discarded', 'chat.answer.replaced']).filter((r) => (r.data as { chat?: string }).chat === chat);
    return mine.map((m) => {
      const card = (m.data as { answerDraft: AnswerCard }).answerDraft;
      const last = rows.filter((r) => (r.data as { card?: string }).card === card.id).at(-1);
      if (last) return { card, state: last.kind.slice('chat.answer.'.length) as AnswerCardState, row: last, message: m.id };
      return { card, state: this.open(card) ? (this.now() - card.at > ANSWER_CARD_TTL_MS ? 'expired' : 'waiting') : 'answered', message: m.id };
    });
  }

  /** Is the question the card answers still open? */
  private open(card: AnswerCard): boolean {
    if (card.kind === 'ask') return getAsk(this.o.store, card.ask ?? 0)?.status === 'open';
    return sameQuestion(questionsNow(this.o.store, this.o.workspace, card.task), { kind: card.kind, at: card.asked });
  }

  /** The messages as shown: an answer card says where it is now. */
  decorate(chat: string, messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((m) => m.data?.answerDraft)) return messages;
    const st = new Map(this.cards(chat).map((c) => [c.card.id, c]));
    return messages.map((m) => {
      const c = (m.data as { answerDraft?: AnswerCard } | undefined)?.answerDraft;
      const s = c ? st.get(c.id) : undefined;
      if (!c || !s) return m;
      const d = (s.row?.data ?? {}) as { via?: string; answers?: string[] };
      return { ...m, data: { ...m.data, answerNow: { state: s.state, ...(s.row ? { by: s.row.actor, at: s.row.at } : {}), ...(d.via ? { via: d.via } : {}), ...(d.answers ? { answers: d.answers } : {}) } } };
    });
  }

  private find(chat: string, id: string) {
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    if (!msgs.length) throw new ChatAnswersError(404, 'no such chat');
    const hit = this.cards(chat).find((c) => c.card.id === id);
    if (!hit) throw new ChatAnswersError(404, 'no such answer draft');
    return { owner: msgs[0]!.by, hit };
  }

  /** The person's newest draft for a task that can still be sent (the task page fills its answer box with it). */
  latest(by: string, task: string): { chat: string; card: AnswerCard } | null {
    const rows = this.rows(['chat.answer.drafted'], task).filter((r) => (r.data as { by?: string }).by === by).reverse();
    for (const r of rows) {
      const d = r.data as { chat: string; card: string };
      if (this.o.store.chatMessages(this.o.workspace, d.chat)[0]?.by !== by) continue;
      const c = this.cards(d.chat).find((x) => x.card.id === d.card);
      if (c && c.state === 'waiting') return { chat: d.chat, card: c.card };
    }
    return null;
  }

  // ---------------------------------------------------------------- the person's click

  /**
   * Send (the person whose conversation it is, signed in: the API checks it): `apply` answers through the API's one
   * answer path, with the answers as the person left them on the card.
   */
  async send(by: string, roles: string[], chat: string, id: string, edited: unknown, apply: (card: AnswerCard, answers: string[]) => Promise<void>): Promise<{ id: string; state: 'sent'; task: string }> {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatAnswersError(403, `${by} may not send it: a person only`);
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatAnswersError(403, 'only the person whose conversation it is sends it');
    if (hit.state !== 'waiting') throw new ChatAnswersError(409, hit.state === 'answered' ? `${hit.card.task} asks something else now, or it was answered already: draft again` : `this draft is ${hit.state} already`);
    const card = hit.card;
    const answers = edited === undefined ? card.answers : this.answersOf(edited, card.questions.length, true);
    await apply(card, answers);
    this.sent(by, chat, card, answers, 'chat');
    return { id, state: 'sent', task: card.task };
  }

  private sent(by: string, chat: string, card: AnswerCard, answers: string[], via: string): void {
    const { store, workspace } = this.o;
    const edited = answers.some((x, i) => x !== card.answers[i]);
    store.audit({ task: card.task, actor: by, kind: 'chat.answer.sent', data: { workspace, chat, card: card.id, by, via, edited, ...(card.step ? { step: card.step } : {}), ...(card.ask ? { ask: card.ask } : {}), ...(edited ? { answers } : {}) } });
    store.addChatMessage({ workspace, chat, by: store.chatMessages(workspace, chat)[0]?.by ?? by, role: 'agent', text: `${by} sent the answer${via === 'task page' ? ' from the task page' : ''} to ${card.step ? `step ${card.step} of ${card.task}` : card.task}${edited ? ' (edited)' : ''}: dop goes on. I say here when it moves.`, data: { looks: [], answerDone: card.id } });
    this.o.log?.(`chat answers: ${card.id} sent by ${by} (${via})`);
  }

  /** The task page sent the answers of a draft it was filled with: the card says sent (from the task page). */
  sentElsewhere(by: string, task: string, id: string): boolean {
    const r = this.rows(['chat.answer.drafted'], task).find((x) => (x.data as { card?: string }).card === id && (x.data as { by?: string }).by === by);
    if (!r) return false;
    const chat = (r.data as { chat: string }).chat;
    const c = this.cards(chat).find((x) => x.card.id === id);
    if (!c || (c.state !== 'waiting' && c.state !== 'answered')) return false;
    this.sent(by, chat, c.card, c.card.answers, 'task page');
    return true;
  }

  discard(by: string, roles: string[], chat: string, id: string): { id: string; state: 'discarded' } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatAnswersError(403, `${by} may not discard it: a person only`);
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatAnswersError(403, 'only the person whose conversation it is discards it');
    if (hit.state !== 'waiting' && hit.state !== 'answered' && hit.state !== 'expired') throw new ChatAnswersError(409, `this draft is ${hit.state} already`);
    this.o.store.audit({ task: hit.card.task, actor: by, kind: 'chat.answer.discarded', data: { workspace: this.o.workspace, chat, card: id, by } });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `${by} discarded the draft: nothing was sent to ${hit.card.task}.`, data: { looks: [], answerDone: id } });
    return { id, state: 'discarded' };
  }

  // ---------------------------------------------------------------- when the task moves

  /**
   * A sent answer whose task moved on (its step runs again or ended, the task left Clarifying): the conversation says
   * so once. Called when the conversation is read and once a minute (the daemon). True when it wrote something.
   */
  follow(only?: string): boolean {
    const { store, workspace } = this.o;
    const moved = new Set(this.rows(['chat.answer.moved']).map((r) => (r.data as { card?: string }).card));
    let wrote = false;
    for (const r of this.rows(['chat.answer.sent'])) {
      const d = r.data as { chat: string; card: string; step?: string; ask?: number };
      if (moved.has(d.card) || (only && d.chat !== only) || !r.task) continue;
      const t = store.getTask(r.task);
      if (!t || t.workspace !== workspace) continue;
      let said: string | undefined;
      if (d.step) {
        const plan = store.getPlan(t.key);
        const rec = plan ? store.getSteps(t.key, plan.version).find((s) => s.step === d.step) : undefined;
        const st = rec?.state;
        if (st && st !== 'waiting') said = st === 'running' ? `${t.key}: step ${d.step} runs again with the answer.` : st === 'done' ? `${t.key}: step ${d.step} is done${this.next(t.key, d.step)}.` : `${t.key}: step ${d.step} is ${st} now (the task is ${t.state}).`;
        else if (!st && t.state !== 'Executing') said = `${t.key} is ${t.state} now.`;
        else if (st === 'waiting') {
          const q = questionsNow(store, workspace, t.key);
          if (q && q.kind === 'ask' && q.ask !== d.ask) said = `${t.key}: step ${d.step} read the answer and asks something new.`;
        }
      } else if (t.state !== 'Clarifying' && t.state !== 'Waiting') said = `${t.key} went on with the answer: it is ${t.state} now.`;
      if (!said) continue;
      store.audit({ task: t.key, actor: 'chat', kind: 'chat.answer.moved', data: { workspace, chat: d.chat, card: d.card, state: t.state } });
      store.addChatMessage({ workspace, chat: d.chat, by: store.chatMessages(workspace, d.chat)[0]?.by ?? r.actor, role: 'agent', text: said, data: { looks: [], answerMoved: d.card, task: t.key } });
      moved.add(d.card);
      wrote = true;
    }
    return wrote;
  }

  /** ", next: <step> (<state>)" after a done step, or nothing. */
  private next(key: string, step: string): string {
    const plan = this.o.store.getPlan(key);
    if (!plan) return '';
    const i = plan.steps.findIndex((s) => s.id === step);
    const n = plan.steps[i + 1];
    if (!n) return '';
    const st = this.o.store.getSteps(key, plan.version).find((s) => s.step === n.id)?.state ?? 'pending';
    return `; next: ${n.id} (${st})`;
  }

  tick(): boolean { return this.follow(); }
}
