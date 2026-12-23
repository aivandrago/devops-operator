/**
 * Links back to the dashboard in what core writes outside (SPEC §5.11.4): a filed ticket points at its finding on
 * Fleet → Findings, a comment on a task's ticket at the task. Only when the Workspace names its public address
 * (`spec.dashboardUrl`); without it there is no link: core never guesses a host name.
 */
import type { Catalogue, Workspace } from '@devops-operator/resources';

const HTTPS = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;

/** The dashboard's public address of a workspace, without a trailing slash; undefined when not set or not https. */
export function dashboardUrl(cat: Catalogue, workspace: string): string | undefined {
  const u = (cat.find('Workspace', workspace)?.resource as Workspace | undefined)?.spec.dashboardUrl;
  return u && HTTPS.test(u) ? u.replace(/\/+$/, '') : undefined;
}

/** The page of a workspace: every profile is served under /w/<workspace>/. */
const page = (base: string, workspace: string) => `${base}/w/${encodeURIComponent(workspace)}/`;

/** A link to a task's page, or undefined. */
export function taskLink(cat: Catalogue, workspace: string, task: string): string | undefined {
  const base = dashboardUrl(cat, workspace);
  return base ? `${page(base, workspace)}#task/${encodeURIComponent(task)}` : undefined;
}

/** A link to a finding on Fleet → Findings (its key), or undefined. */
export function findingLink(cat: Catalogue, workspace: string, finding: string): string | undefined {
  const base = dashboardUrl(cat, workspace);
  return base ? `${page(base, workspace)}#fleet/findings/${encodeURIComponent(finding)}` : undefined;
}

/** A link to a conversation of the chat (it opens beside the Inbox), or undefined. */
export function chatLink(cat: Catalogue, workspace: string, chat: string): string | undefined {
  const base = dashboardUrl(cat, workspace);
  return base ? `${page(base, workspace)}#chat/${encodeURIComponent(chat)}` : undefined;
}

/** The text with the link as its last line; the text alone when there is no link. */
export function withLink(text: string, label: string, link: string | undefined): string {
  return link ? `${text.replace(/\s+$/, '')}\n\n${label}: ${link}` : text;
}
