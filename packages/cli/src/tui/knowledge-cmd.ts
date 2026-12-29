/**
 * dop knowledge export / import (docs/knowledge-export.md): the knowledge of a profile, or one branch of its tree, as a
 * file, and that file brought back, as the signed-in person.
 *
 *   dop knowledge export hs > hs.knowledge.json                 JSON, lossless (schema dop.knowledge/v1)
 *   dop knowledge export hs --node payments --format md > p.zip  one branch as Markdown files in a zip
 *   dop knowledge export hs --format md --out ./kb              the same files in a folder, to edit
 *   dop knowledge export hs --encrypt [--recipient age1…] > hs.knowledge.json.age
 *   dop knowledge import hs <file|folder> [--keep-status] [--identity key.txt] [--yes]
 *   dop knowledge import hs notes.md|notes.zip|./notes [--extract] [--one --node <id>]   your own Markdown as documents
 *   dop knowledge imports hs · dop knowledge undo hs I3
 *
 * An import shows its plan first and stores nothing until it is confirmed; facts come in as proposed, or with their
 * status for your own export of the same profile (--keep-status). Undo takes the whole import back.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { takeContext } from './contexts.js';
import { HttpErr, SignInNeeded } from './remote.js';
import { Refused, identityIn, isAge, opts, passphrase, remoteFor, type ProfileIo } from './profile-cmd.js';

export const KNOWLEDGE_USAGE = `usage: dop knowledge export <profile> [--node <path or id>] [--format json|md] [--history] [--encrypt [--recipient age1…]] [--out <folder>]
       dop knowledge import <profile> <file or folder> [--keep-status] [--identity <file>] [--extract] [--one] [--node <id>] [--yes]
       dop knowledge imports <profile>
       dop knowledge undo <profile> <import id, e.g. I3>`;

export interface KnowledgePlanView {
  name: string; from: string; exportedBy: string; exportedAt: string; scope: { node: string; path: string[] } | null; format: string; encrypted: boolean; digest: 'ok' | 'edited';
  keepStatus: { asked: boolean; allowed: boolean; why?: string };
  nodes: { id: string; path: string[]; kind: string; title: string; status: string; action: string; to?: string; why?: string }[];
  facts: { ref: string; node: string; to?: string; text: string; status: string; plan: string; becomes?: string; existing?: { id: number; text: string }; why?: string; masked?: string[] }[];
  learned: { ref: string; kind: string; title: string; plan: string; becomes?: string; why?: string }[];
  counts: Record<string, number>;
  masked: { ref: string; field: string; kinds: string[] }[];
}

const cut = (s: string, n = 90) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** The plan as text: the counts, the nodes that are not known as they are, then every fact that would change. */
export function knowledgePlanLines(p: KnowledgePlanView): string[] {
  const c = p.counts;
  const out = [`Knowledge import into ${p.name} from ${p.from}${p.scope ? ` (${p.scope.path.join(' › ')})` : ''}, exported by ${p.exportedBy || '?'} ${p.exportedAt ? p.exportedAt.slice(0, 16).replace('T', ' ') : ''}${p.encrypted ? ', encrypted' : ''}`.trimEnd()];
  if (p.digest === 'edited') out.push('  ! the file was edited after export (its digest does not match): read the changes');
  out.push('', `Facts: ${c.new ?? 0} new, ${c.changed ?? 0} changed, ${c.same ?? 0} the same, ${c.duplicate ?? 0} duplicates, ${c.conflict ?? 0} conflicts, ${c.invalid ?? 0} invalid, ${c.skipped ?? 0} left out` +
    `${c.masked ? `; ${c.masked} secret${c.masked === 1 ? '' : 's'} masked` : ''}`);
  const nodes = p.nodes.filter((n) => n.status !== 'known');
  if (nodes.length) {
    out.push('', 'Nodes:');
    for (const n of nodes) out.push(`  ${n.action === 'create' ? '+' : n.action === 'skip' ? '-' : '→'} ${n.path.join('/')}  ${n.action === 'create' ? 'created' : n.action === 'skip' ? 'left out' : `as ${n.to}`}${n.why ? ` · ${n.why}` : ''}`);
  }
  const shown = p.facts.filter((f) => f.plan !== 'same' && f.plan !== 'skipped');
  if (shown.length) out.push('');
  for (const f of shown.slice(0, 200)) {
    const mark = { new: '+', changed: '~', duplicate: '=', conflict: '!', invalid: '!' }[f.plan] ?? ' ';
    out.push(`${mark} ${f.ref} ${f.plan}${f.plan === 'new' || f.plan === 'changed' ? ` → ${f.becomes}` : ''} on ${f.to ?? f.node}: ${cut(f.text)}`);
    if (f.existing && f.plan !== 'new') out.push(`    here F${f.existing.id}: ${cut(f.existing.text)}`);
    if (f.why) out.push(`    ${f.why}`);
    if (f.masked) out.push(`    masked: ${f.masked.join(', ')}`);
  }
  if (shown.length > 200) out.push(`  … ${shown.length - 200} more`);
  const ln = p.learned.filter((l) => l.plan === 'new');
  if (ln.length) out.push('', `Learned nodes and links: ${ln.length} new (${ln.filter((l) => l.becomes === 'review').length} to review)`);
  if (p.keepStatus.asked) out.push('', p.keepStatus.allowed ? 'Statuses kept as in the file (your own export of this profile): this is in the audit.' : `--keep-status refused: ${p.keepStatus.why}`);
  else out.push('', 'Facts come in as proposed: confirm them under Knowledge → To review.');
  return out;
}

/** The Markdown files of a folder (an exported one, maybe edited). */
function folderFiles(dir: string, read: (p: string) => Buffer): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      if (e.startsWith('.')) continue;
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(md|markdown|txt)$/i.test(e)) out.push({ path: relative(dir, p).split(sep).join('/'), text: read(p).toString('utf8') });
      if (out.length > 5000) throw new Refused('more than 5000 files in that folder');
    }
  };
  walk(dir);
  return out;
}

async function exportCmd(args: string[], io: ProfileIo, context?: string): Promise<number> {
  const { pos, flags } = opts(args, new Set(['--node', '--format', '--recipient', '--out']));
  const [name, ...more] = pos;
  const known = new Set(['--node', '--format', '--history', '--encrypt', '--recipient', '--out']);
  const bad = [...flags.keys()].find((k) => !known.has(k));
  if (!name || more.length || bad) throw new Refused(`${bad ? `unknown argument ${bad}\n` : ''}${KNOWLEDGE_USAGE}`);
  const format = flags.get('--format') ?? 'json';
  if (format !== 'json' && format !== 'md') throw new Refused('--format is json or md');
  const recipient = flags.get('--recipient');
  const out = flags.get('--out');
  if (recipient !== undefined && !flags.has('--encrypt')) throw new Refused('--recipient goes with --encrypt');
  if (out !== undefined && (format !== 'md' || flags.has('--encrypt'))) throw new Refused('--out writes the Markdown files to a folder: with --format md, without --encrypt');
  if (typeof out === 'string') { try { if (readdirSync(out).length) throw new Refused(`${out} is not empty: give a new folder`); } catch (e) { if (e instanceof Refused) throw e; } }
  if (recipient !== undefined && (typeof recipient !== 'string' || !/^age1[02-9ac-hj-np-z]{58}$/.test(recipient))) throw new Refused('--recipient is an age public key: age1 and 58 more characters');
  const binary = flags.has('--encrypt') || format === 'md';
  if (binary && out === undefined && (io.stdoutTTY ?? process.stdout.isTTY)) throw new Refused(`the file is binary: redirect it, e.g. dop knowledge export ${name}${format === 'md' ? ' --format md' : ''}${flags.has('--encrypt') ? ' --encrypt' : ''} > ${name}.knowledge.${format === 'md' ? 'zip' : 'json'}${flags.has('--encrypt') ? '.age' : ''}`);
  const r = await remoteFor(name, context, io);
  const body: Record<string, unknown> = { format, history: flags.has('--history') };
  const node = flags.get('--node');
  if (typeof node === 'string') body.node = node;
  if (out !== undefined) body.layout = 'files';
  if (flags.has('--encrypt')) { if (typeof recipient === 'string') body.recipient = recipient; else body.passphrase = await passphrase(io, true); }
  const x = await r.call<{ name: string; filename: string; file: string; bytes: number; sha256: string; counts: { facts: number; learned: number; nodes: number; files?: number }; masked: unknown[]; files?: { path: string; text: string }[] }>('POST', '/api/knowledge/export', body);
  if (typeof out === 'string' && x.files) {
    const root = resolve(out);
    for (const f of x.files) {
      const p = resolve(root, f.path);
      if (!p.startsWith(root + sep)) throw new Refused(`${f.path}: outside the folder`);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.text);
    }
  } else (io.write ?? ((b: Buffer | string) => { process.stdout.write(b); }))(Buffer.from(x.file, 'base64'));
  io.err(`knowledge of ${x.name}: ${x.counts.facts} fact${x.counts.facts === 1 ? '' : 's'}, ${x.counts.learned} learned nodes and links${x.counts.files ? `, ${x.counts.files} files${typeof out === 'string' ? ` in ${out}` : ''}` : ''}` +
    `${typeof out === 'string' ? '' : `, ${x.bytes} bytes, sha256 ${x.sha256.slice(0, 16)}`}${x.masked.length ? `; ${x.masked.length} secret${x.masked.length === 1 ? '' : 's'} masked` : ''}${flags.has('--encrypt') ? ' (encrypted)' : ''}`);
  return 0;
}

/** The plan of a person's own documents (not a dop export): files, where they go, the cost of reading them, the facts found. */
export interface DocsPlanView {
  kind: 'documents'; name: string; file: string; format: string; layout: string; root: string; rootTitle: string; empty?: string;
  nodes: { folder: string; title: string; action: string; to?: string; why?: string }[];
  files: { path: string; node?: string; action: string; sections: number; encoding: string; why?: string }[];
  skipped: { path: string; why: string }[];
  facts: { ref: string; node: string; file: string; heading: string; text: string; plan: string; existing?: { id: number; text: string }; why?: string; masked?: string[] }[];
  ai: { on: boolean; why?: string; model?: string; calls: number; estimateUsd: number; capUsd: number; extracted: boolean; costUsd?: number; unread: number };
  counts: Record<string, number>;
}
export function docsPlanLines(p: DocsPlanView): string[] {
  const c = p.counts;
  const out = [`Your own ${p.format === 'zip' ? 'documents' : p.format === 'txt' ? 'text' : 'Markdown'} (not a dop export): ${p.file}, into ${p.name}`, '', `${c.files} document${c.files === 1 ? '' : 's'}, ${c.sections} section${c.sections === 1 ? '' : 's'}, ${p.layout === 'one' ? 'all on' : 'under'} ${p.rootTitle}`];
  if (p.empty) out.push(`  ! nothing to import: ${p.empty}`);
  for (const n of p.nodes) out.push(`  ${n.action === 'create' ? '+' : n.action === 'skip' ? '-' : '→'} ${n.folder}/  ${n.action === 'create' ? `new node ${n.to}` : n.action === 'skip' ? 'left out' : `on ${n.to}`}`);
  for (const f of p.files.slice(0, 200)) out.push(`    ${f.path}${f.node ? ` → ${f.node}` : ` (${f.why ?? 'left out'})`}${f.encoding !== 'utf-8' ? ` · read as ${f.encoding}` : ''}`);
  for (const s of p.skipped.slice(0, 20)) out.push(`  - ${s.path}: ${s.why}`);
  out.push('', p.ai.extracted ? `Read by ${p.ai.model ?? 'the knowledge model'}: ${p.facts.length} facts found, spent $${p.ai.costUsd ?? 0}${p.ai.unread ? `; ${p.ai.unread} parts not read` : ''}` : p.ai.on ? `--extract reads ${p.ai.calls} part${p.ai.calls === 1 ? '' : 's'} with ${p.ai.model}: at most $${p.ai.estimateUsd} (cap $${p.ai.capUsd})` : `The knowledge model cannot read them now: ${p.ai.why ?? 'no model'}; they come in as documents only.`);
  for (const f of p.facts.filter((x) => x.plan !== 'same').slice(0, 200)) {
    out.push(`${{ new: '+', duplicate: '=', invalid: '!' }[f.plan] ?? ' '} ${f.ref} ${f.plan} on ${f.node}: ${cut(f.text)}`, `    ${f.file}${f.heading ? ` › ${f.heading}` : ''}`);
    if (f.existing && f.plan !== 'new') out.push(`    here F${f.existing.id}: ${cut(f.existing.text)}`);
  }
  out.push('', 'The files are kept as documents on their nodes; facts come in as proposed (Knowledge → To review).');
  return out;
}

async function importCmd(args: string[], io: ProfileIo, context?: string): Promise<number> {
  const { pos, flags } = opts(args, new Set(['--recipient', '--identity', '--why', '--node']));
  const [name, path, ...more] = pos;
  const known = new Set(['--identity', '--yes', '--keep-status', '--extract', '--one', '--node']);
  const bad = [...flags.keys()].find((k) => !known.has(k));
  if (!name || !path || more.length || bad) throw new Refused(`${bad ? `unknown argument ${bad}\n` : ''}${KNOWLEDGE_USAGE}`);
  const read = io.readFile ?? readFileSync;
  const node = flags.get('--node');
  const body: Record<string, unknown> = { keepStatus: flags.has('--keep-status'), name: path === '-' ? '' : path.split(/[\\/]/).filter(Boolean).pop() ?? '', extract: flags.has('--extract'), ...(flags.has('--one') ? { layout: 'one' } : {}), ...(typeof node === 'string' ? { root: node } : {}) };
  let isDir = false;
  try { isDir = path !== '-' && !io.readFile && statSync(path).isDirectory(); } catch { /* read below says so */ }
  if (isDir) body.files = folderFiles(path, read);
  else {
    const raw = path === '-' ? readFileSync(0) : read(path);
    body.file = raw.toString('base64');
    if (isAge(raw)) {
      const id = flags.get('--identity');
      if (typeof id === 'string') {
        const k = identityIn(read(id).toString('utf8'));
        if (!k) throw new Refused(`${id}: no AGE-SECRET-KEY-1… line in it`);
        body.identity = k;
      } else body.passphrase = await passphrase(io, false);
    } else if (flags.has('--identity')) throw new Refused('--identity is for an encrypted file');
  }
  const r = await remoteFor(name, context, io);
  const any = await r.call<KnowledgePlanView | DocsPlanView>('POST', '/api/knowledge/import/plan', body);
  if ('kind' in any && any.kind === 'documents') {
    for (const l of docsPlanLines(any)) io.out(l);
    if (any.empty) return 2;
    const facts = any.ai.extracted ? any.counts.new ?? 0 : 0;
    if (!flags.has('--yes')) {
      const a = await (io.ask ?? (async () => { throw new Error('no terminal'); }))(`\nImport ${facts ? `${facts} facts and ` : ''}${any.counts.files} documents? [y/N] `, false).catch(() => '');
      if (!/^y(es)?$/i.test(a.trim())) { io.out('nothing was imported'); return 1; }
    }
    const res = await r.call<{ batch: { id: string; counts: { facts: number; nodes: number; docs?: number } }; failed: string[] }>('POST', '/api/knowledge/import', { ...body, mode: facts ? 'facts' : 'documents' });
    const c = res.batch.counts;
    io.out('');
    io.out(`import ${res.batch.id}: ${c.docs ?? 0} document${c.docs === 1 ? '' : 's'}, ${c.facts} fact${c.facts === 1 ? '' : 's'} to review, ${c.nodes} node${c.nodes === 1 ? '' : 's'} created`);
    if (res.failed.length) io.out(`not imported: ${res.failed.slice(0, 10).join('; ')}`);
    io.out(`undo it all: dop knowledge undo ${name} ${res.batch.id}`);
    return 0;
  }
  const plan = any as KnowledgePlanView;
  for (const l of knowledgePlanLines(plan)) io.out(l);
  if (plan.keepStatus.asked && !plan.keepStatus.allowed) { io.err('\nnothing was imported: leave out --keep-status to bring the facts in as proposed'); return 2; }
  const n = (plan.counts.new ?? 0) + (plan.counts.changed ?? 0) + (plan.counts.create ?? 0) + (plan.counts.learned ?? 0);
  if (!n) { io.out('\nNothing to import.'); return 0; }
  if (!flags.has('--yes')) {
    const a = await (io.ask ?? (async () => { throw new Error('no terminal'); }))('\nImport this? [y/N] ', false).catch(() => '');
    if (!/^y(es)?$/i.test(a.trim())) { io.out('nothing was imported'); return 1; }
  }
  const res = await r.call<{ batch: { id: string; counts: { facts: number; confirmed: number; learned: number; nodes: number } }; failed: string[] }>('POST', '/api/knowledge/import', body);
  const c = res.batch.counts;
  io.out('');
  io.out(`import ${res.batch.id}: ${c.facts} fact${c.facts === 1 ? '' : 's'} (${c.confirmed} confirmed, ${c.facts - c.confirmed} to review), ${c.learned} learned, ${c.nodes} node${c.nodes === 1 ? '' : 's'} created`);
  if (res.failed.length) io.out(`not imported: ${res.failed.slice(0, 10).join('; ')}${res.failed.length > 10 ? ` … ${res.failed.length - 10} more` : ''}`);
  io.out(`undo it all: dop knowledge undo ${name} ${res.batch.id}`);
  return 0;
}

export async function knowledge(argv: string[], io: ProfileIo): Promise<number> {
  const t = takeContext(argv);
  if (t.error) { io.err(`dop knowledge: ${t.error}`); return 2; }
  const [sub, ...rest] = t.args;
  try {
    if (sub === 'export') return await exportCmd(rest, io, t.context);
    if (sub === 'import') return await importCmd(rest, io, t.context);
    if (sub === 'imports' && rest.length === 1) {
      const r = await remoteFor(rest[0]!, t.context, io);
      const x = await r.call<{ imports: { id: string; at: number; by: string; from: string; keepStatus: boolean; counts: { facts: number }; undone?: { at: number; by: string } }[] }>('GET', '/api/knowledge/imports');
      if (!x.imports.length) io.out('no knowledge import yet');
      for (const i of x.imports) io.out(`${i.id}  ${new Date(i.at).toISOString().slice(0, 16).replace('T', ' ')}  ${i.by}  from ${i.from}  ${i.counts.facts} facts${i.keepStatus ? ', statuses kept' : ''}${i.undone ? `  undone by ${i.undone.by}` : ''}`);
      return 0;
    }
    if (sub === 'undo' && rest.length === 2 && /^I\d+$/.test(rest[1]!)) {
      const r = await remoteFor(rest[0]!, t.context, io);
      const x = await r.call<{ id: string; undone: { left: string[] } }>('POST', `/api/knowledge/imports/${rest[1]}/undo`, {});
      io.out(`import ${x.id} undone${x.undone.left.length ? `; edited since, left as they are: ${x.undone.left.join(', ')}` : ''}`);
      return 0;
    }
    io.err(KNOWLEDGE_USAGE);
    return 2;
  } catch (e) {
    if (e instanceof Refused) { io.err(`dop knowledge ${sub}: ${e.message}`); return 2; }
    if (e instanceof SignInNeeded) { io.err(`${e.message}\nrun: dop login`); return 1; }
    if (e instanceof HttpErr && e.status === 404 && /not found/.test(e.message)) { io.err(`dop knowledge ${sub}: this dop has no knowledge export yet (it is older than this terminal app)`); return 1; }
    io.err(`dop knowledge ${sub}: ${(e as Error).message}`);
    return 1;
  }
}
