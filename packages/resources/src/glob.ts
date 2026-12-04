/**
 * Small glob matching used for tool names (`get_*`, `searchConfluence*`) and single command tokens (`describe-*`, `(filter|get)-*`).
 * Supported: `*` (any run of characters), `?` (one character) and `(a|b)` groups. Everything else is literal.
 */
const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  let re = cache.get(glob);
  if (re) return re;
  let out = '';
  let depth = 0;
  for (const ch of glob) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else if (ch === '(') { out += '(?:'; depth++; }
    else if (ch === ')' && depth > 0) { out += ')'; depth--; }
    else if (ch === '|' && depth > 0) out += '|';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (depth !== 0) throw new Error(`unbalanced group in pattern "${glob}"`);
  re = new RegExp(`^${out}$`);
  cache.set(glob, re);
  return re;
}

export function globMatch(glob: string, value: string): boolean {
  return globToRegExp(glob).test(value);
}

/** True when the pattern `allow` can select the tool entry `toolName` (which may itself be a glob, as in `get_*`). */
export function allowSelects(allow: string, toolName: string): boolean {
  return allow === toolName || globMatch(allow, toolName) || (toolName.includes('*') && globMatch(toolName, allow));
}
