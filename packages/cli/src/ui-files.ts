/**
 * The dashboard's files (packages/cli/ui): the page, its parts, icons and fonts, from that folder only.
 *
 * The page loads in parts (shell.js UI_PARTS): the shell, then each area's scripts when its address opens. Every
 * script, style sheet and data file of the folder is also served under a name with its content hash
 * (`connect.<10 hex>.js`): those answers never change, so the browser keeps them (Cache-Control immutable) and asks
 * only for the page itself again. The page's own `<script src>` and style sheet links are rewritten to those names, and
 * its #dop-assets block lists them all for the parts it loads later. A hash that is not the file's current one is not
 * found: a page from an older build asks for a reload rather than run newer code under an older name.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
/** The files served under their content hash too (the page's code and data). */
const HASHED_EXT = new Set(['.js', '.css', '.json']);
const HASHED = /^(.+)\.([0-9a-f]{10})(\.(?:js|css|json))$/;

export interface UiFile { type: string; body: Buffer; immutable?: boolean }

const hashes = new Map<string, { key: string; hash: string }>();
/** The content hash of a file (10 hex of its SHA-256), read again only when its size or time changes. */
export function uiHash(full: string): string {
  const st = statSync(full);
  const key = `${st.mtimeMs}:${st.size}`;
  const k = hashes.get(full);
  if (k && k.key === key) return k.hash;
  const hash = createHash('sha256').update(readFileSync(full)).digest('hex').slice(0, 10);
  hashes.set(full, { key, hash });
  return hash;
}

/** The hashed name of a file of the folder: `connect.js` → `connect.<hash>.js`. */
const hashedName = (dir: string, name: string): string => { const e = extname(name); return `${name.slice(0, -e.length)}.${uiHash(join(dir, name))}${e}`; };

/** Every script, style sheet and data file at the top of the folder, by its plain name → its hashed name. */
export function uiAssets(dir = UI_DIR): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).sort()) if (HASHED_EXT.has(extname(f)) && statSync(join(dir, f)).isFile()) out[f] = hashedName(dir, f);
  return out;
}

/** The page with the hashed names: its own script and style links, and the list for the parts it loads later. */
function withHashes(html: string, dir: string): string {
  const assets = uiAssets(dir);
  const swap = (name: string) => assets[name] ?? name;
  return html
    .replace(/(<script src=")([\w.-]+)(")/g, (_, a: string, n: string, b: string) => a + swap(n) + b)
    .replace(/(<link rel="stylesheet" href=")([\w.-]+)(")/g, (_, a: string, n: string, b: string) => a + swap(n) + b)
    // JSON in a script element: "<" never ends it early (the names are plain anyway)
    .replace('<script type="application/json" id="dop-assets">{}</script>', () => `<script type="application/json" id="dop-assets">${JSON.stringify(assets).replace(/</g, '\\u003c')}</script>`);
}

/** A file of the dashboard by its address (`/index.html`, `/connect.js`, `/connect.<hash>.js`), or undefined. */
export function uiFile(path: string, dir = UI_DIR): UiFile | undefined {
  let name: string;
  // a bad escape (`/%ff`) is a missing file, never an exception in the request handler
  try { name = decodeURIComponent(path); } catch { return undefined; }
  if (name.includes('\0')) return undefined;
  const full = resolve(dir, `.${name}`);
  if (!full.startsWith(resolve(dir) + sep)) return undefined;
  const type = TYPES[extname(full)];
  if (!type) return undefined;
  if (!existsSync(full)) {
    // a hashed name: the file it names, while the hash is its content's
    const m = HASHED.exec(basename(full));
    if (!m || dirname(full) !== resolve(dir)) return undefined;
    const real = join(dirname(full), m[1]! + m[3]!);
    if (!existsSync(real) || !statSync(real).isFile() || uiHash(real) !== m[2]) return undefined;
    return { type, body: readFileSync(real), immutable: true };
  }
  if (!statSync(full).isFile()) return undefined;
  const body = readFileSync(full);
  if (extname(full) === '.html' && dirname(full) === resolve(dir)) return { type, body: Buffer.from(withHashes(body.toString('utf8'), dir)) };
  return { type, body };
}

/** This build: DOP_BUILD (the image tag) when set, else a hash of the dashboard's files and the code that runs, so a page from an older build can tell. */
export function buildId(dir = UI_DIR, code?: string): string {
  if (process.env.DOP_BUILD && /^[\w.-]{1,64}$/.test(process.env.DOP_BUILD)) return process.env.DOP_BUILD;
  const h = createHash('sha256');
  const page = join(dir, 'index.html');
  if (existsSync(page)) h.update(readFileSync(page));
  if (existsSync(dir)) for (const f of Object.keys(uiAssets(dir))) h.update(f).update(uiHash(join(dir, f)));
  if (code && existsSync(code)) h.update(readFileSync(code));
  return h.digest('hex').slice(0, 12);
}
