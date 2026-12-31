# dop link: your credentials stay on your laptop

`dop link` lets dop use your own access (your kube contexts, AWS profiles, gcloud, gh, glab and ssh Hosts) for **your**
tasks, without dop ever holding a copy. While the link runs, the commands of your tasks that need those credentials
run on your laptop, and only their results go to dop. Press Ctrl+C and dop can no longer use them.

The design and the threat model are in [SPEC §9.1.9](SPEC.md).

## Start a link

```sh
dop link https://dop.example.com
```

1. If this terminal is not signed in yet, it signs in first with the device code (as `dop login` does): open the
   address it shows, signed in to the dashboard with your name and one-time code, and confirm the code.
2. It lists what this laptop is signed in to, **by name only**:

   ```text
   This laptop is signed in to (names only; no value is sent to dop):
     1. kubectl:staging              cluster staging, user anna-oidc, namespace shop, current  (~/.kube/config)
     2. kubectl:prod-admin           cluster prod, user cluster-admin  (~/.kube/config)
     3. aws:prod-read                eu-central-1, SSO  (~/.aws/config)
     4. gh:github.com                as anna-dev  (~/.config/gh/hosts.yml)
     5. ssh:bastion                  anna@bastion.example.com, key id_ed25519  (~/.ssh/config)
     -  docker registry ghcr.io      listed only: not offered through a link in this version
   Offer which to dop? numbers (1,3-4), <tool>:* , all, Enter = none:
   ```

   Pick what dop may use: numbers and ranges, a name (`kubectl:staging`), every one of a kind (`aws:*`) or `all`.
   Nothing is offered unless you pick it. Next time, Enter offers the same as last time.
3. The link is up:

   ```text
   Linked to https://dop.example.com as anna, laptop anna@air: 2 credentials (kubectl:staging, aws:prod-read).
   Your tasks' commands with these run here; only their results go to dop. Ctrl+C ends the link.
   14:02:11  PLAT-71 · plan (R)  kubectl:staging  kubectl get pods -n shop  → exit 0, 2.3 KiB, 410 ms
   ```

   Each command shows its task, step and tier as it runs.

4. A command of tier **W1 or higher** asks you first, in this terminal:

   ```text
   14:05:40  PLAT-71 · apply (W1) wants to run with kubectl:staging:
       kubectl rollout restart deploy/web -n shop
     Run it here? [y/N] (no answer in 120 s = no):
   ```

   `y` runs it. Anything else, or no answer in 2 minutes, refuses it, and dop's task is told you said no. This is your
   own check on your own access, after dop's policy and its approvers allowed the step, never instead of them. A
   `dop link` without a terminal (started by a script) refuses such commands.

Without questions (a script, a second terminal tab): `dop link --offer kubectl:staging,aws:prod-read`.

**Another name here:** when dop calls a sign-in `kubectl:prod` and your context is called `my-prod`, offer it under
dop's name: `dop link --alias kubectl:my-prod=prod` (the same for an AWS profile, a gcloud configuration, a gh or glab
host and an ssh Host). dop sees `kubectl:prod` and a note that it is `my-prod` on this laptop; `dop link` pins
`my-prod`. The aliases are kept with your last selection.
To see the list only, with nothing sent: `dop link --list` (`--json` for a script). `--laptop <name>` sets the name dop
shows (default `user@host`). `--context <name>` or a context name picks one of the dops you signed in to.

## End it

Ctrl+C, closing the terminal, or `kill` of the process ends the link: dop shows it **offline** at once and refuses
those credentials. If the laptop just goes to sleep or loses its network, dop treats the link as offline after 40
seconds. Ending the terminal's session in Settings → Devices ends its link too. An admin (or you) can end it in
Settings → People with **End link**: `dop link` then stops with "dop ended this link" and does not link again by
itself.

When dop restarts, your link shows **reconnecting**: `dop link` links again by itself within seconds, and a task that
needs it waits up to 90 seconds instead of failing. When you start `dop link` again yourself, it is a new link.

## What runs on your laptop, and what does not

- Only these programs: `kubectl` and `helm` (with a kube context), `aws` and `terraform` (with an AWS profile),
  `gcloud` and `terraform` (with a gcloud configuration), `gh`, `glab`, and `ssh <Host> <command>`. No shell, no other
  program, no interactive session.
- Your selection is pinned by `dop link` itself: `kubectl --context=<yours>`, `AWS_PROFILE=<yours>`, and so on. A
  command that tries to choose another context, profile, account, host or config file is refused.
- Commands run in an empty folder that is deleted afterwards. A command may not name files of your laptop (`/…`,
  `~/…`, `../`, `file://`, `@file`); content such as a manifest comes on stdin (`kubectl apply -f -`).
- Commands that would change your CLIs' own sign-in or config, or start other programs, are refused:
  `kubectl config|exec|port-forward|proxy|cp|plugin`, `helm plugin|registry login|repo add`, `aws configure|sso login`,
  `aws sts get-session-token|assume-role`, `gcloud auth|config|compute ssh`, `gh auth|config|extension`,
  `glab auth|config`.
- `ssh_run` of an ssh server kept on the laptops (see below): `ssh` to the server's host with **your** account and key
  or agent of your own `~/.ssh/config` Host of that name (`ssh -G <Host>` says which). The host must be where your Host
  points (the same address and port), only the host keys pinned in dop count, and nothing is forwarded. Your
  `~/.ssh/config` itself is not used by that ssh, so no ProxyCommand or LocalCommand of it runs.
- Only your own environment's config variables are passed on (`PATH`, `HOME`, `KUBECONFIG`, `AWS_CONFIG_FILE`,
  `SSH_AUTH_SOCK`, proxies…). Tokens you exported in your shell (`GH_TOKEN`, `AWS_SECRET_ACCESS_KEY`…) are not.
- What goes back: the exit code, stdout (up to 64 KiB) and stderr (up to 16 KiB), with anything that looks like a
  secret replaced by `[REDACTED]`. dop redacts it again.

dop checks all of this before it asks your laptop, and your laptop checks it again before it runs anything.

## In the chat

When you ask dop something in the chat and its answer needs a command on a tool server whose credential is kept on the
laptops, the command runs on **your** laptop, through your link: `run` of a cli server, `ssh_run` of an ssh server. The
same allow-list applies. A read runs at once and the answer says `ran on your laptop anna@air`. A change becomes an
approval card in the conversation, and after Approve a W1 or higher command also asks you in the terminal of
`dop link`. When your link is not up, the chat says so plainly: start `dop link` on your laptop and offer the
credential, then ask again. The audit has `chat.link.ran` / `chat.link.refused` with `link.run` as for a task.

## A short-lived copy for one step

Some steps cannot run command by command on a laptop: a long job in a worker, a tool that is not one of the CLIs above.
For those an admin marks the credential `linkCopy: true`. When the step starts, dop asks your laptop for a
**short-lived copy for that one step**; your terminal asks you first ("wants a short-lived copy of aws:dev for ONE step
in a worker. Mint it here? [y/N]"). On yes, `dop link` mints it:

| Credential | The copy | Lives |
|---|---|---|
| `aws:<profile>` | static keys: `aws sts get-session-token --duration-seconds 900` (the keys stay on the laptop); SSO or a role: the session itself, only when it ends within 15 minutes (`duration_seconds = 900` in the profile) | 15 min |
| `kubectl:<context>` | the token of the context's exec plugin (EKS, GKE, kubelogin…), or a TokenRequest for the service account the credential names (`linkCopy: { serviceAccount: ns/name }`) | the plugin's expiry (at most 1 h); 15 min |
| `ssh:<Host>` | a fresh key and a 15-minute certificate of it, signed by **your** CA (`dop link --ssh-ca <file>`) | 15 min |

A long-lived secret is never copied: a static kube token or client certificate, a gh or glab token, an AWS session
that lives longer, an ssh private key of yours. Those run on the laptop only. The copy goes into the step's worker
(environment and files) and is redacted from all output. It is never written to dop's store; when the step ends the
grant is dropped and its files are removed from the worker. Audited as `link.copied` (who, which credential, kind,
expiry, names of the variables and files, no value) and `link.dropped`.

## Move your stored sign-ins to your laptop

Connections → My sign-ins → **My laptop** lists the personal sign-ins of yours that dop keeps (the ones you connected
from your own CLIs: a reference to a kube context, AWS profile, gcloud configuration or gh host, or a stored copy of a
gh or glab token) that your link can hold. **Move to my laptop** works while your link offers the same name
(`gh:github.com`, `kubectl:prod`): type the credential's name to confirm. The credential then becomes `heldBy: link`
under the same name, so whatever uses it keeps working, through your laptop; a stored copy's value is deleted from dop.
If the change waits for an approval, the stored copy stays until it is approved: press the button again then. Shared
credentials (a team's role, an app, ones someone else connected) are never listed. Audited as `link.moved`.

## Who can use your link

Only your own tasks and chats (the tasks whose requester is you), in the profile you linked to. Another person's task
that needs the same credential gets "no dop link" for them, never yours, unless you delegated it (below). The usual
rules still apply: the policy's tiers, the approval of W1 steps, four eyes and the kill switch decide before a command
reaches your laptop.

**Delegation** (off unless the profile's Policy says `links: { delegation: true }`): in My sign-ins → My laptop →
Delegation you let named colleagues' tasks use one of your link credentials for a while, at most 24 hours. Their
commands then run on **your** laptop, and your terminal asks you at **every** use, whatever the tier ("a task of bob
(you delegated kubectl:prod to them)"). **Revoke** ends it at once; it also ends by itself. A colleague's own link,
when it offers the credential, always comes first. Audited as `link.delegated` and `link.revoked`, and each use as
`link.run` / `link.copied` with `owner` and the delegation.

## What dop keeps

No credential value, ever: not in the store, the audit, the task's journal, the chat or the knowledge. The audit
records who, which credential (by name), which task and step, the command, its exit code and the size of the result
(`link.online`, `link.run`, `link.approved`, `link.refused`, `link.ended`, `link.offline`, `link.copied`,
`link.dropped`, `link.moved`, `link.delegated`, `link.revoked`). Its list of links (who,
the laptop's name, the names offered, online or not, last seen) is in the profile's store, so a restart keeps it;
never a key.

Connections → My sign-ins shows your link: `linked: anna@air, 2 credentials, online` and the names it offers.
Settings → People shows everyone's line, with the number of credentials only: their names are on each person's own
page.

## For the admin: tell dop which credentials are personal

A command goes through a link when its tool server's credential is kept on a laptop:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: my-staging, workspace: acme }
spec:
  type: host-config
  heldBy: link                       # stays on the laptop of the task's person
  fromHostConfig: { tool: kubectl, context: staging }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: kube-mine, workspace: acme }
spec:
  type: cli
  credential: my-staging
  tools:
    - { name: read, match: "kubectl get * | kubectl describe * | kubectl logs *", tier: R }
    - { name: change, match: "kubectl rollout restart *", tier: W1 }
```

`fromHostConfig` names the sign-in: `kubectl` + `context`, `aws` + `profile`, `gcloud` + `configuration`, `gh` or
`glab` + `host` (default github.com, gitlab.com), `ssh` + `host` (a Host of `~/.ssh/config`). Each engineer offers a
sign-in of that name with `dop link`. Grant the tool server to an agent as usual. Credentials stored the old way keep
working as before.

**An ssh server through the laptops:** a Credential of tool `ssh` without a host, used by an ssh tool server. Each of
its hosts is offered by an engineer as `ssh:<host name>` (a Host of their `~/.ssh/config`, or an alias of one). Pin the
host keys as for any ssh server (Add host); without them nothing runs.

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: my-ssh, workspace: acme }
spec: { type: host-config, heldBy: link, fromHostConfig: { tool: ssh } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: hosts-mine, workspace: acme }
spec:
  type: ssh
  credential: my-ssh
  tools: [{ name: run, tier: W1 }]
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: ops, hostKeys: ["ssh-ed25519 AAAA…"] }
```

On-call work at night should not depend on someone's laptop: keep team credentials (minted, short-lived) for it.

**A credential copied for a step** (`linkCopy`): only for a cli server, whose commands then run in the worker with the
copy instead of on the laptop.

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: eks-mine, workspace: acme }
spec: { type: host-config, heldBy: link, linkCopy: true, fromHostConfig: { tool: kubectl, context: prod } }
```

## Not yet

A tray app instead of the terminal (a status icon, approve and deny popups, start at login) is specified in SPEC
§9.1.9 and not built.
