/**
 * "Remember this" in any chat (SPEC §5.6.14, owner request 2026-12-25): a person writes "remember: …" / "запомни: …"
 * (or presses Remember on their own message, or the chat agent hears it and calls remember_fact) and dop keeps ONE fact,
 * confirmed at once with the person as its author: their own statement needs no second confirmation.
 *
 * - Intent is code first: prefix words in English and Russian. The model only hears it when the chat calls the model
 *   anyway (the remember_fact tool of the chat agent); nothing calls a model to find out.
 * - Where it goes is code too: a node the text names (a service, host, cluster, runner, then a team or department,
 *   the first one named), else the conversation's own subject (the task's service, the finding's service, the node of a
 *   knowledge chat), else the one company when the tree has nothing else. When it cannot tell, it asks in one line with
 *   the places to choose from; nothing is stored before.
 * - A person only: an API or MCP token, a Hyperhands seat or an agent never stores a fact this way.
 * - A secret is never stored: the text is refused and the person told so.
 * - Every step is audited (`knowledge.remember`, `.undo`, `.move`, `.refused`); Undo archives the fact (kept in its
 *   history), Move puts it on another node.
 */
import type { Catalogue } from '@devops-operator/resources';
import { KnowledgeError, type ChatMessage, type Fact, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import { KnowledgeTree, knownNode, serviceNode, taskNode, taskService, type TreeNode } from './knowledge.js';
import { findingService } from './finding-actions.js';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';

/** How a fact came to be remembered: the prefix words, the Remember button on a message, the chat agent's tool. */
export type RememberVia = 'prefix' | 'action' | 'model';

/** The card a remembered fact shows in the chat (the agent message's `data.remembered`). */
export interface RememberCard {
  state: 'saved' | 'ask' | 'duplicate' | 'refused';
  text: string;
  via: RememberVia;
  fact?: number;
  node?: string;
  where?: string;
  /** Why this node (named in the text, the task's service, …). */
  why?: string;
  /** state saved: up to three facts there that share the most words with it, for the person to judge. */
  close?: { fact: number; text: string }[];
  /** state ask: where it may go, the first is the suggestion. */
  choices?: { node: string; where: string }[];
  /** The person's message it was taken from (the Remember button). */
  of?: number;
}

/** What the chat shows of a card now: the fact as it stands (moved, undone) and, for an ask, the fact it became. */
export interface RememberNow { status?: string; node?: string; where?: string; undone?: boolean; moved?: boolean; chosen?: { fact: number; where: string } }

// "remember: x", "remember that x", "please remember, x", "dop, remember — x", "note: x"; "запомни: x", "запомни, что x",
// "запомните x", "запиши: x", "зафиксируй: x". English needs a separator or "that" (so "remember to restart" is a request).
const EN = /^\s*(?:please\s+|pls\s+|dop[,:]?\s+|hey\s+dop[,:]?\s+)?(?:remember|memorize|memorise|note)(?:\s+(?:this|that)\b)?\s*(?::|,|—|–|-|\bthat\b)\s*([\s\S]+)$/i;
const RU = /^\s*(?:пожалуйста[,]?\s+|dop[,:]?\s+|доп[,:]?\s+)?(?:запомни(?:те)?|запиши(?:те)?|зафиксируй(?:те)?)(?:[,]?\s*пожалуйста)?(?:\s*[:,—–-]\s*|\s+)(?:что\s+|это\s*[:—–-]?\s*)?([\s\S]+)$/i;

/** The fact in a person's message that asks dop to remember it, or undefined (code only, no model). */
export function rememberIntent(text: string): string | undefined {
  const t = text.trim();
  const m = EN.exec(t) ?? RU.exec(t);
  const said = m?.[1]?.trim().replace(/^["«“]|["»”]$/g, '').trim();
  return said && said.length >= 3 ? said : undefined;
}

/** The text of a person's message without the words that asked to remember it. */
export function factOfMessage(text: string): string { return rememberIntent(text) ?? text.trim(); }

const SPECIFIC = new Set(['service', 'host', 'cluster', 'runner']);
const UNITS = new Set(['team', 'department']);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where in `text` a node is named (its name as a word, or its title), or -1. */
function mentioned(text: string, n: TreeNode): number {
  const low = text.toLowerCase();
  let at = -1;
  const word = (w: string) => {
    if (w.length < 3) return;
    const m = new RegExp(`(^|[^\\p{L}\\p{N}_-])${esc(w.toLowerCase())}(?=$|[^\\p{L}\\p{N}_-])`, 'u').exec(low);
    if (m) { const i = m.index + m[1]!.length; if (at < 0 || i < at) at = i; }
  };
  word(n.name);
  if (n.title && n.title.toLowerCase() !== n.name.toLowerCase() && n.title.length >= 4) word(n.title);
  return at;
}

/** The subject of a conversation: a task (its service), a finding (its service), a node of the knowledge tree. */
export interface RememberContext { task?: string; service?: string; node?: string }

/**
 * Where a remembered fact goes: a node the text names (a service, host, cluster or runner first, then a team or
 * department; the first one named), else the conversation's subject, else the one company when there is nothing else
 * to choose. Undefined `node` means: ask, with `choices`.
 */
export function pickNode(tree: KnowledgeTree, text: string, ctx: RememberContext): { node?: string; why: string; choices: { node: string; where: string }[] } {
  const label = (id: string) => (id.startsWith('task:') ? `this task only (${id.slice(5)})` : tree.nodes.get(id)?.title || tree.labelOf(id));
  const named = (kinds: Set<string>) => [...tree.nodes.values()].filter((n) => kinds.has(n.kind)).map((n) => ({ n, at: mentioned(text, n) })).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at);
  const companies = tree.roots().filter((n) => n.kind === 'company');
  const choicesOf = (first?: string) => {
    const ids = [first, ctx.node, ctx.service ? serviceNode(ctx.service) : undefined, ...companies.map((c) => c.id),
      ...[...tree.nodes.values()].filter((n) => SPECIFIC.has(n.kind)).map((n) => n.id), ...[...tree.nodes.values()].filter((n) => UNITS.has(n.kind)).map((n) => n.id),
      ctx.task ? taskNode(ctx.task) : undefined];
    return [...new Set(ids.filter((x): x is string => !!x && knownNode(tree, x)))].slice(0, 10).map((node) => ({ node, where: label(node) }));
  };
  const spec = named(SPECIFIC)[0] ?? named(UNITS)[0];
  if (spec) return { node: spec.n.id, why: `the text names ${tree.labelOf(spec.n.id)}`, choices: choicesOf(spec.n.id) };
  if (ctx.node && knownNode(tree, ctx.node)) return { node: ctx.node, why: 'this conversation is about it', choices: choicesOf(ctx.node) };
  if (ctx.service && tree.has(serviceNode(ctx.service))) return { node: serviceNode(ctx.service), why: ctx.task ? `the service of task ${ctx.task}` : 'the service this is about', choices: choicesOf(serviceNode(ctx.service)) };
  // nothing names a place: the one company when the tree holds nothing else to choose from; a task's scratchpad when
  // the tree is empty; otherwise ask
  const others = [...tree.nodes.values()].filter((n) => n.kind !== 'company' && n.kind !== 'repo' && n.kind !== 'env' && n.kind !== 'cloud');
  if (companies.length === 1 && !others.length) return { node: companies[0]!.id, why: 'the company: the tree has nothing more specific', choices: choicesOf(companies[0]!.id) };
  if (!tree.nodes.size && ctx.task) return { node: taskNode(ctx.task), why: `task ${ctx.task}: the knowledge tree is empty`, choices: choicesOf(taskNode(ctx.task)) };
  return { why: 'nothing in the text or the conversation says where it belongs', choices: choicesOf() };
}

export class RememberError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** Remembering in the chat: the fact, its node, the card, Undo and Move; a person only. */
export class ChatMemory {
  private readonly redact = makeRedactor();
  constructor(private readonly o: { store: StateStore; know: KnowledgeStore; catalogue: () => Catalogue; workspace: string }) {}

  tree(): KnowledgeTree { return new KnowledgeTree(this.o.catalogue(), this.o.workspace, this.o.know); }

  /** The subject of a chat context (`task:<key>`, `finding:<id>`, `node:<id>`), for pickNode. */
  contextOf(context: string): RememberContext {
    const task = /^task:(.+)$/.exec(context)?.[1];
    if (task) { const svc = taskService(this.o.store, task)?.service; return { task, ...(svc ? { service: svc } : {}) }; }
    const node = /^node:(.+)$/.exec(context)?.[1];
    if (node) return { node };
    const fid = /^finding:(\d+)$/.exec(context)?.[1];
    if (fid) {
      const f = this.o.store.getFinding(Number(fid));
      if (f && f.workspace === this.o.workspace) { const s = findingService(this.tree(), f).service; if (s) return { service: s }; }
    }
    return {};
  }

  /**
   * Keep what a person said as one confirmed fact. `node` is the person's choice (from an ask card); without it the node
   * is picked by pickNode. Never throws for a person's text: a refusal is a card that says why.
   */
  remember(by: string, raw: string, context: string, via: RememberVia, o: { node?: string; chat?: string; of?: number; ask?: number; person?: boolean; hint?: string } = {}): { text: string; card: RememberCard } {
    const text = raw.trim().replace(/\s+\n/g, '\n').slice(0, 2000);
    const base = { text, via, ...(o.of ? { of: o.of } : {}) };
    const ctx = this.contextOf(context);
    const audit = (kind: string, data: Record<string, unknown>) => this.o.store.audit({ ...(ctx.task ? { task: ctx.task } : {}), actor: by, kind, data: { workspace: this.o.workspace, ...(o.chat ? { chat: o.chat } : {}), via, ...data } });
    const refuse = (why: string, say: string) => { audit('knowledge.remember.refused', { why }); return { text: say, card: { ...base, state: 'refused' as const, why } }; };
    if (o.person === false || isSeat(by)) return refuse('not a person', 'Not remembered: only a person signed in to the dashboard keeps facts this way, never an API or MCP token, an agent or a Hyperhands seat.');
    if (text.length < 3) return refuse('empty', 'Not remembered: there is nothing to remember. Write it after "remember:".');
    if (/\[REDACTED/.test(text) || this.redact(text) !== text) return refuse('secret', 'Not remembered: it looks like it holds a secret, and facts never hold secrets. Keep secrets in the secret form (Connections → All sign-ins); rotate this one if it was real.');
    const tree = this.tree();
    let node = o.node;
    let why = 'chosen by the person';
    let choices: { node: string; where: string }[] | undefined;
    if (node) { if (!knownNode(tree, node)) throw new RememberError(400, `${node} is not a node of this profile's knowledge tree`); }
    else {
      const p = pickNode(tree, o.hint ? `${o.hint}\n${text}` : text, ctx);
      if (!p.node) {
        audit('knowledge.remember.ask', { choices: p.choices.map((c) => c.node) });
        return { text: `Where should I keep it? ${p.why}: pick the place below.`, card: { ...base, state: 'ask', why: p.why, choices: p.choices } };
      }
      node = p.node; why = p.why; choices = p.choices;
    }
    choices ??= pickNode(tree, text, ctx).choices;
    const where = this.where(tree, node);
    const dup = this.o.know.duplicateOf(node, text);
    if (dup) return { text: `I know that already: F${dup.id} on ${where}.`, card: { ...base, state: 'duplicate', fact: dup.id, node, where, why } };
    const close = this.o.know.closeFacts([node], text).map((c) => ({ fact: c.fact.id, text: c.fact.text }));
    let f: Fact;
    try {
      f = this.o.know.addFact({ node, text, status: 'confirmed', source: { kind: 'person', by, note: `remembered (${via})`, ...(ctx.task ? { task: ctx.task } : {}), ...(o.chat ? { origin: { kind: 'chat', ref: o.chat, title: 'remembered in the chat', at: Date.now() } } : {}) } });
    } catch (e) {
      if (e instanceof KnowledgeError) return refuse('invalid', `Not remembered: ${e.message}`);
      throw e;
    }
    audit('knowledge.remember', { fact: f.id, node, why, ...(o.ask ? { ask: o.ask } : {}), ...(o.of ? { of: o.of } : {}) });
    return { text: [`Remembered on ${where}: ${text}`, ...(close.length ? ['Close to what is there already:', ...close.map((c) => `F${c.fact}: ${c.text}`)] : [])].join('\n'),
      card: { ...base, state: 'saved', fact: f.id, node, where, why, choices, ...(close.length ? { close } : {}) } };
  }

  /** Undo: the fact is archived (its history keeps it). Only its author, while it is theirs as remembered. */
  undo(by: string, fact: number, chat?: string): Fact {
    const f = this.mine(by, fact);
    if (f.status === 'retired') throw new RememberError(409, `F${fact} was undone already`);
    const out = this.o.know.decideFact(fact, 'retired', by);
    this.o.store.audit({ actor: by, kind: 'knowledge.remember.undo', data: { workspace: this.o.workspace, fact, node: f.node, ...(chat ? { chat } : {}) } });
    return out;
  }

  /** Move: the fact goes on another node (the person's choice). */
  move(by: string, fact: number, node: string, chat?: string): Fact {
    const f = this.mine(by, fact);
    if (f.status === 'retired') throw new RememberError(409, `F${fact} was undone: remember it again`);
    if (!knownNode(this.tree(), node)) throw new RememberError(400, `${node} is not a node of this profile's knowledge tree`);
    if (node === f.node) return f;
    let out: Fact;
    try { out = this.o.know.updateFact(fact, { node }, by); } catch (e) { if (e instanceof KnowledgeError) throw new RememberError(e.status, e.message); throw e; }
    this.o.store.audit({ actor: by, kind: 'knowledge.remember.move', data: { workspace: this.o.workspace, fact, from: f.node, to: node, ...(chat ? { chat } : {}) } });
    return out;
  }

  /** The places a remembered fact can move to (the Move menu). */
  places(context: string, text = ''): { node: string; where: string }[] {
    return pickNode(this.tree(), text, this.contextOf(context)).choices;
  }

  /** The cards of a conversation as they stand now: the fact's node and status, the fact an ask became. */
  decorate(chat: string, messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((m) => (m.data as { remembered?: unknown } | undefined)?.remembered)) return messages;
    const tree = this.tree();
    const chosen = new Map<number, number>();
    for (const r of this.o.store.auditOf(['knowledge.remember'])) {
      const d = r.data as { chat?: string; ask?: number; fact?: number };
      if (d.chat === chat && d.ask && d.fact) chosen.set(d.ask, d.fact);
    }
    return messages.map((m) => {
      const c = (m.data as { remembered?: RememberCard } | undefined)?.remembered;
      if (!c) return m;
      const now: RememberNow = {};
      if (c.state === 'ask' && chosen.has(m.id)) {
        const f = this.o.know.getFact(chosen.get(m.id)!);
        if (f) now.chosen = { fact: f.id, where: this.where(tree, f.node) };
      }
      if ((c.state === 'saved' || c.state === 'duplicate') && c.fact) {
        const f = this.o.know.getFact(c.fact);
        if (f) Object.assign(now, { status: f.status, node: f.node, where: this.where(tree, f.node), ...(f.status === 'retired' ? { undone: true } : {}), ...(f.node !== c.node ? { moved: true } : {}) });
      }
      return { ...m, data: { ...m.data, rememberedNow: now } };
    });
  }

  private where(tree: KnowledgeTree, node: string): string {
    return node.startsWith('task:') ? `task ${node.slice(5)} (only this task)` : tree.nodes.get(node)?.title || tree.labelOf(node);
  }

  /** A fact this person remembered (or confirmed): Undo and Move are theirs. */
  private mine(by: string, fact: number): Fact {
    if (isSeat(by)) throw new RememberError(403, `${by} may not change facts`);
    const f = this.o.know.getFact(fact);
    if (!f) throw new RememberError(404, `no fact F${fact}`);
    if (f.source.by !== by && f.decidedBy !== by) throw new RememberError(403, `F${fact} was not remembered by ${by}`);
    return f;
  }
}
