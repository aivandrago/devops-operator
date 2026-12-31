/**
 * The repositories of a gitea Intake (SPEC §5.20): its list, read as one ordinary one-repository intake each.
 */
import type { Intake } from './kinds.js';
import type { Entry } from './loader.js';
import { canonicalJson, sha256 } from './hash.js';

/** One repository of a gitea (or github) Intake, with what it takes from the Intake filled in (SPEC §5.20.1). */
export interface IntakeRepository {
  repository: string;
  /** The name of the run-time intake it is read as. */
  name: string;
  index: number;
  roles: ('tickets' | 'knowledge' | 'skills' | 'knowledge-base')[];
  /** Role knowledge-base: what is read and where it goes (docs/knowledge-repos.md). */
  knowledge?: NonNullable<NonNullable<Intake['spec']['repositories']>[number]['knowledge']>;
  owner?: string;
  credential?: string;
  labels: string[];
  enabled: boolean;
}

/**
 * The repositories of a gitea Intake: its list, or its one `repository` (named as the Intake); of a github Intake its
 * list (knowledge bases only). Empty for other types.
 */
export function intakeRepositories(intake: Pick<Intake, 'metadata' | 'spec'>): IntakeRepository[] {
  const s = intake.spec;
  if (s.type !== 'gitea' && s.type !== 'github') return [];
  if (s.type === 'github' && !s.repositories) return [];
  const on = s.enabled !== false;
  if (!s.repositories) {
    return s.repository ? [{ repository: s.repository, name: intake.metadata.name, index: -1, roles: ['tickets'], ...(s.credential ? { credential: s.credential } : {}), labels: s.labels ?? [], enabled: on }] : [];
  }
  return s.repositories.map((r, index) => ({
    repository: r.repository, index,
    name: r.as ?? `${intake.metadata.name}-${r.repository.split('/')[1]!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 63).replace(/-+$/, ''),
    roles: r.roles ?? ['tickets'], ...(r.owner ? { owner: r.owner } : {}), ...(r.knowledge ? { knowledge: r.knowledge } : {}),
    ...((r.credential ?? s.credential) ? { credential: r.credential ?? s.credential } : {}),
    labels: r.labels ?? s.labels ?? [], enabled: on && r.enabled !== false,
  }));
}

/**
 * The run-time intakes of a gitea Intake that lists repositories: one per repository with the role tickets, each an
 * ordinary one-repository Intake (its overrides over the Intake's fields). Never saved or exported.
 */
export function expandIntake(e: Entry): Entry[] {
  const doc = e.resource as Intake | undefined;
  if (e.kind !== 'Intake' || !doc || doc.spec.type !== 'gitea' || !doc.spec.repositories) return [];
  const { repositories, repository: _one, ...base } = doc.spec;
  return intakeRepositories(doc).filter((r) => r.roles.includes('tickets')).map((r) => {
    const x = repositories[r.index]!;
    const spec: Intake['spec'] = {
      ...base, repository: r.repository, labels: r.labels,
      ...(r.credential ? { credential: r.credential } : {}),
      ...(x.playbooks ? { playbooks: x.playbooks } : {}), ...(x.environment ? { environment: x.environment } : {}),
      ...(x.coordinator ? { coordinator: x.coordinator } : {}), ...(x.doneStatus ? { doneStatus: x.doneStatus } : {}),
      ...(r.enabled ? {} : { enabled: false }),
    };
    if (r.enabled && spec.enabled === true) delete spec.enabled;
    const resource = { ...doc, metadata: { ...doc.metadata, name: r.name }, spec } as Intake;
    return { kind: 'Intake', name: r.name, ...(e.workspace ? { workspace: e.workspace } : {}), file: e.file, doc: e.doc, resource, status: e.status, errors: [], warnings: [],
      hash: sha256(canonicalJson(resource)), via: e.name, viaIndex: r.index, ...(e.source ? { source: e.source } : {}), ...(e.stale ? { stale: true } : {}) } as Entry;
  });
}

