/**
 * One Gitea connection per profile (owner 2026-12-29): a profile that has a read-only gitea ToolServer next to one
 * with write tools (the old pair "gitea" with comment, labels and issue_state, "gitea-dop" that only reads, each with
 * its own Credential) is read as ONE server with levels: the agents of the read-only one are granted the other, with
 * the same allow list, so the level of each agent picks its subset of tools (Read, Write, W1-ask).
 *
 * A migration on load: the documents as written are not changed (old YAML still reads), the catalogue holds the merged
 * form, and the next save of a resource writes it. Idempotent: a merged profile has one gitea server. It never weakens:
 *
 * - every allow list stays as it was (a read-only server's tools are all tools of tier R of the other one, or nothing
 *   is merged), so no agent gets a tool it did not have;
 * - the merged credential lists what both read, and every grant is narrowed (spec.tools[].repositories) to what it
 *   could read before, so no agent reads a repository it could not; writeRepositories stay the writing credential's;
 * - a read-only server with a sign-in of its own (another stored token) that reads nothing the writing credential does
 *   not list already is a narrower token on purpose (a sandbox): it stays;
 * - nothing is merged when anything else signs in with the writing credential in a way the wider list would widen
 *   (a playbook step naming it, an agent holding it, another server or a source), when a list has a wildcard a grant
 *   cannot narrow to, or when the read-only server says `dop.hypersurgery.dev/merge: "no"`.
 *
 * What it did and what it left is the catalogue's `migrations` (`GET /api/config/migrations`, per workspace).
 */
import type { Entry } from './loader.js';
import type { Agent, Credential, Playbook, Source, ToolServer } from './kinds.js';
import { canonicalJson, sha256 } from './hash.js';
import { repoInList } from './git-signin.js';

export const MERGE_OPT_OUT = 'dop.hypersurgery.dev/merge';
/** On the merged credential: what it listed before the merge, so a grant saved later is still narrowed to it. */
export const MERGE_READS = 'dop.hypersurgery.dev/merge-reads';

export interface GiteaMerge {
  workspace: string;
  /** The read-only server that is merged, and the one it is merged into. */
  from: string;
  into: string;
  /** The credentials: the read-only server's (kept for what names it), the one the merged server signs in with. */
  credentials: { from: string; into: string };
  /** Repositories the merged credential lists in addition (what the read-only agents read). */
  added: string[];
  /** Each agent whose grant changed: its server before, its allow list (unchanged), its repositories now. */
  agents: { name: string; was: string; allow: string[]; repositories?: string[]; before?: string[] }[];
  /** What a person should check: a token that now reads for more agents, credentials still named elsewhere. */
  notes: string[];
}
export interface GiteaMergeSkip { workspace: string; from: string; into?: string; why: string }
export interface GiteaMergeReport { merged: GiteaMerge[]; skipped: GiteaMergeSkip[] }

type Spec<T> = T extends { spec: infer S } ? S : never;
const GRANT_REPO = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100})?$/;

/** Merge the read-only gitea servers of each workspace into the one with write tools; changes `entries` in place. */
export function mergeGiteaPairs(entries: Entry[]): GiteaMergeReport {
  const report: GiteaMergeReport = { merged: [], skipped: [] };
  const ready = (e: Entry) => e.status === 'Ready' && !!e.resource;
  const wss = [...new Set(entries.filter((e) => e.workspace && e.kind === 'ToolServer').map((e) => e.workspace!))];
  for (const ws of wss) {
    const here = (kind: string) => entries.filter((e) => ready(e) && e.kind === kind && (e.workspace === ws || !e.workspace));
    const spec = <T>(e: Entry) => (e.resource as unknown as { spec: T }).spec;
    const gitea = entries.filter((e) => ready(e) && e.kind === 'ToolServer' && e.workspace === ws && spec<Spec<ToolServer>>(e).type === 'gitea');
    if (gitea.length < 2) continue;
    const writes = (s: Spec<ToolServer>) => s.tools.some((t) => t.tier !== 'R');
    const writers = gitea.filter((e) => writes(spec(e)));
    for (const b of gitea.filter((e) => !writes(spec(e)))) {
      const bs = spec<Spec<ToolServer>>(b);
      const skip = (why: string, into?: string) => report.skipped.push({ workspace: ws, from: b.name, ...(into ? { into } : {}), why });
      if ((b.resource!.metadata as { annotations?: Record<string, string> }).annotations?.[MERGE_OPT_OUT] === 'no') { skip(`${MERGE_OPT_OUT}: "no" on ${b.name}`); continue; }
      const fits = writers.filter((a) => bs.tools.every((t) => spec<Spec<ToolServer>>(a).tools.some((x) => x.name === t.name && x.tier === 'R')));
      if (!fits.length) { skip(writers.length ? `no server with write tools has all its read tools (${writers.map((w) => w.name).join(', ')})` : 'no gitea server with write tools to merge it into'); continue; }
      if (fits.length > 1) { skip(`two servers could take it (${fits.map((f) => f.name).join(', ')})`); continue; }
      const a = fits[0]!;
      const as = spec<Spec<ToolServer>>(a);
      const cred = (n?: string) => (n ? here('Credential').find((e) => e.name === n && e.workspace === ws) : undefined);
      const ca = cred(as.credential), cb = cred(bs.credential);
      if (!ca || spec<Spec<Credential>>(ca).type !== 'gitea-token') { skip(`${a.name} has no gitea-token credential of this profile`, a.name); continue; }
      if (!cb || spec<Spec<Credential>>(cb).type !== 'gitea-token') { skip(`${b.name} has no gitea-token credential of this profile`, a.name); continue; }
      const cas = spec<Spec<Credential>>(ca), cbs = spec<Spec<Credential>>(cb);
      const agents = here('Agent').filter((e) => e.workspace === ws);
      const grantsOf = (srv: string) => agents.flatMap((e) => { const g = (spec<Spec<Agent>>(e).tools ?? []).find((t) => t.server === srv); return g ? [{ e, g }] : []; });
      const onB = grantsOf(b.name), onA = grantsOf(a.name);
      if (onB.some((x) => onA.some((y) => y.e === x.e))) { skip(`an agent has both ${a.name} and ${b.name}`, a.name); continue; }
      if (here('Source').some((e) => (spec<Spec<Source>>(e).toolServers ?? []).includes(b.name))) { skip(`a Source brings ${b.name} with it`, a.name); continue; }
      // what B's agents read: each grant's repositories, else the whole of B's credential
      // what A's credential listed before any merge: kept on it, because a save writes the merged list
      const ann = (ca.resource!.metadata as { annotations?: Record<string, string> }).annotations?.[MERGE_READS];
      const was = ann !== undefined ? ann.split(',').filter(Boolean) : cas.repositories ?? [];
      const reads = [...new Set(onB.flatMap((x) => x.g.repositories ?? cbs.repositories ?? []))];
      const now = cas.repositories ?? [];
      const added = reads.filter((r) => !repoInList(now, r));
      // a sign-in of its own that reads only what the writing one lists already: a narrower token kept on purpose
      // (a sandbox); merging it would hand its agents the wider token, so it stays
      const ownToken = JSON.stringify(cbs.source ?? null) !== JSON.stringify(cas.source ?? null);
      if (ownToken && ann === undefined && (cbs.repositories ?? []).length && !added.length) { skip(`${cb.name} is a sign-in of its own that only reads what ${ca.name} lists too: a narrower token, kept`, a.name); continue; }
      const wider = [...now, ...added].filter((r) => !repoInList(was, r));
      const lists = [...was, ...(cbs.repositories ?? [])];
      if (lists.some((r) => !GRANT_REPO.test(r)) && (added.length || onB.some((x) => !x.g.repositories))) { skip(`a repository list has a wildcard (${lists.filter((r) => !GRANT_REPO.test(r)).join(', ')}): a grant cannot be narrowed to it`, a.name); continue; }
      // a wider list must not widen anything else that signs in with A's credential
      if (wider.length && ann === undefined) {
        const users: string[] = [];
        for (const p of here('Playbook')) for (const s of spec<Spec<Playbook>>(p).steps) if (s.checkout?.credential === ca.name || s.output?.credential === ca.name) users.push(`Playbook ${p.name} (step ${s.id})`);
        for (const e of agents) if ((spec<Spec<Agent>>(e).credentials ?? []).includes(ca.name)) users.push(`Agent ${e.name}`);
        for (const e of here('ToolServer')) if (e !== a && spec<Spec<ToolServer>>(e).credential === ca.name) users.push(`ToolServer ${e.name}`);
        for (const e of here('Source')) if ((spec<{ credential?: string }>(e)).credential === ca.name) users.push(`Source ${e.name}`);
        if (users.length) { skip(`${ca.name} would list ${added.join(', ')} more, and ${users.join(', ')} signs in with it`, a.name); continue; }
      }
      // B's agents: what they may write in through their own steps must not grow (writeRepositories stay A's)
      const gain = (cas.writeRepositories ?? []).filter((r) => repoInList(reads, r) && !repoInList(cbs.writeRepositories ?? [], r));
      const inheritB = here('Playbook').some((p) => onB.some((x) => spec<Spec<Playbook>>(p).agent === x.e.name) && spec<Spec<Playbook>>(p).steps.some((s) => s.output && !s.output.credential && s.output.host === 'gitea'));
      if (gain.length && inheritB) { skip(`the agents of ${b.name} would write in ${gain.join(', ')} through their playbooks' outputs`, a.name); continue; }

      // apply: the credential lists both, each grant is narrowed to what it read, B's grants move to A
      const m: GiteaMerge = { workspace: ws, from: b.name, into: a.name, credentials: { from: cb.name, into: ca.name }, added, agents: [], notes: [] };
      const touched = new Set<Entry>();
      if (added.length) { cas.repositories = [...now, ...added]; touched.add(ca); }
      if (wider.length && ann === undefined) {
        const md = ca.resource!.metadata as { annotations?: Record<string, string> };
        md.annotations = { ...(md.annotations ?? {}), [MERGE_READS]: was.join(',') };
        touched.add(ca);
      }
      for (const { e, g } of onA) {
        if (!wider.length || g.repositories?.length) continue;
        g.repositories = [...was];
        touched.add(e);
        m.agents.push({ name: e.name, was: a.name, allow: [...g.allow], repositories: g.repositories });
      }
      for (const { e, g } of onB) {
        const before = g.repositories ? [...g.repositories] : undefined;
        g.server = a.name;
        const want = g.repositories ?? cbs.repositories ?? [];
        const all = cas.repositories ?? [];
        // narrowed unless it reads all the merged credential lists
        if (!(want.length === all.length && all.every((r) => repoInList(want, r)))) g.repositories = [...want]; else delete g.repositories;
        touched.add(e);
        m.agents.push({ name: e.name, was: b.name, allow: [...g.allow], ...(g.repositories ? { repositories: g.repositories } : {}), ...(before ? { before } : {}) });
      }
      if (onB.length) m.notes.push(`${onB.map((x) => x.e.name).join(', ')} now read${onB.length === 1 ? 's' : ''} with the token of ${ca.name} (was ${cb.name}): it must see ${reads.join(', ')} on the same Gitea server`);
      const named = [
        ...here('Playbook').flatMap((p) => spec<Spec<Playbook>>(p).steps.filter((s) => s.checkout?.credential === cb.name || s.output?.credential === cb.name).map((s) => `Playbook ${p.name} (step ${s.id})`)),
        ...here('Intake').filter((e) => spec<{ credential?: string }>(e).credential === cb.name).map((e) => `Intake ${e.name}`),
        ...here('Service').filter((e) => JSON.stringify(spec(e)).includes(`"credential":"${cb.name}"`)).map((e) => `Service ${e.name}`),
      ];
      m.notes.push(named.length ? `Credential ${cb.name} stays: ${named.join(', ')} still sign${named.length === 1 ? 's' : ''} in with it, as before` : `Credential ${cb.name} is no longer used by a tool server`);
      for (const e of touched) if (e.kind !== 'Agent') e.hash = sha256(canonicalJson(e.resource));
      entries.splice(entries.indexOf(b), 1);
      report.merged.push(m);
    }
  }
  return report;
}
