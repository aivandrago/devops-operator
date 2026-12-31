import { describe, expect, it } from 'vitest';
import type { AgentSchedule, NightAction } from '@devops-operator/resources';
import { type PlanStep } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { OnCall, matchNightAction, nightActionProblems, type OnSignal } from '../src/index.js';

const MIN = 60_000;
const NIGHTS: AgentSchedule = {
  timezone: 'Europe/Amsterdam',
  watch: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '19:00', to: '09:00' }, { days: ['mon'], from: '00:00', to: '09:00' }, { days: ['sat', 'sun'], from: '00:00', to: '24:00' }],
  holidays: { calendars: ['NL'], allDay: true },
  escalate: [{ person: 'anna', channels: ['bell', 'slack'], slack: '#oncall' }, { person: 'ivan', channels: ['bell', 'email'] }],
};
// Wednesday 13 January 2027, 23:00 in Amsterdam: on duty
const NIGHT = Date.parse('2027-01-13T22:00:00Z');
// the same Wednesday, 12:00: off duty
const NOON = Date.parse('2027-01-13T11:00:00Z');

function world(o: { at?: number; schedule?: AgentSchedule; nightActions?: NightAction[]; sendOk?: boolean } = {}) {
  let t = o.at ?? NIGHT;
  const now = () => t;
  const store = memState({ now });
  let signals: OnSignal[] = [];
  const sent: { channel: string; to: string; text: string }[] = [];
  const incidents: OnSignal[] = [];
  const kicked: string[] = [];
  let n = 0;
  const oc = new OnCall({
    store, workspace: 'acme', now,
    agents: () => [{ name: 'sre-oncall', title: 'SRE on call', schedule: o.schedule ?? NIGHTS }],
    signals: async (w) => signals.filter((s) => w.includes(s.watch)),
    incident: (_a, s) => {
      incidents.push(s);
      if (s.task) return { task: s.task, joined: true };
      const key = `OPS-${++n}`;
      store.upsertTask({ key, workspace: 'acme', title: s.title, state: 'Running', playbook: 'investigate' });
      return { task: key, joined: false };
    },
    people: () => [{ name: 'anna', roles: ['admin'], email: 'a@example.test' }, { name: 'ivan', roles: ['admin'] }],
    send: async (channel, to, text) => { sent.push({ channel, to, text }); return o.sendOk === false ? { ok: false, note: 'refused' } : { ok: true }; },
    channels: () => ({ slack: true }),
    nightActions: () => ({ policy: 'default', actions: o.nightActions ?? [] }),
    kick: (k) => kicked.push(k),
    link: (h) => `https://dop.example.test/#${h}`,
  });
  return {
    oc, store, sent, incidents, kicked,
    set: (xs: OnSignal[]) => { signals = xs; },
    at: (x: number) => { t = x; },
    later: (ms: number) => { t += ms; },
    now,
    audit: (kind: string) => store.auditOf([kind]),
  };
}

const CRIT: OnSignal = { id: 'prod:alert:api-down', severity: 'critical', title: 'api is down (5xx 100%)', watch: 'alerts', where: 'shop/api' };
const HIGH: OnSignal = { id: 'prod:probe:slow', severity: 'high', title: 'checkout p99 over 3 s', watch: 'health' };
const LOW: OnSignal = { id: 'task:OPS-9', severity: 'low', title: 'OPS-9 failed: rotate logs', watch: 'failures', task: 'OPS-9' };

describe('on call: rounds and incidents', () => {
  it('a round on duty opens one incident per serious signal and notes the lower ones for the morning', async () => {
    const w = world();
    w.set([CRIT, HIGH, LOW]);
    await w.oc.tick();
    expect(w.incidents.map((s) => s.id)).toEqual([CRIT.id, HIGH.id]);
    expect(w.audit('oncall.incident').map((r) => r.data.task)).toEqual(['OPS-1', 'OPS-2']);
    expect(w.audit('oncall.signal').map((r) => r.data.signal)).toEqual([LOW.id]);
    expect(w.audit('oncall.round')).toHaveLength(1);
    expect(w.audit('oncall.shift').map((r) => r.data.on)).toEqual([true]);
    // the next round within 15 min is not made; after it, the same signals join what is open
    w.later(5 * MIN);
    await w.oc.tick();
    expect(w.audit('oncall.round')).toHaveLength(1);
    w.later(11 * MIN);
    await w.oc.tick();
    expect(w.audit('oncall.round')).toHaveLength(2);
    expect(w.incidents).toHaveLength(2);
    expect(w.audit('oncall.signal')).toHaveLength(1);
  });

  it('off duty it makes no round and pages nobody', async () => {
    const w = world({ at: NOON });
    w.set([CRIT]);
    await w.oc.tick();
    expect(w.audit('oncall.round')).toEqual([]);
    expect(w.audit('oncall.page')).toEqual([]);
    expect(w.audit('oncall.shift').map((r) => r.data.on)).toEqual([false]);
    expect(w.oc.status()[0]).toMatchObject({ agent: 'sre-oncall', line: 'off duty, next shift at 19:00' });
  });

  it('the round every is configurable', async () => {
    const w = world({ schedule: { ...NIGHTS, round: { every: '5m' } } });
    await w.oc.tick();
    w.later(5 * MIN);
    await w.oc.tick();
    expect(w.audit('oncall.round')).toHaveLength(2);
  });
});

describe('on call: escalation', () => {
  it('critical pages the first person at once, every 10 min until acknowledged, then the next person too', async () => {
    const w = world();
    w.set([CRIT]);
    await w.oc.tick();
    let [p] = w.oc.pages();
    expect(p).toMatchObject({ severity: 'critical', status: 'open', task: 'OPS-1' });
    expect(p!.sent).toHaveLength(1);
    expect(p!.sent[0]).toMatchObject({ step: 0, try: 1, people: ['anna'], channels: { bell: 'ok', slack: 'ok' } });
    expect(w.sent).toEqual([{ channel: 'slack', to: '#oncall', text: expect.stringContaining('[dop CRITICAL] api is down (5xx 100%) · task OPS-1 · https://dop.example.test/#task/OPS-1') }]);
    expect(p!.next).toEqual({ at: NIGHT + 10 * MIN, people: ['anna'] });
    // 9 min: not yet
    w.later(9 * MIN);
    await w.oc.tick();
    expect(w.oc.pages()[0]!.sent).toHaveLength(1);
    // 10 and 20 min: again to anna (tries 2 and 3)
    w.later(1 * MIN);
    await w.oc.tick();
    w.later(10 * MIN);
    await w.oc.tick();
    p = w.oc.pages()[0];
    expect(p!.sent.map((s) => [s.step, s.try])).toEqual([[0, 1], [0, 2], [0, 3]]);
    expect(p!.next).toEqual({ at: NIGHT + 30 * MIN, people: ['ivan'] });
    // 30 min: nobody acknowledged, ivan is paged (bell + e-mail: ivan has no address, said so)
    w.later(10 * MIN);
    await w.oc.tick();
    p = w.oc.pages()[0];
    expect(p!.sent.at(-1)).toMatchObject({ step: 1, try: 1, people: ['ivan'], channels: { bell: 'ok', email: 'not sent: no e-mail on the person' } });
    // ivan acknowledges: it stops
    const acked = w.oc.ack(p!.id, 'ivan');
    expect(acked).toMatchObject({ status: 'acked', ackedBy: 'ivan' });
    expect(() => w.oc.ack(p!.id, 'anna')).toThrow(/acknowledged by ivan/);
    const before = w.audit('oncall.page.sent').length;
    w.later(30 * MIN);
    await w.oc.tick();
    expect(w.audit('oncall.page.sent')).toHaveLength(before);
    expect(w.oc.pages()).toEqual([]);
    // the same signal in the next round does not page again while acknowledged
    expect(w.audit('oncall.page')).toHaveLength(1);
  });

  it('high pages only when it is still there after 30 min; lower never pages', async () => {
    const w = world();
    w.set([HIGH, LOW]);
    await w.oc.tick();
    expect(w.oc.pages()).toEqual([]);
    w.later(16 * MIN);
    await w.oc.tick();
    expect(w.oc.pages()).toEqual([]);
    w.later(15 * MIN);
    await w.oc.tick();
    const ps = w.oc.pages();
    expect(ps.map((p) => p.severity)).toEqual(['high']);
    expect(ps[0]!.title).toBe(HIGH.title);
  });

  it('a page whose signal is gone closes by itself', async () => {
    const w = world();
    w.set([CRIT]);
    await w.oc.tick();
    w.set([]);
    w.later(15 * MIN);
    await w.oc.tick();
    const [p] = w.oc.pages({ all: true });
    expect(p).toMatchObject({ status: 'closed', closedWhy: expect.stringContaining('resolved') });
    expect(w.oc.pages()).toEqual([]);
  });

  it('a refused channel says why; the bell still has the page', async () => {
    const w = world({ sendOk: false });
    w.set([CRIT]);
    await w.oc.tick();
    expect(w.oc.pages()[0]!.sent[0]!.channels).toEqual({ bell: 'ok', slack: 'not sent: refused' });
  });

  it('no escalation list: everyone of the profile on the bell', () => {
    const w = world({ schedule: { ...NIGHTS, escalate: undefined } as AgentSchedule });
    expect(w.oc.status()[0]!.escalation).toEqual([{ label: 'everyone (no escalation set)', people: ['anna', 'ivan'], channels: [{ channel: 'bell', ready: true }] }]);
  });

  it('a test page goes to the first person once and is never repeated', async () => {
    const w = world({ at: NOON });
    const p = await w.oc.test('sre-oncall', 'anna');
    expect(p).toMatchObject({ severity: 'test', status: 'open', title: 'Test page from SRE on call, asked by anna' });
    expect(w.sent[0]!.text).toContain('[dop TEST]');
    w.later(60 * MIN);
    await w.oc.tick();
    expect(w.audit('oncall.page.sent')).toHaveLength(1);
    await expect(w.oc.test('nobody', 'anna')).rejects.toThrow(/no schedule/);
  });
});

/** An incident task that waits for a person at its fix step (W1). */
function waitingFix(w: ReturnType<typeof world>, key: string, step: Partial<PlanStep>) {
  w.store.upsertTask({ key, workspace: 'acme', title: 'web crash-loops', state: 'AwaitingApproval', playbook: 'ops-pod-crashloop' });
  const plan = w.store.addPlan(key, [
    { id: 'look', do: 'read the pod and its logs', tier: 'W0' },
    { id: 'restart', do: 'restart the deployment', tier: 'W1', ...step } as PlanStep,
  ]);
  w.store.setStep({ task: key, step: 'look', planVersion: plan.version, tier: 'W0', state: 'done' });
  w.store.setStep({ task: key, step: 'restart', planVersion: plan.version, tier: 'W1', state: 'awaiting-approval' });
  return plan;
}
const RESTART = { change: { action: 'rollout-restart', server: 'cluster', kind: 'deployment', namespace: 'shop', name: 'web' } } as Partial<PlanStep>;
const NA: NightAction = { id: 'restart-web', agent: 'sre-oncall', playbook: 'ops-pod-crashloop', step: 'restart', change: { action: 'rollout-restart', kind: 'deployment', namespace: 'shop', name: 'web' }, why: 'web crash-loops after a node drain; a restart is safe' };

describe('on call: fixes at night', () => {
  it('without a pre-approved action nothing is approved: the fix waits for a person, at night too', async () => {
    const w = world();
    const plan = waitingFix(w, 'OPS-7', RESTART);
    w.set([{ ...CRIT, task: 'OPS-7' }]);
    await w.oc.tick();
    w.later(16 * MIN);
    await w.oc.tick();
    expect(w.store.getApproval('OPS-7', 'restart', plan.version)).toBeUndefined();
    expect(w.store.getTask('OPS-7')!.state).toBe('AwaitingApproval');
    expect(w.audit('oncall.night-action')).toEqual([]);
    expect(w.kicked).toEqual([]);
    // the night report says so, and that it waits
    const r = w.oc.report('sre-oncall')!;
    expect(r.waiting).toEqual([{ task: 'OPS-7', state: 'AwaitingApproval', title: CRIT.title }]);
    expect(r.say).toContain('no fix ran without a person');
  });

  it('a pre-approved night action runs exactly its step while on duty: approved by core, audited, reported at once', async () => {
    const w = world({ nightActions: [NA] });
    const plan = waitingFix(w, 'OPS-7', RESTART);
    w.set([{ ...CRIT, task: 'OPS-7' }]);
    await w.oc.tick();
    const ap = w.store.getApproval('OPS-7', 'restart', plan.version);
    expect(ap).toMatchObject({ decision: 'approved', by: 'dop-oncall', comment: expect.stringContaining('pre-approved night action restart-web (Policy default)') });
    expect(w.audit('approval.approved')[0]!.data).toMatchObject({ step: 'restart', preapproved: 'restart-web', policy: 'default' });
    expect(w.audit('oncall.night-action')[0]!.data).toMatchObject({ action: 'restart-web', task: 'OPS-7', does: 'rollout-restart deployment shop/web' });
    expect(w.kicked).toEqual(['OPS-7']);
    await new Promise((r) => setTimeout(r, 0));
    const notice = w.oc.pages().find((p) => p.severity === 'info');
    expect(notice).toMatchObject({ notice: true, title: 'Ran the pre-approved night action restart-web on OPS-7: rollout-restart deployment shop/web' });
    expect(w.oc.report('sre-oncall')!.actions).toEqual([expect.objectContaining({ id: 'restart-web', task: 'OPS-7' })]);
    // the step of the W0 read is not touched
    expect(w.store.getApproval('OPS-7', 'look', plan.version)).toBeUndefined();
  });

  it('a near miss is not a match: another deployment, another step, X steps, and off duty', async () => {
    const other = world({ nightActions: [NA] });
    waitingFix(other, 'OPS-7', { change: { ...(RESTART.change as object), name: 'api' } } as Partial<PlanStep>);
    other.set([{ ...CRIT, task: 'OPS-7' }]);
    await other.oc.tick();
    expect(other.audit('oncall.night-action')).toEqual([]);
    const day = world({ at: NOON, nightActions: [NA] });
    const plan = waitingFix(day, 'OPS-7', RESTART);
    day.store.audit({ actor: 'dop-oncall', kind: 'oncall.incident', task: 'OPS-7', data: { workspace: 'acme', agent: 'sre-oncall', signal: 'x', task: 'OPS-7', title: 't', severity: 'critical' } });
    await day.oc.tick();
    expect(day.store.getApproval('OPS-7', 'restart', plan.version)).toBeUndefined();
    const step = { id: 'restart', do: 'restart', tier: 'W1', ...RESTART } as PlanStep;
    expect(matchNightAction([NA], 'sre-oncall', 'ops-pod-crashloop', step)?.id).toBe('restart-web');
    expect(matchNightAction([NA], 'other-agent', 'ops-pod-crashloop', step)).toBeUndefined();
    expect(matchNightAction([NA], 'sre-oncall', 'investigate', step)).toBeUndefined();
    expect(matchNightAction([NA], 'sre-oncall', 'ops-pod-crashloop', { ...step, tier: 'X' })).toBeUndefined();
    const cmd: NightAction = { id: 'tmp', playbook: 'ops-disk-space', step: 'clean', commands: ['find /var/tmp/build -mindepth 1 -delete'], why: 'build scratch' };
    const run = { id: 'clean', do: 'clean', tier: 'W1', run: { server: 'box', commands: ['find /var/tmp/build -mindepth 1 -delete'] } } as PlanStep;
    expect(matchNightAction([cmd], 'sre-oncall', 'ops-disk-space', run)?.id).toBe('tmp');
    expect(matchNightAction([cmd], 'sre-oncall', 'ops-disk-space', { ...run, run: { server: 'box', commands: ['find /var/tmp -mindepth 1 -delete'] } })).toBeUndefined();
    expect(nightActionProblems([cmd, cmd]).join(' ')).toContain('twice');
  });
});

describe('on call: the night report and who is on duty', () => {
  it('in the morning, the last watch: rounds, incidents, pages, notes, what waits', async () => {
    const w = world();
    w.set([CRIT, LOW]);
    await w.oc.tick();
    w.oc.ack(w.oc.pages()[0]!.id, 'anna');
    w.later(20 * MIN);
    await w.oc.tick();
    // Thursday 09:30: off duty
    w.at(Date.parse('2027-01-14T08:30:00Z'));
    await w.oc.tick();
    const r = w.oc.report('sre-oncall')!;
    expect(r).toMatchObject({ running: false, rounds: 2, from: Date.parse('2027-01-13T18:00:00Z'), to: Date.parse('2027-01-14T08:00:00Z') });
    expect(r.incidents).toEqual([expect.objectContaining({ signal: CRIT.id, task: 'OPS-1', state: 'Running' })]);
    expect(r.pages).toEqual([expect.objectContaining({ severity: 'critical', status: 'acked', ackedBy: 'anna' })]);
    expect(r.notes).toEqual([expect.objectContaining({ title: LOW.title })]);
    expect(r.say).toMatch(/^SRE on call, last watch \(19:00–09:00\): 2 rounds; 1 incident/);
    expect(r.say).toContain('1 lower signal for the morning');
    expect(w.oc.reports()).toHaveLength(1);
  });

  it('who is on duty, in English and in Russian', () => {
    const w = world();
    expect(w.oc.whoWords()).toBe('SRE on call is on duty now until Thu 09:00; it pages anna, then ivan.');
    expect(w.oc.whoWords(true)).toBe('SRE on call дежурит сейчас до Thu 09:00; будит: anna, затем ivan.');
    w.at(NOON);
    expect(w.oc.whoWords()).toContain('is off duty; its next shift starts at 19:00');
  });
});
