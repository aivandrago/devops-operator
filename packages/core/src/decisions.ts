/**
 * Decisions (SPEC §5.15): a question that needs a person of the profile, asked by an MCP token (`decisions:ask`) and
 * answered in the dashboard's Inbox.
 *
 * - A decision has a title, the question in plain words, context (markdown with links), 0 or 2–4 options (exactly one
 *   recommended), free text when allowed, an urgency (the chat's colours), who may answer, a due date, tags, a product.
 * - Only a person signed in to the dashboard answers: an MCP token or a Hyperhands seat never (seats.ts), an API token
 *   never (it is a script), and the asker never, also not through a person token of the same name.
 * - Who may answer: the names or roles the decision lists; else the role `owner`, the Policy's W1 approvers and the
 *   solo owner; when the profile names none of them, anyone signed in.
 * - Every ask, answer, cancel and refused answer is in the audit (`decision.*`).
 * - A client waits for an answer cheaply: `wait()` resolves at the next change (or after the time given), without polling
 *   the database in a loop.
 */
import type { DecisionRecord, DecisionOption, DecisionStatus, DecisionUrgency, StateStore } from '@devops-operator/state';
import { isSeat } from './seats.js';

export const DECISION_URGENCY: DecisionUrgency[] = ['critical', 'high', 'medium', 'low'];
export const DECISION_STATUS: DecisionStatus[] = ['open', 'answered', 'cancelled'];
/** Longest wait of one request (s): below the 100 s that proxies in front of core allow. */
export const DECISION_MAX_WAIT = 50;
/** Open decisions one asker may have at once. */
const OPEN_PER_ASKER = 50;

export class DecisionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface DecisionAsk {
  title: string;
  question: string;
  context?: string;
  options?: { label: string; description?: string; recommended?: boolean }[];
  allowText?: boolean;
  urgency?: DecisionUrgency;
  answerers?: string[];
  /** ISO date or date-time, or ms. */
  due?: string | number;
  tags?: string[];
  product?: string;
  /** The asker's own key: asking again with it gives back the decision made the first time. */
  key?: string;
}

/** A decision as a client or the dashboard sees it. */
export interface DecisionView extends Omit<DecisionRecord, 'workspace' | 'history'> {
  /** Every outcome, oldest first, with the label of the option chosen. */
  history: (DecisionRecord['history'][number] & { label?: string })[];
  /** The option chosen, by its label (the answer's own text is `answer.text`). */
  chosen?: string;
  /** Who may answer it, as the profile decides now. */
  mayAnswer: string[];
  /** Only for a person's view: may this person answer it (open), or change or reopen it (decided). */
  you?: boolean;
}

export interface DecisionsOptions {
  store: StateStore;
  workspace: string;
  /** The default answerers besides the role `owner`: the Policy's W1 approvers and the solo owner, read at each use. */
  defaults: () => string[];
  now?: () => number;
}

const str = (v: unknown, name: string, max: number, required: boolean): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new DecisionError(400, `${name} is needed`); return undefined; }
  if (typeof v !== 'string') throw new DecisionError(400, `${name} is a string`);
  const t = v.trim();
  if (!t) { if (required) throw new DecisionError(400, `${name} is needed`); return undefined; }
  if (t.length > max) throw new DecisionError(400, `${name} is at most ${max} characters`);
  return t;
};
const words = (v: unknown, name: string, max: number, each: number): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !x.trim() || x.trim().length > each)) throw new DecisionError(400, `${name}: at most ${max} strings of up to ${each} characters`);
  return [...new Set((v as string[]).map((x) => x.trim()))];
};

/** Text compared loosely: case, spaces and end punctuation do not count. */
const loose = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.,;:!?…]+$/u, '').trim();
/** The answer only repeats the decision's own words (its question, context, title or an option), or a hint of the page. */
function echoes(d: DecisionRecord, text: string): boolean {
  const t = loose(text);
  const own = [d.title, d.question, d.context ?? '', ...d.options.flatMap((o) => [o.label, o.description ?? '']),
    'your answer', 'in your own words (optional with an option, or instead of one)', 'write the answer first'];
  return own.some((x) => x && loose(x) === t);
}

export class Decisions {
  private readonly now: () => number;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly o: DecisionsOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Checks an ask and makes the decision (or gives the one made before under the same key). */
  ask(by: string, a: DecisionAsk): { decision: DecisionView; created: boolean } {
    const title = str(a.title, 'title', 200, true)!;
    const question = str(a.question, 'question', 4000, true)!;
    const context = str(a.context, 'context', 20_000, false);
    const product = str(a.product, 'product', 80, false);
    const key = str(a.key, 'key', 120, false);
    const allowText = a.allowText === undefined ? false : a.allowText === true ? true : a.allowText === false ? false : (() => { throw new DecisionError(400, 'allow_text is true or false'); })();
    const urgency = a.urgency ?? 'medium';
    if (!DECISION_URGENCY.includes(urgency)) throw new DecisionError(400, `urgency is one of ${DECISION_URGENCY.join(', ')}`);
    const raw = a.options ?? [];
    if (!Array.isArray(raw)) throw new DecisionError(400, 'options is a list');
    if (raw.length === 1 || raw.length > 4) throw new DecisionError(400, 'options: 2 to 4, or none when the answer is free text');
    if (!raw.length && !allowText) throw new DecisionError(400, 'a decision without options needs allow_text: true');
    const options: DecisionOption[] = raw.map((x, i) => {
      if (!x || typeof x !== 'object') throw new DecisionError(400, `option ${i + 1} is an object`);
      const label = str(x.label, `option ${i + 1} label`, 120, true)!;
      const description = str(x.description, `option ${i + 1} description`, 1000, false);
      if (x.recommended !== undefined && typeof x.recommended !== 'boolean') throw new DecisionError(400, `option ${i + 1} recommended is true or false`);
      return { id: String(i + 1), label, ...(description ? { description } : {}), ...(x.recommended ? { recommended: true } : {}) };
    });
    if (options.length && options.filter((x) => x.recommended).length !== 1) throw new DecisionError(400, 'exactly one option is recommended');
    if (new Set(options.map((x) => x.label.toLowerCase())).size !== options.length) throw new DecisionError(400, 'two options have the same label');
    const answerers = words(a.answerers, 'answerers', 20, 64);
    if (answerers.some(isSeat)) throw new DecisionError(400, 'an MCP token or the Hyperhands service never answers a decision: answerers are people or roles');
    const tags = words(a.tags, 'tags', 10, 40);
    let due: number | undefined;
    if (a.due !== undefined && a.due !== null && a.due !== '') {
      due = typeof a.due === 'number' ? a.due : Date.parse(String(a.due));
      if (!Number.isFinite(due) || due < Date.UTC(2020, 0, 1) || due > this.now() + 5 * 365 * 86_400_000) throw new DecisionError(400, 'due is an ISO date, e.g. 2026-12-24 or 2026-12-24T12:00:00Z');
    }
    if (!key && this.o.store.listDecisions({ workspace: this.o.workspace, status: 'open', createdBy: by, limit: OPEN_PER_ASKER + 1 }).length >= OPEN_PER_ASKER) {
      throw new DecisionError(429, `${by} has ${OPEN_PER_ASKER} open decisions already: cancel some first`);
    }
    const r = this.o.store.addDecision({
      workspace: this.o.workspace, title, question, options, allowText, urgency, answerers, createdBy: by, tags,
      ...(context ? { context } : {}), ...(due !== undefined ? { due } : {}), ...(product ? { product } : {}), ...(key ? { once: key } : {}),
    });
    if (r.created) {
      this.o.store.audit({ actor: by, kind: 'decision.asked', data: { id: r.decision.id, title, urgency, options: options.length, allowText, answerers, ...(due !== undefined ? { due } : {}), ...(tags.length ? { tags } : {}), ...(product ? { product } : {}) } });
      this.changed();
    }
    return { decision: this.view(r.decision), created: r.created };
  }

  /** Who may answer this decision: its own list, else `owner` and the profile's defaults; empty means anyone signed in. */
  answerers(d: Pick<DecisionRecord, 'answerers'>): string[] {
    if (d.answerers.length) return d.answerers;
    const more = this.o.defaults().filter((x) => x && !isSeat(x));
    return more.length ? [...new Set(['owner', ...more])] : [];
  }

  /** Why this person may not answer, or undefined when they may. `dashboard`: signed in to the dashboard (not an API token). */
  whyNot(d: DecisionRecord, by: string, roles: string[], dashboard: boolean): string | undefined {
    if (isSeat(by) || roles.some(isSeat)) return `${by} may not answer: decisions are answered by the profile's own people, never by an MCP token or the Hyperhands service`;
    if (!dashboard) return 'a decision is answered in the dashboard by a person signed in there, not with an API token';
    const asker = d.createdBy.replace(/^(mcp|hyperhands):/i, '');
    if (by === d.createdBy || by.toLowerCase() === asker.toLowerCase()) return `${by} asked this question and cannot answer it`;
    const list = this.answerers(d);
    if (list.length && ![by, ...roles].some((r) => list.includes(r))) return `${by} may not answer this decision (${list.join(', ')} may)`;
    return undefined;
  }

  view(d: DecisionRecord, viewer?: { by: string; roles: string[]; dashboard: boolean }): DecisionView {
    const { workspace: _w, ...rest } = d;
    const chosen = d.answer?.option ? d.options.find((x) => x.id === d.answer!.option)?.label : undefined;
    const label = (o?: string) => (o ? d.options.find((x) => x.id === o)?.label : undefined);
    const history = d.history.map((e) => ({ ...e, ...(label(e.option) ? { label: label(e.option) } : {}) }));
    // `you`: this person may answer it while open, and change or reopen it once decided
    return { ...rest, history, ...(chosen ? { chosen } : {}), mayAnswer: this.answerers(d), ...(viewer ? { you: !this.whyNot(d, viewer.by, viewer.roles, viewer.dashboard) } : {}) };
  }

  get(id: number): DecisionRecord {
    const d = Number.isInteger(id) && id > 0 ? this.o.store.getDecision(id) : undefined;
    if (!d || d.workspace !== this.o.workspace) throw new DecisionError(404, `no decision ${id} in this profile`);
    return d;
  }

  list(f: { status?: DecisionStatus | 'all'; since?: number; createdBy?: string; limit?: number } = {}): DecisionRecord[] {
    const status = f.status && f.status !== 'all' ? f.status : undefined;
    if (status && !DECISION_STATUS.includes(status)) throw new DecisionError(400, `status is one of ${DECISION_STATUS.join(', ')} or all`);
    return this.o.store.listDecisions({ workspace: this.o.workspace, ...(status ? { status } : {}), ...(f.since !== undefined ? { since: f.since } : {}), ...(f.createdBy ? { createdBy: f.createdBy } : {}), limit: f.limit ?? 200 });
  }

  /** How many open decisions this person may answer (the Inbox count). */
  openFor(by: string, roles: string[], dashboard: boolean): number {
    return this.list({ status: 'open', limit: 1000 }).filter((d) => !this.whyNot(d, by, roles, dashboard)).length;
  }

  /**
   * Answers an open decision; with `change`, gives an answered one a new answer (the earlier one stays in the history).
   * No time limit: whoever may answer it may change it.
   */
  answer(id: number, by: string, roles: string[], dashboard: boolean, a: { option?: unknown; text?: unknown; change?: unknown }): DecisionView {
    const d = this.get(id);
    const refuse = (status: number, why: string): never => {
      this.o.store.audit({ actor: by, kind: 'decision.refused', data: { id, why: why.slice(0, 300) } });
      throw new DecisionError(status, why);
    };
    const why = this.whyNot(d, by, roles, dashboard);
    if (why) refuse(403, why);
    const change = a.change === true;
    if (change && d.status !== 'answered') throw new DecisionError(409, `decision ${id} is ${d.status}: only an answered decision gets a new answer${d.status === 'cancelled' ? ' (reopen it first)' : ''}`);
    if (!change && d.status !== 'open') throw new DecisionError(409, `decision ${id} is ${d.status} already${d.status === 'answered' ? ': change the answer instead' : ''}`);
    const text = str(a.text, 'text', 4000, false);
    if (text && echoes(d, text)) throw new DecisionError(400, 'write the answer in your own words: this text is the question\'s own (its question, context or an option)');
    let option: string | undefined;
    if (a.option !== undefined && a.option !== null && a.option !== '') {
      const o = String(a.option);
      option = d.options.find((x) => x.id === o || x.label === o)?.id;
      if (!option) throw new DecisionError(400, `decision ${id} has no option ${o.slice(0, 60)}`);
    }
    if (!option && !text) throw new DecisionError(400, d.options.length ? 'pick an option' + (d.allowText ? ' or write an answer' : '') : 'write an answer');
    if (!option && !d.allowText) throw new DecisionError(400, 'this decision takes one of its options');
    if (change && (d.answer?.option ?? '') === (option ?? '') && (d.answer?.text ?? '') === (text ?? '')) throw new DecisionError(400, 'this is the answer it has already');
    const done = this.o.store.answerDecision(id, { by, ...(option ? { option } : {}), ...(text ? { text } : {}) }, { change });
    if (!done) throw new DecisionError(409, `decision ${id} was answered, changed or cancelled a moment ago: look again`);
    const label = (o?: string) => d.options.find((x) => x.id === o)?.label;
    this.o.store.audit({ actor: by, kind: change ? 'decision.changed' : 'decision.answered', data: { id, title: d.title, asker: d.createdBy, revision: done.revision,
      ...(option ? { option, label: label(option) } : {}), ...(text ? { text: text.slice(0, 4000) } : {}),
      ...(change ? { before: { by: d.answeredBy, at: d.answeredAt, ...(d.answer?.option ? { option: d.answer.option, label: label(d.answer.option) } : {}), ...(d.answer?.text ? { text: d.answer.text.slice(0, 4000) } : {}) } } : {}) } });
    this.changed();
    return this.view(done);
  }

  /** An answered or cancelled decision is open again (a person changed their mind, or "Not needed" is undone); a reason is needed. */
  reopen(id: number, by: string, roles: string[], dashboard: boolean, reason: unknown): DecisionView {
    const d = this.get(id);
    const why = this.whyNot(d, by, roles, dashboard);
    if (why) { this.o.store.audit({ actor: by, kind: 'decision.refused', data: { id, why: why.slice(0, 300), reopen: true } }); throw new DecisionError(403, why); }
    if (d.status === 'open') throw new DecisionError(409, `decision ${id} is open already`);
    const r = str(reason, 'reason', 1000, true)!;
    const done = this.o.store.reopenDecision(id, { by, reason: r });
    if (!done) throw new DecisionError(409, `decision ${id} changed a moment ago: look again`);
    this.o.store.audit({ actor: by, kind: 'decision.reopened', data: { id, title: d.title, asker: d.createdBy, revision: done.revision, was: d.status, reason: r } });
    this.changed();
    return this.view(done);
  }

  /** The asker withdraws its own question (or a person who may answer it sets it aside). */
  cancel(id: number, by: string, reason: string | undefined, may: (d: DecisionRecord) => string | undefined): DecisionView {
    const d = this.get(id);
    const why = may(d);
    if (why) { this.o.store.audit({ actor: by, kind: 'decision.refused', data: { id, why: why.slice(0, 300), cancel: true } }); throw new DecisionError(403, why); }
    if (d.status !== 'open') throw new DecisionError(409, `decision ${id} is ${d.status} already`);
    const r = str(reason, 'reason', 1000, false);
    const done = this.o.store.cancelDecision(id, { by, ...(r ? { reason: r } : {}) });
    if (!done) throw new DecisionError(409, `decision ${id} was answered or cancelled a moment ago`);
    this.o.store.audit({ actor: by, kind: 'decision.cancelled', data: { id, title: d.title, ...(r ? { reason: r } : {}) } });
    this.changed();
    return this.view(done);
  }

  /** Resolves at the next change of any decision, or after `ms` (false then). */
  wait(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (ms <= 0 || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (v: boolean) => { clearTimeout(timer); this.waiters.delete(wake); signal?.removeEventListener('abort', stop); resolve(v); };
      const wake = () => done(true);
      const stop = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      this.waiters.add(wake);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  /** Waits until `test` gives something or the time is up; checks again after each change. */
  async until<T>(test: () => T | undefined, seconds: number, signal?: AbortSignal): Promise<T | undefined> {
    // real time: a test's frozen clock must not make a wait endless
    const end = Date.now() + Math.max(0, Math.min(seconds, DECISION_MAX_WAIT)) * 1000;
    for (;;) {
      const v = test();
      if (v !== undefined) return v;
      const left = end - Date.now();
      if (left <= 0 || signal?.aborted) return undefined;
      await this.wait(left, signal);
    }
  }

  /** Something changed: every waiter looks again. */
  changed(): void {
    for (const w of [...this.waiters]) w();
  }
}
