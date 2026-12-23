/**
 * Changes in the own cluster (SPEC §5.10.11): restart, scale and roll back, as approved plan steps that core makes.
 * This decides whether one change may be proposed at all and its tier. The namespaces come from the kubernetes
 * ToolServer's `changes`; nothing outside them, and never a cluster-wide object.
 */
import { globMatch, type Changes, type Tier } from '@devops-operator/resources';

export const CHANGE_ACTIONS = ['rollout-restart', 'scale', 'rollout-undo'] as const;
export type ChangeAction = (typeof CHANGE_ACTIONS)[number];
export const CHANGE_KINDS = ['deployment', 'statefulset', 'daemonset'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ChangeRequest {
  action: string;
  kind: string;
  namespace: string;
  name: string;
  replicas?: number;
}

export type ChangeDecision =
  | { ok: true; tier: Tier; env: string; production: boolean; reason: string }
  | { ok: false; reason: string };

/** Replica bounds when the server names none: never to zero by accident, never a hundred by a typo. */
export const REPLICAS_DEFAULT = { min: 1, max: 10 } as const;

const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

export function decideChange(changes: Changes | undefined, c: ChangeRequest): ChangeDecision {
  const no = (reason: string): ChangeDecision => ({ ok: false, reason });
  if (!changes) return no('this kubernetes server allows no changes (it has no spec.changes)');
  if (!(CHANGE_ACTIONS as readonly string[]).includes(c.action)) return no(`"${c.action}" is not a change core makes (${CHANGE_ACTIONS.join(', ')})`);
  if (!(CHANGE_KINDS as readonly string[]).includes(c.kind)) return no(`only a deployment, statefulset or daemonset can be changed, not "${c.kind}"`);
  if (!c.namespace || !NAME.test(c.namespace)) return no('a change needs its namespace: nothing cluster-wide is changed');
  if (!NAME.test(c.name ?? '')) return no(`"${c.name}" is not a valid name`);
  if (c.action === 'rollout-undo' && c.kind !== 'deployment') return no('only a deployment can be rolled back to its previous revision');
  if (c.action === 'scale' && c.kind === 'daemonset') return no('a daemonset runs one pod per node and cannot be scaled');
  const ns = changes.namespaces.find((x) => x.namespace === c.namespace);
  if (!ns) return no(`namespace ${c.namespace} is not one where changes are allowed (${changes.namespaces.map((x) => x.namespace).join(', ')})`);
  if (ns.objects && !ns.objects.some((g) => globMatch(g, `${c.kind}/${c.name}`))) return no(`${c.kind}/${c.name} is not among the objects that may be changed in ${c.namespace}`);
  if (c.action === 'scale') {
    const min = changes.replicas?.min ?? REPLICAS_DEFAULT.min;
    const max = changes.replicas?.max ?? REPLICAS_DEFAULT.max;
    if (c.replicas === undefined || !Number.isInteger(c.replicas)) return no('scale needs a whole number of replicas');
    if (c.replicas < min || c.replicas > max) return no(`${c.replicas} replicas is outside the allowed ${min}–${max}`);
  } else if (c.replicas !== undefined) return no('replicas is only for scale');
  const production = ns.production !== false;
  // a roll back brings old code back, wherever it is: always a person and a second one
  const tier: Tier = c.action === 'rollout-undo' || production ? 'W1' : 'W0';
  const reason = c.action === 'rollout-undo' ? 'a roll back is W1 everywhere' : production ? `${c.namespace} is production: W1` : `${c.namespace} is not production: W0`;
  return { ok: true, tier, env: ns.environment, production, reason };
}

/**
 * A change of an operator's settings (its TuningPolicy, AlertScope or NetworkScope spec), proposed from its dashboard.
 * The namespace is the object's own, or the operator's for an object without one. It must be listed in `changes`, and
 * with no `objects` list there (those name apps objects only). Always W1: the one who proposes never approves it.
 */
export function decideSettingsChange(changes: Changes | undefined, namespace: string): ChangeDecision {
  const no = (reason: string): ChangeDecision => ({ ok: false, reason });
  if (!changes) return no('changes are off for this cluster: no kubernetes tool server has spec.changes');
  if (!namespace || !NAME.test(namespace)) return no('a change needs its namespace: nothing cluster-wide is changed');
  const ns = changes.namespaces.find((x) => x.namespace === namespace);
  if (!ns) return no(`namespace ${namespace} is not one where changes are allowed (${changes.namespaces.map((x) => x.namespace).join(', ')})`);
  if (ns.objects) return no(`only ${ns.objects.join(', ')} may be changed in ${namespace}: the settings of an operator are not among them`);
  return { ok: true, tier: 'W1', env: ns.environment, production: ns.production !== false, reason: 'the settings of an operator are W1 everywhere: a second person approves' };
}
