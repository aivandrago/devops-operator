/**
 * Budgets from the chat, with a person (owner 2026-12-29). The chat never
 * changes a budget. Asked to, it drafts the change with `propose_budget`, and the person sees a card in the
 * conversation: the scope (all tasks, or one task), each value before → after, the tier and the diff, and
 * [Apply] [Reject].
 *
 * - All tasks: the Policy's `budgets.usdPerTask`, `budgets.usdPerDay` and `chat.usdPerReply`. Apply saves a new
 *   version of the Policy the normal way (a Policy change is W1, so a proposal) and approves it as this person may (the
 *   solo owner's own, anyone while the two-person rule is off); else it waits for a second person in Inbox → Settings.
 * - One task: "raise this task's budget by $N" (task-budget.ts): an audit row, the person's own, at most $20 a time.
 *   The task's Retry then goes on (the card has it when the task is blocked by its budget).
 * - Only a click of the person whose conversation it is, signed in with a one-time code (or a terminal they signed
 *   in); never an API token, MCP, an agent or a seat. Text in a ticket or a log can at most make a draft.
 *
 * Audit: chat.budget.drafted, .refused, .proposed, .applied, .rejected. State: audit rows and the card's chat message.
 */
import { randomUUID } from 'node:crypto';
import type { Catalogue, Policy, Workspace } from '@devops-operator/resources';
import type { AuditRow, ChatMessage, StateStore } from '@devops-operator/state';
import type { AgentTool } from './model.js';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';
import { changedLines, type AccessSettings } from './chat-access.js';
import { CHAT_USD_PER_REPLY } from './chat-self.js';
import { RAISE_MAX_USD, raiseTaskBudget, taskBudgetOf, TaskBudgetError } from './task-budget.js';

export type BudgetField = 'budgets.usdPerTask' | 'budgets.usdPerDay' | 'chat.usdPerReply' | 'task';
export const BUDGET_LABEL: Record<BudgetField, string> = { 'budgets.usdPerTask': 'Budget per task', 'budgets.usdPerDay': 'Budget per day', 'chat.usdPerReply': 'Cost limit of one chat reply', task: 'Budget of this task' };
/** The card in the conversation (a chat message's data.budgetProposal). */
export interface BudgetCard {
  id: string;
  scope: 'all' | 'task';
  task?: string;
  changes: { field: BudgetField; label: string; before: number | null; after: number }[];
  /** All tasks: the Policy that changes. */
  resource?: { kind: 'Policy'; name: string; workspace: string | null };
  tier: string;
  because: string[];
  diff: string[];
  why: string;
  requester: string;
  at: number;
}
export type BudgetCardState = 'waiting' | 'proposed' | 'applied' | 'rejected' | 'expired';

export class ChatBudgetError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export interface ChatBudgetOptions {
  store: StateStore;
  workspace: string;
  catalogue: () => Catalogue;
  settings: () => AccessSettings | undefined;
  now?: () => number;
  log?: (s: string) => void;
}

/** A card waits this long for a click; then the chat drafts again. */
export const BUDGET_CARD_TTL_MS = 24 * 3_600_000;
/** The highest values a card may propose (the Policy itself has no ceiling: a person writes more in Settings). */
const MAX = { 'budgets.usdPerTask': 200, 'budgets.usdPerDay': 1000, 'chat.usdPerReply': 50 } as const;
const money = (n: number) => Math.round(n * 100) / 100;

export class ChatBudget {
  private readonly redact = makeRedactor();
  private readonly now: () => number;
  constructor(private readonly o: ChatBudgetOptions) { this.now = o.now ?? Date.now; }

  private policyEntry(): { name: string; workspace: string | null; spec: Policy['spec'] | undefined } | undefined {
    const cat = this.o.catalogue();
    const ws = cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    const name = ws?.spec.policy ?? 'default';
    const e = cat.find('Policy', name, this.o.workspace);
    return e ? { name, workspace: e.workspace || null, spec: (e.resource as Policy | undefined)?.spec } : undefined;
  }

  private rows(kinds: string[]): AuditRow[] {
    return this.o.store.auditOf(kinds).filter((r) => sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace));
  }

  // ---------------------------------------------------------------- drafting (the model)

  /** propose_budget: offered to a person in a conversation. */
  tools(a: { by: string; chat: string; context: string }): AgentTool[] {
    if (!a.chat || !a.by || isSeat(a.by)) return [];
    const own = a.context.startsWith('task:') ? a.context.slice(5) : undefined;
    const p = this.policyEntry()?.spec;
    const b = p?.budgets ?? {};
    const s = (description: string) => ({ type: 'string' as const, description });
    let made = 0;
    return [{
      name: 'propose_budget',
      description: [
        'Draft a budget change as a card a person applies with one click (nothing changes before that; you never apply it).',
        `scope "all": the Policy for every task: usdPerTask (now ${b.usdPerTask ?? 'no limit'}), usdPerDay (now ${b.usdPerDay ?? 'no limit'}) and usdPerReply, the cost limit of one chat reply (now ${p?.chat?.usdPerReply ?? CHAT_USD_PER_REPLY}); give only the ones to change.`,
        `scope "task": more budget for one task only: task (its key${own ? `, default ${own}` : ''}) and add, the USD to add (at most ${RAISE_MAX_USD}).`,
        'Use it when the person asks to raise (or lower) a budget, or agrees to your offer. Then stop and say in one sentence that the card waits for Apply, with the scope.',
      ].join(' '),
      schema: {
        type: 'object',
        properties: {
          scope: s('all (the Policy, every task) or task (one task)'),
          task: s('scope task: the task key'),
          add: s('scope task: how many USD more, e.g. 2'),
          usdPerTask: s('scope all: the new budget per task in USD'),
          usdPerDay: s('scope all: the new budget per day in USD'),
          usdPerReply: s('scope all: the new cost limit of one chat reply in USD'),
          why: s('one sentence for the person and the audit'),
        },
        required: ['scope', 'why'],
        additionalProperties: false,
      },
      run: async (i) => {
        if (++made > 1) return { text: 'refused: one budget card per answer', isError: true };
        try { return { text: this.draft(a.by, a.chat, a.context, i) }; } catch (e) {
          const why = this.redact((e as Error).message);
          this.o.store.audit({ actor: 'chat', kind: 'chat.budget.refused', data: { workspace: this.o.workspace, chat: a.chat, by: a.by, why } });
          return { text: `Not drafted: ${why}. Fix it and call propose_budget again.`, isError: true };
        }
      },
    }];
  }

  private num(v: unknown, what: string, max: number): number | undefined {
    const t = String(v ?? '').trim().replace(/^\$/, '');
    if (!t) return undefined;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) throw new ChatBudgetError(400, `${what}: a number of USD above 0`);
    if (n > max) throw new ChatBudgetError(400, `${what}: at most ${max} from the chat; a person writes more in Settings → Finance → Spend`);
    return money(n);
  }

  /** Check the model's input and post the card. Returns what the model is told. */
  draft(by: string, chat: string, context: string, i: Record<string, string>): string {
    const scope = String(i.scope ?? '').trim().toLowerCase();
    const why = this.redact(String(i.why ?? '').trim()).slice(0, 300);
    if (!why) throw new ChatBudgetError(400, 'why: one sentence');
    if (scope !== 'all' && scope !== 'task') throw new ChatBudgetError(400, 'scope is all or task');
    const pol = this.policyEntry();
    if (!pol?.spec) throw new ChatBudgetError(409, 'this profile has no Policy');
    const open = this.cards(chat).filter((c) => c.state === 'waiting' || c.state === 'proposed');
    if (open.length) return `Not drafted: the budget card ${open[0]!.card.id.slice(0, 8)} still waits for the person. One at a time.`;
    const id = randomUUID();
    let card: BudgetCard;
    if (scope === 'task') {
      const said = String(i.task ?? '').trim() || (context.startsWith('task:') ? context.slice(5) : '');
      if (!said) throw new ChatBudgetError(400, 'task: which task (its key)');
      const t = this.o.store.getTask(said) ?? this.o.store.getTask(said.toUpperCase());
      if (!t || t.workspace !== this.o.workspace) throw new ChatBudgetError(404, `no task ${said} in this profile`);
      if (t.state === 'Done' || t.state === 'Failed') throw new ChatBudgetError(409, `${t.key} is ${t.state}: its budget no longer matters`);
      const add = this.num(i.add, 'add', RAISE_MAX_USD);
      if (add === undefined) throw new ChatBudgetError(400, 'add: how many USD more');
      const per = pol.spec.budgets?.usdPerTask;
      if (per === undefined) throw new ChatBudgetError(409, 'the Policy sets no budget per task: nothing to raise for one task');
      const before = taskBudgetOf(this.o.store, t.key, per)!;
      card = { id, scope: 'task', task: t.key, changes: [{ field: 'task', label: BUDGET_LABEL.task, before, after: money(before + add) }], tier: 'person', because: ['one task only, a person\'s click, audited'], diff: [], why, requester: by, at: this.now() };
    } else {
      const want: [BudgetField, number | undefined][] = [
        ['budgets.usdPerTask', this.num(i.usdPerTask, 'usdPerTask', MAX['budgets.usdPerTask'])],
        ['budgets.usdPerDay', this.num(i.usdPerDay, 'usdPerDay', MAX['budgets.usdPerDay'])],
        ['chat.usdPerReply', this.num(i.usdPerReply, 'usdPerReply', MAX['chat.usdPerReply'])],
      ];
      const cur = (f: BudgetField): number | null => f === 'budgets.usdPerTask' ? pol.spec!.budgets?.usdPerTask ?? null : f === 'budgets.usdPerDay' ? pol.spec!.budgets?.usdPerDay ?? null : pol.spec!.chat?.usdPerReply ?? CHAT_USD_PER_REPLY;
      const changes = want.filter((x): x is [BudgetField, number] => x[1] !== undefined && x[1] !== cur(x[0])).map(([field, after]) => ({ field, label: BUDGET_LABEL[field], before: cur(field), after }));
      if (!changes.length) throw new ChatBudgetError(400, 'nothing changes: give usdPerTask, usdPerDay or usdPerReply with a new value');
      const resource = { kind: 'Policy' as const, name: pol.name, workspace: pol.workspace };
      const doc = this.withChanges(resource, changes);
      let tier = 'W1'; let because: string[] = []; let diff: string[] = [];
      const set = this.o.settings();
      if (set) {
        const c = set.check({ doc, ...(resource.workspace ? {} : { shared: true }) });
        if (!c.ok) throw new ChatBudgetError(400, [...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; ') || 'the change is not valid');
        tier = c.tier; because = c.why;
        diff = changedLines(Array.isArray(c.diff) ? (c.diff as { op: string; text: string }[]) : []);
      }
      card = { id, scope: 'all', changes, resource, tier, because, diff, why, requester: by, at: this.now() };
    }
    const words = card.changes.map((c) => `${c.label}: ${c.before === null ? 'no limit' : `$${c.before}`} → $${c.after}`).join('; ');
    const where = card.scope === 'task' ? `for ${card.task} only` : 'for every task (the Policy)';
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `Budget change ${where}: ${words}. Nothing changes until you press Apply.`, data: { looks: [], budgetProposal: card } });
    this.o.store.audit({ ...(card.task ? { task: card.task } : {}), actor: 'chat', kind: 'chat.budget.drafted', data: { workspace: this.o.workspace, chat, by, card: id, scope: card.scope, changes: card.changes } });
    return `Shown to the person as a budget card (${where}: ${words}). Nothing has changed: say in one sentence that it waits for Apply on the card.`;
  }

  private withChanges(target: NonNullable<BudgetCard['resource']>, changes: BudgetCard['changes']): Record<string, unknown> {
    const set = this.o.settings();
    const cur = set ? set.resource(target.kind, target.name, target.workspace ?? undefined).doc : (this.o.catalogue().find(target.kind, target.name, this.o.workspace)?.resource as unknown as Record<string, unknown> | undefined) ?? null;
    if (!cur) throw new ChatBudgetError(409, `${target.kind} ${target.name} cannot be read`);
    const doc = structuredClone(cur);
    const spec = (doc.spec ?? {}) as Record<string, unknown>;
    doc.spec = spec;
    for (const c of changes) {
      const [top, key] = c.field.split('.') as [string, string];
      spec[top] = { ...((spec[top] ?? {}) as Record<string, unknown>), [key]: c.after };
    }
    return doc;
  }

  // ---------------------------------------------------------------- the cards and their state

  cards(chat: string): { card: BudgetCard; state: BudgetCardState; row?: AuditRow; message: number }[] {
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    const mine = msgs.filter((m) => (m.data as { budgetProposal?: BudgetCard } | undefined)?.budgetProposal);
    if (!mine.length) return [];
    const rows = this.rows(['chat.budget.proposed', 'chat.budget.applied', 'chat.budget.rejected']).filter((r) => (r.data as { chat?: string }).chat === chat);
    const set = this.o.settings();
    return mine.map((m) => {
      const card = (m.data as { budgetProposal: BudgetCard }).budgetProposal;
      const last = rows.filter((r) => (r.data as { card?: string }).card === card.id).at(-1);
      let state: BudgetCardState = last ? (last.kind.slice('chat.budget.'.length) as BudgetCardState) : this.now() - card.at > BUDGET_CARD_TTL_MS ? 'expired' : 'waiting';
      // a proposal a second person decided in the Inbox
      if (state === 'proposed' && set) {
        const st = set.proposalStatus(Number((last!.data as { proposal?: number }).proposal));
        if (st === 'running' || st === 'superseded') state = 'applied';
        else if (st === 'rejected') state = 'rejected';
      }
      return { card, state, ...(last ? { row: last } : {}), message: m.id };
    });
  }

  /** The messages as shown: a budget card says where it is now, and whether its task can be retried. */
  decorate(chat: string, messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((m) => m.data?.budgetProposal)) return messages;
    const st = new Map(this.cards(chat).map((c) => [c.card.id, c]));
    return messages.map((m) => {
      const c = (m.data as { budgetProposal?: BudgetCard } | undefined)?.budgetProposal;
      const s = c ? st.get(c.id) : undefined;
      if (!c || !s) return m;
      const d = (s.row?.data ?? {}) as { proposal?: number; why?: string };
      const t = c.task ? this.o.store.getTask(c.task) : undefined;
      return { ...m, data: { ...m.data, budgetNow: { state: s.state, ...(s.row ? { by: s.row.actor, at: s.row.at } : {}), ...(d.proposal ? { proposal: d.proposal } : {}), ...(d.why ? { why: d.why } : {}), ...(t ? { taskState: t.state } : {}) } } };
    });
  }

  private find(chat: string, id: string) {
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    if (!msgs.length) throw new ChatBudgetError(404, 'no such chat');
    const hit = this.cards(chat).find((c) => c.card.id === id);
    if (!hit) throw new ChatBudgetError(404, 'no such budget card');
    return { owner: msgs[0]!.by, hit };
  }

  // ---------------------------------------------------------------- the person's click

  /**
   * Apply (the person whose conversation it is; the API checks they are a person signed in). All tasks: the Policy is
   * saved the normal way (a proposal) and `approve` approves it as this person may, else it waits in the Inbox. One
   * task: the raise is recorded (task-budget.ts). `blocked`: the task is still blocked by its budget, Retry goes on.
   */
  apply(by: string, roles: string[], chat: string, id: string, approve: (proposal: number) => void): { id: string; state: 'applied' | 'proposed'; proposal: number | null; task?: string; retry?: boolean; why?: string } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatBudgetError(403, `${by} may not apply it: a person only`);
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatBudgetError(403, 'only the person whose conversation it is applies it (others approve its proposal in the Inbox)');
    if (hit.state !== 'waiting') throw new ChatBudgetError(409, `this budget card is ${hit.state} already`);
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) throw new ChatBudgetError(409, 'nothing changes: the kill switch is on');
    const card = hit.card;
    const base = { workspace: this.o.workspace, chat, card: id, by, scope: card.scope, changes: card.changes };
    if (card.scope === 'task') {
      const t = this.o.store.getTask(card.task!);
      if (!t || t.workspace !== this.o.workspace) throw new ChatBudgetError(404, `no task ${card.task}`);
      if (t.state === 'Done' || t.state === 'Failed') throw new ChatBudgetError(409, `${t.key} is ${t.state}: nothing to raise`);
      const ch = card.changes[0]!;
      const per = this.policyEntry()?.spec?.budgets?.usdPerTask;
      const now = taskBudgetOf(this.o.store, t.key, per);
      // what the card adds, on top of the budget in force now (another raise may have come meanwhile)
      const add = money(ch.after - (ch.before ?? 0));
      let r: ReturnType<typeof raiseTaskBudget>;
      try { r = raiseTaskBudget(this.o.store, { task: t.key, usd: add, by, usdPerTask: per, why: card.why, via: 'chat', chat, card: id }); } catch (e) { throw e instanceof TaskBudgetError ? new ChatBudgetError(e.status, e.message) : e; }
      this.o.store.audit({ task: t.key, actor: by, kind: 'chat.budget.applied', data: { ...base, before: now ?? null, after: r.after ?? null } });
      const blocked = t.state === 'Blocked' && /budget of \$[\d.]+ is spent/.test(this.blockedWhy(t.key));
      this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `${by} raised the budget of ${t.key} by $${add}: $${now ?? '?'} → $${r.after ?? '?'} (this task only).${blocked ? ' It is blocked by its budget: Retry goes on now.' : ''}`, data: { looks: [], budgetDone: id } });
      return { id, state: 'applied', proposal: null, task: t.key, ...(blocked ? { retry: true } : {}) };
    }
    const set = this.o.settings();
    if (!set) throw new ChatBudgetError(404, 'settings are not editable in this install');
    const res = card.resource!;
    const doc = this.withChanges(res, card.changes);
    const why = `budgets from the chat ${chat.slice(0, 8)} (card ${id.slice(0, 8)}), drafted by the chat agent, applied by ${by}: ${card.changes.map((c) => `${c.field} ${c.before ?? 'none'} → ${c.after}`).join('; ')}. ${card.why}`;
    let r: { status: string; id?: number };
    try { r = set.save({ doc, ...(res.workspace ? {} : { shared: true }) }, by, why); } catch (e) { throw new ChatBudgetError(409, (e as Error).message); }
    if (r.status !== 'proposed' || !r.id) { this.applied(base, owner, undefined, by); return { id, state: 'applied', proposal: null }; }
    this.o.store.audit({ actor: by, kind: 'chat.budget.proposed', data: { ...base, proposal: r.id } });
    try { approve(r.id); } catch (e) {
      const w = (e as Error).message;
      this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `Proposed as #${r.id}: it waits for an approver in the Inbox (${w}). Nothing changed yet.`, data: { looks: [], budgetDone: id } });
      return { id, state: 'proposed', proposal: r.id, why: w };
    }
    this.applied(base, owner, r.id, by);
    return { id, state: 'applied', proposal: r.id };
  }

  private blockedWhy(task: string): string {
    return String((this.o.store.auditOf(['task.state'], { task }).at(-1)?.data as { reason?: string } | undefined)?.reason ?? '');
  }

  private applied(base: Record<string, unknown> & { chat: string; card: string; changes: BudgetCard['changes'] }, owner: string, proposal: number | undefined, by: string): void {
    this.o.store.audit({ actor: by, kind: 'chat.budget.applied', data: { ...base, ...(proposal ? { proposal } : {}) } });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat: base.chat, by: owner, role: 'agent', text: `${by} applied it${proposal ? ` (#${proposal})` : ''}: ${base.changes.map((c) => `${c.label} $${c.after}`).join(', ')}, for every task.`, data: { looks: [], budgetDone: base.card } });
    this.o.log?.(`chat budget: ${base.card} applied by ${by}`);
  }

  reject(by: string, roles: string[], chat: string, id: string, comment?: string): { id: string; state: 'rejected' } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatBudgetError(403, `${by} may not decide it: a person only`);
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatBudgetError(403, 'only the person whose conversation it is rejects it here');
    if (hit.state !== 'waiting') throw new ChatBudgetError(409, `this budget card is ${hit.state} already`);
    const c = this.redact(String(comment ?? '').trim()).slice(0, 300);
    this.o.store.audit({ ...(hit.card.task ? { task: hit.card.task } : {}), actor: by, kind: 'chat.budget.rejected', data: { workspace: this.o.workspace, chat, card: id, by, ...(c ? { why: c } : {}) } });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `${by} rejected the budget change${c ? `: ${c}` : ''}. Nothing changed.`, data: { looks: [], budgetDone: id } });
    return { id, state: 'rejected' };
  }
}

