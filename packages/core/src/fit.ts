/**
 * Which playbooks triage may offer for a ticket (SPEC §7): before the model is asked, core leaves out the playbooks that
 * cannot work for the ticket's intake. A Gitea ticket is not offered a playbook whose agent only has GitHub tools and a
 * GitHub App: its every command would be refused. Code only, no tokens.
 *
 * - An Intake with `spec.playbooks` pins the list: only those (that exist) are offered, whatever they target.
 * - Otherwise a playbook's providers are its `spec.providers`, or derived from its agent's ToolServers and Credentials
 *   and its steps' output and checkout hosts. A playbook without any is provider-neutral and always offered.
 * - Code hosts (github, gitea, gitlab, bitbucket): a ticket from a Gitea intake is offered only playbooks that work
 *   with Gitea, or with no code host at all. Trackers (jira, linear): a Jira ticket is not offered a Linear-only one.
 *   A Jira or Linear ticket is offered playbooks of any code host: the repository lives elsewhere than the ticket.
 */
import type { Agent, Catalogue, Credential, Intake, Playbook, Provider, ToolServer } from '@devops-operator/resources';

const CODE_HOSTS: Provider[] = ['github', 'gitea', 'gitlab', 'bitbucket'];
const TRACKERS: Provider[] = ['jira', 'linear'];
const SHOWN: Record<Provider, string> = { github: 'GitHub', gitea: 'Gitea', gitlab: 'GitLab', bitbucket: 'Bitbucket', jira: 'Jira', linear: 'Linear' };

const BY_CREDENTIAL: Partial<Record<Credential['spec']['type'], Provider>> = {
  'github-app': 'github', 'github-token': 'github', 'gitea-token': 'gitea', 'bitbucket-token': 'bitbucket', 'atlassian-token': 'jira', 'linear-token': 'linear',
};
const BY_INTAKE: Partial<Record<Intake['spec']['type'], Provider>> = { jira: 'jira', linear: 'linear', gitea: 'gitea' };

export interface Offer {
  offered: string[];
  leftOut: { playbook: string; why: string }[];
  /** The Intake whose `spec.playbooks` pinned the list. */
  pinned?: string;
  /** The intake the ticket came from and its provider, when known. */
  intake?: { name: string; type: string; provider?: Provider };
}

/** The providers of a playbook and where they come from (declared or derived). */
export function playbookProviders(cat: Catalogue, workspace: string, name: string): { providers: Provider[]; declared: boolean } {
  const pb = cat.find('Playbook', name, workspace)?.resource as Playbook | undefined;
  if (!pb) return { providers: [], declared: false };
  if (pb.spec.providers) return { providers: [...pb.spec.providers], declared: true };
  const out = new Set<Provider>();
  const cred = (n?: string) => {
    if (!n || n === 'from-environment') return;
    const c = cat.find('Credential', n, workspace)?.resource as Credential | undefined;
    const p = c ? BY_CREDENTIAL[c.spec.type] : undefined;
    if (p) out.add(p);
  };
  const agent = cat.find('Agent', pb.spec.agent, workspace)?.resource as Agent | undefined;
  for (const t of agent?.spec.tools ?? []) {
    const srv = cat.find('ToolServer', t.server, workspace)?.resource as ToolServer | undefined;
    if (!srv) continue;
    if (srv.spec.type === 'gitea') out.add('gitea');
    cred(srv.spec.credential);
  }
  for (const c of agent?.spec.credentials ?? []) cred(c);
  for (const s of pb.spec.steps) {
    if (s.output?.host) out.add(s.output.host);
    if (s.checkout?.host) out.add(s.checkout.host);
    cred(s.output?.credential);
    cred(s.checkout?.credential);
  }
  return { providers: [...out], declared: false };
}

/** Why a playbook with these providers does not fit a ticket of this provider; undefined when it fits. */
export function misfit(ticket: Provider | undefined, providers: Provider[]): string | undefined {
  if (!ticket || !providers.length) return undefined;
  const list = (ps: Provider[]) => ps.map((p) => SHOWN[p]).join(', ');
  if (CODE_HOSTS.includes(ticket)) {
    const hosts = providers.filter((p) => CODE_HOSTS.includes(p));
    if (hosts.length && !hosts.includes(ticket)) return `${list(hosts)} tools, ticket from ${SHOWN[ticket]}`;
  }
  if (TRACKERS.includes(ticket)) {
    const trackers = providers.filter((p) => TRACKERS.includes(p));
    if (trackers.length && !trackers.includes(ticket)) return `${list(trackers)} tools, ticket from ${SHOWN[ticket]}`;
  }
  return undefined;
}

/** The intake a ticket came from: the actor of its `ticket` audit row is `<type>:<intake name>`. */
export function intakeOfSource(cat: Catalogue, workspace: string, source: string | undefined): { name: string; spec: Intake['spec'] } | undefined {
  const m = /^(?:jira|linear|gitea|slack):([a-z0-9-]+)$/.exec(source ?? '');
  if (!m) return undefined;
  const i = cat.find('Intake', m[1]!, workspace)?.resource as Intake | undefined;
  return i ? { name: m[1]!, spec: i.spec } : undefined;
}

/** The source of an ops task (Fix on a finding no repository keeps): the actor of its `ticket` audit row. */
export const OPS_SOURCE = 'ops';

/**
 * A playbook for a server or a cluster: its agent has tools on an ssh or a kubernetes ToolServer, and no step opens a
 * pull request or checks out a repository. These are the playbooks an ops task is offered.
 */
export function isOpsPlaybook(cat: Catalogue, workspace: string, name: string): boolean {
  const pb = cat.find('Playbook', name, workspace)?.resource as Playbook | undefined;
  if (!pb) return false;
  if (pb.spec.steps.some((s) => s.output || s.checkout)) return false;
  const agent = cat.find('Agent', pb.spec.agent, workspace)?.resource as Agent | undefined;
  return (agent?.spec.tools ?? []).some((t) => {
    const srv = cat.find('ToolServer', t.server, workspace)?.resource as ToolServer | undefined;
    return srv?.spec.type === 'ssh' || srv?.spec.type === 'kubernetes';
  });
}

/** What a person adds when an ops task finds no playbook. */
export const OPS_PLAYBOOK_HINT = 'Add a server or cluster playbook (Settings → Templates: "Check a server or a cluster", "Clean up a full disk on a server") with an agent that has the ssh or kubernetes tools of that place.';

/**
 * The playbooks triage may offer for a ticket of this intake (none: every playbook of the workspace, by fit). An ops task
 * (`o.ops`) is offered only the server and cluster playbooks.
 */
export function offerFor(cat: Catalogue, workspace: string, all: string[], intake?: { name: string; spec: Intake['spec'] }, o: { ops?: boolean } = {}): Offer {
  if (o.ops) {
    const offered = all.filter((p) => isOpsPlaybook(cat, workspace, p));
    return { offered, leftOut: all.filter((p) => !offered.includes(p)).map((p) => ({ playbook: p, why: 'not a server or cluster playbook (an ops task)' })) };
  }
  const info = intake ? { name: intake.name, type: intake.spec.type, ...(BY_INTAKE[intake.spec.type] ? { provider: BY_INTAKE[intake.spec.type]! } : {}) } : undefined;
  const pins = intake?.spec.playbooks;
  if (pins?.length) {
    const offered = pins.filter((p) => all.includes(p));
    const leftOut = [
      ...all.filter((p) => !pins.includes(p)).map((p) => ({ playbook: p, why: `not in the playbooks of Intake ${intake!.name}` })),
      ...pins.filter((p) => !all.includes(p)).map((p) => ({ playbook: p, why: 'pinned, but not in this workspace' })),
    ];
    return { offered, leftOut, pinned: intake!.name, ...(info ? { intake: info } : {}) };
  }
  const offered: string[] = [];
  const leftOut: Offer['leftOut'] = [];
  for (const p of all) {
    const why = misfit(info?.provider, playbookProviders(cat, workspace, p).providers);
    if (why) leftOut.push({ playbook: p, why }); else offered.push(p);
  }
  return { offered, leftOut, ...(info ? { intake: info } : {}) };
}

/** "Offered: a, b; left out: c (GitHub tools, ticket from Gitea)", for the task page and the audit. */
export function offerText(o: Pick<Offer, 'offered' | 'leftOut' | 'pinned'>): string {
  const left = o.leftOut.length ? `; left out: ${o.leftOut.map((x) => `${x.playbook} (${x.why})`).join(', ')}` : '';
  return `Offered${o.pinned ? ` (pinned by Intake ${o.pinned})` : ''}: ${o.offered.join(', ') || 'none'}${left}`;
}
