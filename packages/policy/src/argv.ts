/**
 * Splits a command line into argv the way a POSIX shell would for simple commands (quotes and backslashes),
 * and refuses anything a shell would interpret beyond that: `;` `&` `|` `<` `>` backticks, `$(`, `${` and newlines.
 * Commands run through execve with this argv, never through a shell, unless a ToolServer explicitly allows a shell.
 */
export class ShellSyntaxError extends Error {
  constructor(message: string, readonly operator: string) {
    super(message);
    this.name = 'ShellSyntaxError';
  }
}

export function splitCommand(cmd: string): string[] {
  const argv: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1]!)) cur += cmd[++i];
      else if (c === '`' || (c === '$' && (cmd[i + 1] === '(' || cmd[i + 1] === '{'))) throw new ShellSyntaxError(`shell expansion "${c}${cmd[i + 1] ?? ''}" inside double quotes`, c);
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inToken = true; continue; }
    if (c === '\\') {
      if (i + 1 < cmd.length) { cur += cmd[++i]; inToken = true; }
      continue;
    }
    if (c === ' ' || c === '\t') {
      if (inToken) { argv.push(cur); cur = ''; inToken = false; }
      continue;
    }
    if (';&|<>`\n\r'.includes(c)) throw new ShellSyntaxError(`shell operator "${c === '\n' ? '\\n' : c}" is not allowed`, c);
    if (c === '$' && (cmd[i + 1] === '(' || cmd[i + 1] === '{')) throw new ShellSyntaxError(`shell expansion "$${cmd[i + 1]}" is not allowed`, '$');
    cur += c;
    inToken = true;
  }
  if (quote) throw new ShellSyntaxError('unterminated quote', quote);
  if (inToken) argv.push(cur);
  return argv;
}
