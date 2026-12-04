/**
 * Command patterns of cli ToolServers, e.g. `aws * describe-* | aws * list-*`, `terraform apply *`, `aws logs (filter|get)-*`.
 *
 * - Alternatives are separated by `|` outside parentheses.
 * - Each alternative is a list of tokens; each token is a glob for one argv element (`*` alone = any one element).
 * - Classification (`matchesPrefix`) is a **prefix** match: extra arguments after the pattern are allowed.
 *   A trailing `*` also matches nothing, so `terraform plan *` matches `terraform plan`.
 * - Deny patterns (`matchesDeny`) are a **subsequence** match anchored on the program name: the tokens must appear in order,
 *   with anything in between. That is deliberately broader, so options put in front (`aws --region x iam delete-user`)
 *   cannot slip past a deny rule.
 */
import { globMatch } from '@devops-operator/resources';

export function alternatives(pattern: string): string[][] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of pattern) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === '|' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((a) => a.trim().split(/\s+/).filter(Boolean)).filter((a) => a.length > 0);
}

function tokenMatches(tok: string, arg: string | undefined): boolean {
  if (arg === undefined) return false;
  return tok === '*' || globMatch(tok, arg);
}

export function matchesPrefix(pattern: string, argv: string[]): boolean {
  return alternatives(pattern).some((toks) => {
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i]!;
      if (tok === '*' && i === toks.length - 1) return true;
      if (!tokenMatches(tok, argv[i])) return false;
    }
    return true;
  });
}

export function matchesDeny(pattern: string, argv: string[]): boolean {
  return alternatives(pattern).some((toks) => {
    if (!tokenMatches(toks[0]!, argv[0])) return false;
    let j = 1;
    for (let i = 1; i < toks.length; i++) {
      const tok = toks[i]!;
      if (tok === '*') {
        if (i === toks.length - 1) return true;
        if (j >= argv.length) return false;
        j++;
        continue;
      }
      while (j < argv.length && !globMatch(tok, argv[j]!)) j++;
      if (j >= argv.length) return false;
      j++;
    }
    return true;
  });
}

/** Built-in X rules that no ToolServer can relax (SPEC §9: "force-push to a default branch"). */
export function builtinX(argv: string[]): string | undefined {
  // the operator never touches its own secrets or the keychain (SPEC §9: "change the bot's own permissions")
  const bin = (argv[0] ?? '').split('/').pop() ?? '';
  if (/^devops-operator(-keyring)?$/.test(bin) && argv.includes('secret')) return "the operator's own secrets are set by a person only";
  if (bin === 'devops-operator-keyring') return 'the keychain bridge is not a tool';
  if (bin === 'security' || bin === 'secret-tool' || bin === 'cmdkey') return 'the OS keychain is not a tool';
  const pushAt = argv[0] === 'git' ? argv.indexOf('push') : -1;
  if (pushAt < 0) return undefined;
  const args = argv.slice(pushAt + 1);
  const force = args.some((a) => a === '-f' || a === '--force' || a.startsWith('--force-with-lease') || a === '--force-if-includes' || a === '--mirror' || a === '--delete' || a === '-d' || /^-[a-zA-Z]*f/.test(a));
  const positional = args.filter((a) => !a.startsWith('-'));
  const refspecs = positional.slice(1); // the first positional is the remote
  const isDefault = (ref: string) => /^(?:refs\/heads\/)?(main|master)$/.test(ref);
  const target = (spec: string) => (spec.startsWith('+') ? spec.slice(1) : spec).split(':').pop() ?? '';
  if (refspecs.some((r) => r.startsWith(':') && isDefault(r.slice(1)))) return 'deleting a default branch';
  if (refspecs.some((r) => r.startsWith('+') && isDefault(target(r)))) return 'force-push to a default branch';
  if (force && refspecs.some((r) => isDefault(target(r)))) return 'force-push to a default branch';
  if (force && refspecs.length === 0) return 'force-push without an explicit branch (it could be the default branch)';
  return undefined;
}
