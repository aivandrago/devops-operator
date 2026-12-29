/**
 * FAKE CLIs and a FAKE home folder for the tests of credentials from local CLIs (docs/cli-credentials.md): small
 * shell scripts named gh, glab and git that answer like the real ones, from files in the fake home (so a test can
 * rotate a token or sign out), and log each call (never a secret) to ~/.calls. No real CLI, keychain or config is
 * ever used: the PATH of the calls is the folder of these scripts and /usr/bin:/bin (sh, cat, printf only).
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOME, fakeHome } from './discover-fixture.js';

const fake = (p: string, n: number) => `${p}${'Kx9'.repeat(Math.ceil(n / 3)).slice(0, n)}`;
export const CLI_SECRETS = {
  ghToken: fake('gho_', 36), ghToken2: fake('gho_R', 35), ghEnterprise: fake('ghp\x5fE', 35),
  glabToken: fake('glpat\x2dC', 19), bbPassword: fake('ATBB', 28), netrcPassword: fake('np-', 30),
};
export const CLI_SECRET_VALUES = Object.values(CLI_SECRETS);

/** The fake home of discover-fixture.ts plus checkouts, ~/.netrc and the files the fake CLIs answer from. */
export function fakeCliHome(root: string): { bin: string; path: string; home: string } {
  fakeHome(root);
  const home = join(root, HOME);
  const w = (rel: string, text: string, mode = 0o600) => { const p = join(home, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text, { mode }); };
  w('src/shop/.git/config', '[core]\n  bare = false\n[remote "origin"]\n  url = https://anna-bb@bitbucket.org/acme/shop.git\n  fetch = +refs/heads/*:refs/remotes/origin/*\n');
  w('src/tools/.git/config', '[remote "origin"]\n  url = git@git.acme.example:ops/tools.git\n');
  w('work/acme/infra/.git/config', '[remote "origin"]\n  url = https://github.com/acme/infra.git\n[remote "mirror"]\n  url = ssh://git@code.acme.example:7999/plat/infra.git\n');
  w('.netrc', `machine git.internal.example\n  login ci-bot\n  password ${CLI_SECRETS.netrcPassword}\n\nmachine api.example.org login nobody\n`);
  w('.fake/gh-token', `${CLI_SECRETS.ghToken}\n`);
  w('.fake/bb-password', CLI_SECRETS.bbPassword);
  w('.fake/glab-token', `${CLI_SECRETS.glabToken}\n`);
  const bin = join(root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const script = (name: string, body: string) => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); };
  script('gh', `echo "gh $*" >> "$HOME/.calls"
case "$*" in
  "auth status --json hosts")
    [ -f "$HOME/.fake/gh-gone" ] && { echo '{"hosts":{}}'; exit 1; }
    [ -f "$HOME/.fake/gh-deny" ] && { echo "failed to read token from keyring: user canceled" >&2; exit 1; }
    echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"anna-dev","tokenSource":"keyring","scopes":"repo, workflow, read:org","gitProtocol":"https"}],"github.acme.example":[{"state":"success","active":true,"host":"github.acme.example","login":"anna","tokenSource":"oauth_token","scopes":"repo","gitProtocol":"ssh"}]}}' ;;
  "auth token --hostname github.com --user anna-dev")
    [ -f "$HOME/.fake/gh-gone" ] && { echo "no oauth token found for github.com" >&2; exit 1; }
    cat "$HOME/.fake/gh-token" ;;
  "auth token --hostname github.acme.example --user anna") echo "${CLI_SECRETS.ghEnterprise}" ;;
  *) echo "gh: unknown $*" >&2; exit 2 ;;
esac`);
  script('glab', `echo "glab $*" >> "$HOME/.calls"
case "$*" in
  "auth status") echo "gitlab.com" >&2; echo "  ✓ Logged in to gitlab.com as anna (/home/anna/.config/glab-cli/config.yml)" >&2; echo "  ✓ Token: **************************" >&2 ;;
  "config get token --host gitlab.com") cat "$HOME/.fake/glab-token" ;;
  *) exit 2 ;;
esac`);
  script('git', `if [ "$1 $2" = "credential fill" ]; then
  host=""
  while IFS= read -r line; do [ -z "$line" ] && break; case "$line" in host=*) host="\${line#host=}";; esac; done
  echo "git credential fill $host" >> "$HOME/.calls"
  case "$host" in
    bitbucket.org) [ -f "$HOME/.fake/bb-gone" ] && { echo "fatal: could not read Username for 'https://bitbucket.org': terminal prompts disabled" >&2; exit 128; }
      printf 'protocol=https\\nhost=bitbucket.org\\nusername=anna-bb\\npassword=%s\\npassword_expiry_utc=1893456000\\n' "$(cat "$HOME/.fake/bb-password")" ;;
    git.acme.example) echo "git-credential-osxkeychain: User canceled the operation" >&2; exit 1 ;;
    *) echo "fatal: could not read Username for 'https://$host': terminal prompts disabled" >&2; exit 128 ;;
  esac
  exit 0
fi
echo "git $*" >> "$HOME/.calls"
exit 1`);
  return { bin, path: `${bin}:/usr/bin:/bin`, home };
}
