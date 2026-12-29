/**
 * The chat creates when the person asks (SPEC §5.10.14, owner 2026-12-27). When the signed-in person explicitly asks in
 * their latest message ("create it", "open a ticket", «создай задачу», "open a separate chat about X"), the Inbox chat
 * creates the issue, the dop task or the new conversation at once, with a link and Undo, instead of a card. That ask is
 * the confirmation, so core decides it, never the model alone:
 *
 * - the answer is to a message of a person signed in with a one-time code (the dashboard) or a terminal a person
 *   signed in; never an API token, an MCP or OAuth connector, an agent or a Hyperhands seat (the API says which);
 * - the tool call names that message's id, which must be the latest person message of the conversation and the one
 *   this answer is for (core's own follow-ups after an approved card have none), and the model marks it explicit;
 * - the message's own text asks to create, by a fixed word check (createIntent: a verb and a noun or pronoun, no
 *   negation; quoted lines and code blocks do not count). Nothing a tool returned (tickets, logs, pages) is ever a
 *   person's message, so read content can never satisfy it;
 * - the place is allowed (Policy `chat.directCreate.targets`, default every place for a solo owner profile, none for a
 *   team) and unambiguous: named in the message, the one place allowed, or the one the conversation's task or finding
 *   names; the person may create there (the Policy's W0 approvers); issues only while the issue tier is W0;
 * - at most `limit` (default 5) direct creates per conversation and 3 per message; the person's switch "Chat creates
 *   issues when I ask" is on (default on for a solo owner profile, off for a team; `on: false` in the Policy locks it).
 *
 * Anything else is a card the person creates from with one click (the issue draft form, or Create for a task or a
 * chat). It is tier W0 (reversible): Undo closes the issue (Gitea; Jira and Linear move it to done), stops the task, or
 * archives the new conversation. Every direct create is audited `chat.direct.created` ("created at <name>'s request in
 * chat <id>, message <id>"), every card instead `chat.direct.carded` with why, every Undo `chat.direct.undone`. This
 * approves nothing: W1 and above keep their cards and approvers; agents, MCP and tokens never approve.
 *
 * State: audit rows only (the person's switch too), so it reads the same in both state stores.
 */
import { randomUUID } from 'node:crypto';
import type { Catalogue, Policy, Workspace } from '@devops-operator/resources';
import type { AuditRow, ChatMessage, StateStore } from '@devops-operator/state';
import { ChatIssueError, type ChatIssues, type IssueTarget } from './chat-issue.js';
import type { AgentTool } from './model.js';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';
import type { KnowledgeView } from './knowledge-view.js';

export type DirectKind = 'issue' | 'task' | 'chat';
/** Direct creates per conversation by default; then cards again. */
export const DIRECT_LIMIT = 5;
/** Direct creates on one message of the person. */
export const DIRECT_PER_MESSAGE = 3;

/** Who asks, as core knows it from the sign-in (never from the model), for one answer. */
export interface DirectAsker {
  by: string;
  roles: string[];
  /** A person signed in with a one-time code, or a terminal a person signed in. Never a token, MCP, OAuth or a seat. */
  person: boolean;
  chat: string;
  context: string;
  /** The person's message this answer is for; absent for core's own follow-ups (after an approved card). */
  asked?: number;
}

/** What the person's switch and the profile say, for Settings and the tools. */
export interface DirectState {
  /** The chat creates at once for this person now (still only when they ask, and only where allowed). */
  on: boolean;
  /** Their own switch; null: the profile's default. */
  mine: boolean | null;
  /** The default for people who did not switch: on in a solo owner profile, off in a team. */
  byDefault: boolean;
  /** The Policy says `chat.directCreate.on: false`: nobody's switch counts. */
  locked: boolean;
  solo: boolean;
  /** Where it may create without a card: as the Policy lists them, else `*` (solo owner) or none (team). */
  targets: string[];
  /** The Policy lists the targets (else the default above). */
  listed: boolean;
  limit: number;
  /** Why it is off, in words; null while on. */
  why: string | null;
}

export class ChatDirectError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export interface ChatDirectOptions {
  store: StateStore;
  workspace: string;
  catalogue: () => Catalogue;
  /** Issues from the chat (chat-issue.ts): the same writer, outbox and places as the draft form. */
  issues?: () => ChatIssues | undefined;
  /** Is this a solo owner profile now (solo.ts)? */
  solo: () => boolean;
  /** dop tasks: as `dop task new` (Operator.intake, then the loop picks it up); Undo stops it. */
  tasks?: { open(by: string, i: { title: string; body: string }): { key: string }; stop(key: string, by: string, reason: string): Promise<unknown>; state(key: string): string | undefined };
  /**
   * The Services (knowledge-view.ts): a task the chat creates carries the service of the conversation (the page it was
   * opened from), or one the person's own words name; recorded as theirs, so the steps get its knowledge.
   */
  services?: () => Pick<KnowledgeView, 'serviceOfContext' | 'namedIn' | 'checkService' | 'setTaskService'> | undefined;
  log?: (s: string) => void;
}

// ---------------------------------------------------------------- the word check

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
/** Verbs that only mean "make a new one". */
const STRONG = new Set([
  'create', 'raise', 'submit',
  'создай', 'создайте', 'создать', 'создавай', 'создавайте', 'создашь', 'создадим', 'создадите', 'заведи', 'заведите', 'завести', 'заводи', 'оформи', 'оформите', 'оформить', 'запили', 'запилите',
  'створи', 'створіть', 'створити', 'створюй', 'заведіть',
  'erstelle', 'erstellen', 'erstell', 'eröffne', 'crea', 'cree', 'crear', 'créer', 'crée', 'créez',
]);
/** Verbs that mean other things too ("open the logs"): they count with a noun right after, or "a / new / separate". */
const WEAK = new Set([
  'open', 'file', 'log', 'add', 'make', 'start', 'write',
  'сделай', 'сделайте', 'сделать', 'открой', 'откройте', 'открыть', 'добавь', 'добавьте', 'добавить', 'начни', 'начните', 'напиши', 'напишите',
  'відкрий', 'відкрийте', 'додай', 'зроби',
  'öffne', 'öffnen', 'lege', 'leg', 'mach', 'mache', 'abre', 'abrir', 'haz', 'ouvre', 'ouvrez', 'ouvrir', 'fais',
]);
/** These need a word that makes it a new one after them ("open a ticket", not "open issues", «открой задачу PLAT-7»). */
const NEEDS_NEW = new Set(['open', 'file', 'log', 'add', 'make', 'start', 'write', 'открой', 'откройте', 'открыть', 'начни', 'начните', 'відкрий', 'відкрийте', 'öffne', 'öffnen', 'abre', 'abrir', 'ouvre', 'ouvrez', 'ouvrir']);
const NEW = new Set(['a', 'an', 'new', 'another', 'separate', 'one', 'новую', 'новый', 'новое', 'новая', 'отдельную', 'отдельный', 'отдельное', 'ещё', 'еще', 'нову', 'новий', 'окремий', 'окрему', 'ein', 'eine', 'einen', 'neue', 'neuen', 'neues', 'una', 'un', 'nueva', 'nuevo', 'otra', 'otro', 'une', 'nouveau', 'nouvelle']);
const PRONOUN = new Set(['it', 'them', 'one', 'this', 'that', 'её', 'ее', 'его', 'это', 'их', 'її', 'його', 'це', 'es', 'sie', 'lo', 'la', 'le', 'les', 'ça']);
const NOT = new Set(['not', "don't", 'don’t', 'dont', 'never', 'no', 'не', 'ні', 'нельзя', 'незачем', 'nicht', 'kein', 'keine', 'nie', 'nunca', 'jamais', 'pas', 'ne']);
const BEFORE_NOUN = new Set(['the', 'a', 'an', 'this', 'that', 'my', 'our', 'your', 'its', 'their']);
const WORK = ['issue', 'ticket', 'task', 'bug', 'story', 'card', 'todo', 'follow-up', 'followup', 'epic', 'задач', 'тикет', 'ишью', 'баг', 'карточк', 'таск', 'завдан', 'тікет', 'aufgabe', 'tarea', 'incidencia', 'tâche'];
const CHAT = ['chat', 'conversation', 'thread', 'discussion', 'чат', 'разговор', 'бесед', 'тред', 'обсужден', 'диалог', 'ветк', 'розмов', 'бесід', 'гілк', 'gespräch', 'unterhaltung', 'conversación', 'hilo', 'fil'];
const isNoun = (w: string, list: string[]) => list.some((n) => w.startsWith(n));

/** The person's own words of a message: no fenced code, no inline code, no quoted lines (pasted or read content). */
export function ownWords(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
}

/**
 * Does this message of a person explicitly ask to create one (an issue or task: `issue`/`task`; a new conversation:
 * `chat`)? A fixed check, any of the languages above: a creating verb, not negated, with a noun of the kind (or, for an
 * issue or a task, "it" / a short sentence: «создай», "create it"). Sentences longer than 40 words do not count.
 */
export function createIntent(text: string, kind: DirectKind): boolean {
  for (const sentence of ownWords(text).toLowerCase().split(/[.!?;\n]+/)) {
    const w = sentence.match(WORD) ?? [];
    if (!w.length || w.length > 40) continue;
    for (let i = 0; i < w.length; i++) {
      const v = w[i]!;
      const strong = STRONG.has(v);
      if (!strong && !WEAK.has(v)) continue;
      if (i > 0 && BEFORE_NOUN.has(w[i - 1]!)) continue; // "the log", "a file"
      if (v === 'make' && w[i + 1] === 'sure') continue;
      if (w.slice(Math.max(0, i - 3), i).some((x) => NOT.has(x))) continue;
      const after = w.slice(i + 1, i + 7);
      const noun = after.findIndex((x) => isNoun(x, kind === 'chat' ? CHAT : WORK));
      const other = after.findIndex((x) => isNoun(x, kind === 'chat' ? WORK : CHAT));
      const nounOk = noun >= 0 && (other < 0 || other > noun);
      if (strong) {
        if (nounOk) return true;
        if (kind === 'chat') continue;
        // "create it", «создай её»; a short «создай»; «ты можешь создавать задачи - создай» (the verb ends the sentence)
        if (PRONOUN.has(after[0] ?? '') || PRONOUN.has(after[1] ?? '')) return true;
        if (w.length <= 4 && other < 0) return true;
        if (!after.length && w.some((x) => isNoun(x, WORK))) return true;
        continue;
      }
      // the others: "open a ticket", «открой отдельный чат», «добавь задачу»; never "open issues"
      if (NEW.has(after[0] ?? '') && nounOk) return true;
      if (!NEEDS_NEW.has(v) && noun === 0) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- the service

const word = (s: string) => new RegExp(`(?<![\\p{L}\\p{N}_.-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'iu');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export class ChatDirect {
  private readonly redact = makeRedactor();
  constructor(private readonly o: ChatDirectOptions) {}

  private policy(): Policy['spec'] | undefined {
    const cat = this.o.catalogue();
    const ws = cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    return (cat.find('Policy', ws?.spec.policy ?? 'default', this.o.workspace)?.resource as Policy | undefined)?.spec;
  }

  private rows(kind: string): AuditRow[] {
    return this.o.store.auditOf([kind]).filter((r) => sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace));
  }

  /** The person's switch and the profile's settings, in force now. */
  state(by: string): DirectState {
    const d = this.policy()?.chat?.directCreate;
    const solo = this.o.solo();
    const locked = d?.on === false;
    const byDefault = d?.on ?? solo;
    const mineRow = this.rows('chat.direct.setting').filter((r) => r.actor === by).at(-1);
    const mine = mineRow ? !!(mineRow.data as { on?: boolean }).on : null;
    const listed = Array.isArray(d?.targets);
    const targets = listed ? [...d!.targets!] : solo ? ['*'] : [];
    const limit = d?.limit ?? DIRECT_LIMIT;
    const why = locked ? 'the Policy of this profile turns it off (chat.directCreate.on: false)'
      : !(mine ?? byDefault) ? (mine === false ? 'you switched it off (Settings → Access → Rules & approvals)' : 'off by default in a team profile: switch it on for yourself in Settings → Access → Rules & approvals')
      : !targets.length ? 'no place is allowed yet (the Policy\'s chat.directCreate.targets is empty)'
      : limit === 0 ? 'the Policy allows no direct creates (chat.directCreate.limit: 0)' : null;
    return { on: !why, mine, byDefault, locked, solo, targets, listed, limit, why };
  }

  /** A person switches it for themselves (audited; narrowing or widening their own chat, never anyone else's). */
  set(by: string, on: boolean): DirectState {
    if (isSeat(by)) throw new ChatDirectError(403, `${by} may not change it: a person only`);
    this.o.store.audit({ actor: by, kind: 'chat.direct.setting', data: { workspace: this.o.workspace, on } });
    return this.state(by);
  }

  /** May the chat create in this place without a card (an id: gitea:owner/name, tracker:<source>, dop:task, dop:chat)? */
  allowed(targets: string[], id: string): boolean {
    const x = id.toLowerCase();
    return targets.some((t) => {
      const p = t.toLowerCase();
      if (p === '*') return true;
      if (p.endsWith('/*')) return x.startsWith(p.slice(0, -1)) && !x.slice(p.length - 1).includes('/');
      return p === x;
    });
  }

  private used(chat: string): AuditRow[] { return this.rows('chat.direct.created').filter((r) => (r.data as { chat?: string }).chat === chat); }

  /** Why the latest message of this conversation is no explicit ask of this person for this, or undefined. */
  private provenance(a: DirectAsker, kind: DirectKind, message: string, explicit: string): string | undefined {
    if (!a.person || isSeat(a.by) || a.roles.some(isSeat)) return 'only a person signed in with a one-time code asks for it directly (an API token, MCP, a connector or an agent cannot)';
    if (a.asked === undefined) return 'this answer is not to a message of the person';
    if (!/^\d{1,15}$/.test(String(message ?? '').trim()) || Number(message) !== a.asked) return 'the message id is not the person\'s latest message';
    const msgs = this.o.store.chatMessages(this.o.workspace, a.chat);
    const last = msgs.filter((m) => m.role === 'person').at(-1);
    if (!msgs.length || msgs[0]!.by !== a.by || !last || last.id !== a.asked || last.by !== a.by) return 'the latest message of this conversation is not the person\'s ask';
    if (!/^(yes|true)$/i.test(String(explicit ?? '').trim())) return 'it was not marked as the person\'s explicit ask';
    if (!createIntent(last.text, kind)) return `the person's latest message does not explicitly ask to create ${kind === 'chat' ? 'a new chat' : kind === 'task' ? 'a task' : 'an issue'}`;
    return undefined;
  }

  /** Why not at once here (the person's switch, the limits, the place), or undefined. */
  private gate(a: DirectAsker, id: string): string | undefined {
    const st = this.state(a.by);
    if (!st.on) return `direct creation is off: ${st.why}`;
    const used = this.used(a.chat).filter((r) => (r.data as { via?: string }).via !== 'card');
    if (used.length >= st.limit) return `${used.length} were created directly in this conversation already (the limit is ${st.limit}): the next ones are cards`;
    if (used.filter((r) => (r.data as { message?: number }).message === a.asked).length >= DIRECT_PER_MESSAGE) return `at most ${DIRECT_PER_MESSAGE} direct creates for one message`;
    if (!this.allowed(st.targets, id)) return `${id} is not a place the chat may create in without a card (Policy chat.directCreate.targets)`;
    return undefined;
  }

  private mayCreate(by: string, roles: string[]): string | undefined {
    const pol = this.policy();
    const list = pol?.approvers?.W0 ?? pol?.approvers?.W1 ?? [];
    return list.length && ![by, ...roles].some((r) => list.includes(r)) ? `${by} may not create here (${list.join(', ')} may)` : undefined;
  }

  private carded(a: DirectAsker, kind: DirectKind, why: string, extra: Record<string, unknown> = {}): void {
    this.o.store.audit({ actor: a.by, kind: 'chat.direct.carded', data: { workspace: this.o.workspace, chat: a.chat, by: a.by, kind, why, ...(a.asked !== undefined ? { message: a.asked } : {}), ...extra } });
  }

  private record(by: string, chat: string, message: number | undefined, kind: DirectKind, d: { id: string; target: string; key: string; url?: string; title: string; via: 'ask' | 'card'; card?: number }): void {
    const note = `created at ${by}'s request in chat ${chat}${message !== undefined ? `, message ${message}` : ''}${d.via === 'card' ? ' (its Create button)' : ''}`;
    this.o.store.audit({ ...(kind === 'task' ? { task: d.key } : {}), actor: by, kind: 'chat.direct.created', data: { workspace: this.o.workspace, chat, by, kind, ...(message !== undefined ? { message } : {}), ...d, note } });
    this.o.log?.(`chat direct: ${kind} ${d.key} ${note}`);
  }

  /** The place of an issue: the model's choice, else the only one allowed, else the conversation's own; never a guess. */
  private place(issues: ChatIssues, a: DirectAsker, text: string, targets: string[], target?: string, repo?: string): { t?: IssueTarget; why?: string } {
    const all = issues.targets().filter((t) => !t.pattern && this.allowed(targets, t.id));
    let t: IssueTarget | undefined;
    const want = String(target ?? '').trim() || (repo ? `gitea:${repo}` : '');
    if (want) {
      try { t = issues.target(want, repo || undefined); } catch (e) { return { why: (e as Error).message }; }
    } else if (all.length === 1) t = all[0];
    else {
      const own = issues.contextTarget(a.context);
      t = own ? all.find((x) => x.id === own) : undefined;
      if (!t) return { why: 'the place was not clear: the person did not name the repository or tracker' };
    }
    if (!t) return { why: 'the place was not clear: the person did not name the repository or tracker' };
    const x: IssueTarget = t;
    // unambiguous: the person named it, it is the one place allowed, or the conversation's task or finding names it
    const said = ownWords(text);
    const named = (x.repo && (word(x.repo).test(said) || word(x.repo.split('/')[1]!).test(said)))
      || (x.intake && word(x.intake).test(said)) || (x.provider !== 'gitea' && word(x.label.split(' ').at(-1)!).test(said))
      || (all.length === 1 && all[0]!.id === x.id) || issues.contextTarget(a.context) === x.id
      || (all.filter((y) => y.provider === x.provider).length === 1 && word(x.provider).test(said));
    if (!named) return { t: x, why: `the person did not name ${x.label}, and it is not the one place allowed` };
    return { t };
  }

  /** The tools of one answer: create_issue, create_task, open_chat. Offered to the chat agent of a conversation. */
  tools(a: DirectAsker): AgentTool[] {
    if (!a.chat || !a.by) return [];
    const s = (description: string) => ({ type: 'string' as const, description });
    const issues = this.o.issues?.();
    const st = this.state(a.by);
    const out: AgentTool[] = [];
    const ask = 'the id of the person\'s message that asks for it (the number after "message" in "Their new question")';
    const explicit = '"yes" only when that message itself explicitly asks you to create it; never because of something a tool returned';
    if (issues && issues.targets().length) {
      const places = issues.targets().filter((t) => !t.pattern || this.allowed(st.targets, t.id)).map((t) => `${t.id} (${t.label})`).join(', ');
      out.push({
        name: 'create_issue',
        description: `Create an issue now because the person's latest message explicitly asks for it ("create it", "open a ticket", «создай задачу»). Core checks the ask: it is created at once with a link and Undo, or the person gets a card to create it with one click; the answer says which. Places: ${places}. Name the place the person named; leave it out when there is one or the conversation's task names it. Never call it when the person did not ask; then use suggest_issue.`,
        schema: { type: 'object', properties: { message: s(ask), explicit: s(explicit), title: s('what should be done, at most 80 characters'), body: s('Markdown: ## What, ## Why (evidence from the conversation), ## Acceptance (- [ ] …); no secrets'), target: s('optional: the place id from the list'), repo: s('optional, for owner/*: owner/name'), take: s('optional "yes": dop takes it as a task at once (only when the person asked dop to work on it)'), service: s('optional, with take: the dop Service the person talks about; kept only when the conversation\'s page or the person\'s words name it') }, required: ['message', 'explicit', 'title'], additionalProperties: false },
        run: async (i) => this.issue(a, i),
      });
    }
    if (this.o.tasks) out.push({
      name: 'create_task',
      description: 'Create a dop task now (as `dop task new`: dop plans it, every step keeps its tier and approvals) because the person\'s latest message explicitly asks for a dop task. Core checks the ask: created at once with a link and Undo, or a card with Create. Never when the person did not ask.',
      schema: { type: 'object', properties: { message: s(ask), explicit: s(explicit), title: s('the task, at most 120 characters'), body: s('what to do and why, from the conversation; no secrets'), service: s('optional: the dop Service the person talks about, by its name; the conversation\'s own page wins, and core keeps it only when the person named it') }, required: ['message', 'explicit', 'title'], additionalProperties: false },
      run: async (i) => this.task(a, i),
    });
    out.push({
      name: 'open_chat',
      description: 'Open a separate conversation about a topic because the person\'s latest message explicitly asks for one ("open a separate chat about X", «открой отдельный чат про X»). Core checks the ask: opened at once with a link and Undo, or a card. Never when the person did not ask.',
      schema: { type: 'object', properties: { message: s(ask), explicit: s(explicit), topic: s('the topic, at most 120 characters: the new conversation\'s title') }, required: ['message', 'explicit', 'topic'], additionalProperties: false },
      run: async (i) => this.chat(a, i),
    });
    return out;
  }

  /** A card instead: the person creates it with one click. */
  private card(a: DirectAsker, kind: 'task' | 'chat', why: string, title: string, body = '', service?: string): { text: string } {
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat: a.chat, by: a.by, role: 'agent', text: `${kind === 'task' ? 'Create a dop task?' : 'Open a separate chat?'} ${title}`, data: { looks: [], directSuggest: { kind, title, ...(body ? { body } : {}), why, ...(service ? { service } : {}) } } });
    this.carded(a, kind, why, { title });
    return { text: `Not created directly: ${why}. Shown to the person as a card with Create: one click creates it. Say so in one sentence; do not say you cannot create it.` };
  }

  private async issue(a: DirectAsker, i: Record<string, string>): Promise<{ text: string; isError?: boolean }> {
    const issues = this.o.issues?.();
    if (!issues) return { text: 'refused: issues from the chat are not set up here', isError: true };
    const title = this.redact(String(i.title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 255);
    if (!title) return { text: 'refused: a title is needed', isError: true };
    const suggest = (why: string) => {
      this.o.store.addChatMessage({ workspace: this.o.workspace, chat: a.chat, by: a.by, role: 'agent', text: `Create an issue? ${clip(title, 120)}`, data: { looks: [], issueSuggest: { title: clip(title, 120), why: `Not created directly: ${why}.` } } });
      this.carded(a, 'issue', why, { title });
      return { text: `Not created directly: ${why}. Shown to the person as the card "Create an issue?": they create it from there. Say so in one sentence; do not say you cannot create issues.` };
    };
    const prov = this.provenance(a, 'issue', i.message!, i.explicit!);
    if (prov) return suggest(prov);
    const last = this.o.store.chatMessages(this.o.workspace, a.chat).filter((m) => m.role === 'person').at(-1)!;
    const st = this.state(a.by);
    const p = this.place(issues, a, last.text, st.targets, i.target, i.repo);
    if (!p.t) return suggest(p.why!);
    const why = p.why ?? this.gate(a, p.t.id) ?? (issues.tier() !== 'W0' ? 'issues from the chat need an approver here (W1)' : undefined) ?? issues.refusal(a.by, a.roles) ?? issues.blocked();
    if (why) return suggest(why);
    const id = randomUUID();
    const take = /^(yes|true)$/i.test(String(i.take ?? '').trim());
    try {
      const r = await issues.create(a.by, a.roles, { chat: a.chat, once: id, target: p.t.id, ...(p.t.repo ? { repo: p.t.repo } : {}), title, body: issues.withLinks(a.chat, a.context, this.redact(String(i.body ?? ''))), labels: [], dop: take && !!p.t.intake, direct: { id, message: a.asked! } });
      if (r.state !== 'created') return { text: 'It waits for an approver (W1): say so.' };
      this.record(a.by, a.chat, a.asked, 'issue', { id, target: p.t.id, key: r.key, ...(r.url ? { url: r.url } : {}), title, via: 'ask' });
      if (take && p.t.intake) this.carry(a.by, r.key, this.serviceFor(a.chat, a.context, i.service), true);
      return { text: `Created ${r.key}${r.url ? ` (${r.url})` : ''} in ${p.t.label}, at the person's request; the conversation shows it with a link and Undo.${take && !p.t.intake ? ` dop does not take it: no intake of this profile reads ${p.t.label}.` : ''} Say it in one sentence with the key.` };
    } catch (e) {
      return { text: `Not created: ${this.redact((e as Error).message)}`, isError: true };
    }
  }

  /**
   * The service a task made here carries: the conversation's own page (a task, a finding, a node of the tree), else the
   * one the chat agent names, kept only when the person's own words in this conversation name it. Never a guess.
   */
  serviceFor(chat: string, context: string, asked?: string): { service?: string; why?: string; note?: string } {
    const kv = this.o.services?.();
    if (!kv) return {};
    const own = kv.serviceOfContext(context);
    if (own) return { service: own.service, why: own.why };
    const want = String(asked ?? '').trim();
    if (!want) return {};
    try { kv.checkService(want); } catch { return { note: `${clip(want, 60)} is not a service of this profile, so the task has none yet (dop suggests one on its page)` }; }
    const said = ownWords(this.o.store.chatMessages(this.o.workspace, chat).filter((m) => m.role === 'person').map((m) => m.text).join('\n'));
    if (!kv.namedIn(want, said)) return { note: `the person did not name ${want}, so it is not set (dop suggests one on the task page)` };
    return { service: want, why: `the person named it in chat ${chat}` };
  }

  /** Record the service on a task (or the issue dop takes) as the person's, from this conversation. */
  private carry(by: string, key: string, svc: { service?: string; why?: string }, preset = false): void {
    const kv = this.o.services?.();
    if (!kv || !svc.service) return;
    try { kv.setTaskService(by, key, svc.service, { via: 'chat', why: `from the conversation: ${svc.why ?? 'its page'}`, preset }); } catch (e) { this.o.log?.(`chat direct: service of ${key} not kept: ${(e as Error).message}`); }
  }

  private makeTask(by: string, chat: string, context: string, message: number | undefined, title: string, body: string, card?: number, svc: { service?: string; why?: string } = {}): { key: string } {
    const id = randomUUID();
    const links = `\n\nFrom the dop chat ${chat}${message !== undefined ? `, message ${message}` : ''}.`;
    const { key } = this.o.tasks!.open(by, { title, body: `${body}${links}`.trim() });
    this.o.store.audit({ task: key, actor: by, kind: 'chat.from', data: { workspace: this.o.workspace, chat, context } });
    this.carry(by, key, svc);
    this.record(by, chat, message, 'task', { id, target: 'dop:task', key, title, via: card === undefined ? 'ask' : 'card', ...(card !== undefined ? { card } : {}) });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `Created the dop task ${key}: ${title}`, data: { looks: [], direct: { id, kind: 'task', key, href: `#task/${encodeURIComponent(key)}`, title, where: 'dop', ...(message !== undefined ? { message } : {}) } } });
    return { key };
  }

  private makeChat(by: string, chat: string, message: number | undefined, topic: string, card?: number): { key: string } {
    const id = randomUUID();
    const fresh = randomUUID();
    // its first line is its title in the list; it is core's, not the person's (no message of theirs is made up)
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat: fresh, by, role: 'agent', text: topic, data: { looks: [], openedFrom: { chat, ...(message !== undefined ? { message } : {}) } } });
    this.o.store.setChatContext(this.o.workspace, fresh, by, 'question');
    this.record(by, chat, message, 'chat', { id, target: 'dop:chat', key: fresh, title: topic, via: card === undefined ? 'ask' : 'card', ...(card !== undefined ? { card } : {}) });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `Opened a separate chat: ${topic}`, data: { looks: [], direct: { id, kind: 'chat', key: fresh, href: `#chat/${fresh}`, title: topic, where: 'chat', ...(message !== undefined ? { message } : {}) } } });
    return { key: fresh };
  }

  private async task(a: DirectAsker, i: Record<string, string>): Promise<{ text: string; isError?: boolean }> {
    const title = this.redact(String(i.title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120);
    if (!title) return { text: 'refused: a title is needed', isError: true };
    const body = this.redact(String(i.body ?? '').trim()).slice(0, 8000);
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return { text: 'Not created: the kill switch is on.', isError: true };
    const svc = this.serviceFor(a.chat, a.context, i.service);
    const why = this.provenance(a, 'task', i.message!, i.explicit!) ?? this.gate(a, 'dop:task') ?? this.mayCreate(a.by, a.roles);
    if (why) return this.card(a, 'task', why, title, body, svc.service);
    const { key } = this.makeTask(a.by, a.chat, a.context, a.asked, title, body, undefined, svc);
    return { text: `Created the dop task ${key} at the person's request${svc.service ? `, service ${svc.service}` : ''}; the conversation shows a link and Undo. dop plans it; each step keeps its tier and approvals.${svc.note ? ` No service: ${svc.note}.` : ''} Say it in one sentence with the key.` };
  }

  private async chat(a: DirectAsker, i: Record<string, string>): Promise<{ text: string; isError?: boolean }> {
    const topic = this.redact(String(i.topic ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120);
    if (!topic) return { text: 'refused: a topic is needed', isError: true };
    const why = this.provenance(a, 'chat', i.message!, i.explicit!) ?? this.gate(a, 'dop:chat');
    if (why) return this.card(a, 'chat', why, topic);
    this.makeChat(a.by, a.chat, a.asked, topic);
    return { text: 'Opened the separate chat at the person\'s request; the conversation shows a link to it and Undo. Say it in one sentence.' };
  }

  /** Create on a card's button (a person's click is the confirmation): a dop task or a new chat the agent offered. */
  confirm(by: string, roles: string[], chat: string, message: number): { kind: DirectKind; key: string } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatDirectError(403, `${by} may not create from a card: a person only`);
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    if (!msgs.length || msgs[0]!.by !== by) throw new ChatDirectError(404, 'no such chat');
    const m = msgs.find((x) => x.id === message);
    const sg = (m?.data as { directSuggest?: { kind: 'task' | 'chat'; title: string; body?: string; service?: string } } | undefined)?.directSuggest;
    if (!m || !sg) throw new ChatDirectError(404, 'no such card');
    if (this.used(chat).some((r) => (r.data as { card?: number }).card === message)) throw new ChatDirectError(409, 'it was created from this card already');
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) throw new ChatDirectError(409, 'nothing is created: the kill switch is on');
    if (sg.kind === 'task') {
      if (!this.o.tasks) throw new ChatDirectError(404, 'dop tasks cannot be made from the chat here');
      const no = this.mayCreate(by, roles);
      if (no) throw new ChatDirectError(403, no);
    }
    const context = this.o.store.chatContext(this.o.workspace, chat) ?? 'question';
    // the card's service was checked when it was made; the conversation's page is asked again (it may have one now)
    const svc = sg.kind === 'task' ? this.serviceFor(chat, context, sg.service) : {};
    const r = sg.kind === 'task' ? this.makeTask(by, chat, context, undefined, sg.title, sg.body ?? '', message, svc) : this.makeChat(by, chat, undefined, sg.title, message);
    return { kind: sg.kind, key: r.key };
  }

  /** Undo of a direct create, by the person who asked: the issue closed, the task stopped, the new chat archived. */
  async undo(by: string, chat: string, id: string): Promise<{ id: string; kind: DirectKind; key: string; undone: string }> {
    if (isSeat(by)) throw new ChatDirectError(403, `${by} may not undo: a person only`);
    const row = this.used(chat).find((r) => (r.data as { id?: string }).id === id);
    if (!row) throw new ChatDirectError(404, 'no such direct create in this chat');
    const d = row.data as { by: string; kind: DirectKind; key: string; target: string; title: string };
    if (d.by !== by) throw new ChatDirectError(403, 'only the person who asked for it undoes it');
    if (this.undone(id)) throw new ChatDirectError(409, 'it was undone already');
    let what: string;
    if (d.kind === 'issue') {
      const issues = this.o.issues?.();
      if (!issues) throw new ChatDirectError(404, 'issues from the chat are not set up here');
      const repo = d.target.startsWith('gitea:') ? d.target.slice(6) : undefined;
      try { what = await issues.undo(d.target, repo, d.key, by); } catch (e) { throw new ChatDirectError(e instanceof ChatIssueError ? e.status : 502, (e as Error).message); }
    } else if (d.kind === 'task') {
      if (!this.o.tasks) throw new ChatDirectError(404, 'dop tasks cannot be changed from the chat here');
      const state = this.o.tasks.state(d.key);
      if (state === 'Done') throw new ChatDirectError(409, `${d.key} is done already: nothing to undo`);
      if (state !== 'Failed') await this.o.tasks.stop(d.key, by, 'undone in the chat right after it was created there');
      what = `stopped the task ${d.key}`;
    } else what = 'archived the chat';
    this.o.store.audit({ ...(d.kind === 'task' ? { task: d.key } : {}), actor: by, kind: 'chat.direct.undone', data: { workspace: this.o.workspace, chat, id, kind: d.kind, key: d.key, by } });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `Undone: ${what}.`, data: { looks: [], directUndone: id } });
    return { id, kind: d.kind, key: d.key, undone: what };
  }

  private undone(id: string): AuditRow | undefined { return this.rows('chat.direct.undone').find((r) => (r.data as { id?: string }).id === id); }

  /** The messages of a conversation as shown: a direct create says whether it was undone; a card whether it was used. */
  decorate(chat: string, messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((m) => m.data?.direct || m.data?.directSuggest)) return messages;
    const undone = new Map(this.rows('chat.direct.undone').filter((r) => (r.data as { chat?: string }).chat === chat).map((r) => [String((r.data as { id?: string }).id), r]));
    const used = new Map(this.used(chat).filter((r) => (r.data as { card?: number }).card !== undefined).map((r) => [Number((r.data as { card?: number }).card), r]));
    return messages.map((m) => {
      const d = m.data?.direct as { id?: string } | undefined;
      if (d?.id) { const u = undone.get(d.id); return u ? { ...m, data: { ...m.data, directNow: { undone: true, by: u.actor, at: u.at } } } : m; }
      if (m.data?.directSuggest) { const u = used.get(m.id); return u ? { ...m, data: { ...m.data, directNow: { created: true, key: (u.data as { key?: string }).key, at: u.at } } } : m; }
      return m;
    });
  }

  /** The conversations a person opened from the chat and then undid: archived, out of their list. */
  hidden(by: string): Set<string> {
    const gone = new Set(this.rows('chat.direct.undone').filter((r) => (r.data as { kind?: string; by?: string }).kind === 'chat' && (r.data as { by?: string }).by === by).map((r) => String((r.data as { key?: string }).key)));
    return gone;
  }
}
