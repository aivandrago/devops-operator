/**
 * The encrypted credentials file (docs/cli-credentials.md §An encrypted credentials file): `dop connect --export`
 * writes it in the person's own terminal, `dop local up --creds-file` mounts it read-only into core, and a person
 * unlocks it with its password in the dashboard. Node's own crypto only (the person's terminal reads this file too).
 *
 * Format, text, three parts:
 *
 *   dop-credentials 1
 *   {"v":1,"created":"…","count":2,"kdf":{"alg":"scrypt","N":131072,"r":8,"p":1,"salt":"…"},"aead":"aes-256-gcm","nonce":"…"}
 *   <base64 of the ciphertext and its 16-byte tag>
 *
 * - The key: scrypt of the password (N = 2^17, r = 8, p = 1: 128 MiB and about half a second per guess), with a fresh
 *   random 32-byte salt per write. A reader refuses weaker parameters (N < 2^17), and absurd ones (N > 2^20).
 * - AES-256-GCM with a random 12-byte nonce; one key encrypts exactly one message (a new salt each write), so nonces
 *   never repeat under a key. The first two lines are the additional data: a changed header fails as a wrong password.
 * - The header shows a count and the dates only. With `publicMeta` (the person said so) it also lists each item's id,
 *   title, type and end date, so core can show what the file holds before it is unlocked. Values are always inside.
 * - A wrong password and a changed file are one answer (the tag does not match): nothing tells them apart, and there
 *   is no password comparison anywhere to time.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from 'node:crypto';

export const CREDS_FILE_MAGIC = 'dop-credentials 1';
/** scrypt's cost of a new file: 2^17, the floor a reader accepts. */
export const KDF_DEFAULT = { N: 2 ** 17, r: 8, p: 1 } as const;
const N_MIN = 2 ** 17, N_MAX = 2 ** 20;
/** The shortest password export takes. */
export const PASSWORD_MIN = 12;

export class CredsFileError extends Error {
  constructor(readonly code: 'format' | 'wrong' | 'weak' | 'password', message: string) { super(message); }
}

/** One sign-in in the file: what it is (names only) and its value. */
export interface CredsItem {
  /** Stable over `dop connect --export --update`: the Credential refers to it (`source: { file, item }`). */
  id: string;
  /** The id of the sign-in in the person's scan (gh:github.com:anna): --update finds the item again by it. */
  sid: string;
  title: string;
  type: string;
  /** The Credential's name core proposes for it. */
  credential?: string;
  /** Where it came from, names only (`{ cli: gh, host, account }`): never used to fetch anything. */
  from?: Record<string, string>;
  /** When the sign-in ends, if its source said so (ISO). */
  expires?: string;
  /** A Bitbucket workspace and the like, for the stored form of the value. */
  workspace?: string;
  value: string;
}
export type CredsItemMeta = Omit<CredsItem, 'value'>;

export interface CredsHeader {
  v: 1;
  created: string;
  updated?: string;
  count: number;
  kdf: { alg: 'scrypt'; N: number; r: number; p: number; salt: string };
  aead: 'aes-256-gcm';
  nonce: string;
  /** Only when the person allowed it at export: the items without their values. */
  items?: { id: string; title: string; type: string; expires?: string }[];
}
export interface CredsPayload { v: 1; created: string; updated?: string; items: CredsItem[] }

const scrypt = (pw: Buffer, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> => new Promise((res, rej) => {
  const o: ScryptOptions = { N: n, r, p, maxmem: 160 * n * r + 16 * 1024 * 1024 };
  scryptCb(pw, salt, 32, o, (e, k) => (e ? rej(e) : res(k)));
});

/** The header of a file, checked; throws CredsFileError('format') when it is not one dop writes. */
export function readCredsHeader(text: string): CredsHeader {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0] !== CREDS_FILE_MAGIC) throw new CredsFileError('format', 'not a dop credentials file (its first line is not "dop-credentials 1")');
  let h: CredsHeader;
  try { h = JSON.parse(lines[1] ?? '') as CredsHeader; } catch { throw new CredsFileError('format', 'the header of the credentials file is not JSON'); }
  const k = h?.kdf;
  if (h?.v !== 1 || h.aead !== 'aes-256-gcm' || !k || k.alg !== 'scrypt' || typeof h.nonce !== 'string' || typeof k.salt !== 'string' || !Number.isInteger(h.count)) throw new CredsFileError('format', 'the header of the credentials file is not one this dop reads (version 1, scrypt, aes-256-gcm)');
  if (!Number.isInteger(k.N) || k.N < N_MIN || k.N > N_MAX || (k.N & (k.N - 1)) !== 0 || !Number.isInteger(k.r) || k.r < 8 || k.r > 16 || !Number.isInteger(k.p) || k.p < 1 || k.p > 4) {
    throw new CredsFileError('weak', `the key derivation of the credentials file is outside what dop accepts (scrypt N from 2^17 to 2^20, r 8–16, p 1–4): export it again with dop connect --export`);
  }
  if (Buffer.from(k.salt, 'base64').length < 16 || Buffer.from(h.nonce, 'base64').length !== 12) throw new CredsFileError('format', 'the salt or nonce of the credentials file has the wrong length');
  return h;
}

/** A new file of these items. `created`: kept from the file this one replaces (--update). */
export async function encryptCredsFile(items: CredsItem[], password: string, o: { publicMeta?: boolean; now?: Date; created?: string; kdf?: { N: number; r: number; p: number } } = {}): Promise<string> {
  if (password.length < PASSWORD_MIN) throw new CredsFileError('password', `the password needs at least ${PASSWORD_MIN} characters`);
  const kdf = o.kdf ?? KDF_DEFAULT;
  if (kdf.N < N_MIN) throw new CredsFileError('weak', 'scrypt N below 2^17 is not written');
  const now = (o.now ?? new Date()).toISOString();
  const salt = randomBytes(32), nonce = randomBytes(12);
  const header: CredsHeader = {
    v: 1, created: o.created ?? now, ...(o.created ? { updated: now } : {}), count: items.length,
    kdf: { alg: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, salt: salt.toString('base64') }, aead: 'aes-256-gcm', nonce: nonce.toString('base64'),
    ...(o.publicMeta ? { items: items.map((i) => ({ id: i.id, title: i.title, type: i.type, ...(i.expires ? { expires: i.expires } : {}) })) } : {}),
  };
  const head = `${CREDS_FILE_MAGIC}\n${JSON.stringify(header)}`;
  const pw = Buffer.from(password.normalize('NFC'), 'utf8');
  const key = await scrypt(pw, salt, kdf.N, kdf.r, kdf.p);
  pw.fill(0);
  const payload: CredsPayload = { v: 1, created: header.created, ...(header.updated ? { updated: header.updated } : {}), items };
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(Buffer.from(head, 'utf8'));
    const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    return `${head}\n${body.toString('base64')}\n`;
  } finally { key.fill(0); plain.fill(0); }
}

/**
 * The items of a file. A wrong password and a file changed anywhere (header or body) both throw
 * CredsFileError('wrong'), from the tag check alone.
 */
export async function decryptCredsFile(text: string, password: string): Promise<{ header: CredsHeader; payload: CredsPayload }> {
  const header = readCredsHeader(text);
  const lines = text.replace(/\r/g, '').split('\n');
  const head = `${lines[0]}\n${lines[1]}`;
  const body = Buffer.from((lines[2] ?? '').trim(), 'base64');
  if (body.length < 17) throw new CredsFileError('format', 'the credentials file has no encrypted part');
  const pw = Buffer.from(password.normalize('NFC'), 'utf8');
  const k = header.kdf;
  const key = await scrypt(pw, Buffer.from(k.salt, 'base64'), k.N, k.r, k.p);
  pw.fill(0);
  let plain: Buffer;
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(header.nonce, 'base64'));
    d.setAAD(Buffer.from(head, 'utf8'));
    d.setAuthTag(body.subarray(body.length - 16));
    plain = Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
  } catch {
    throw new CredsFileError('wrong', 'wrong password, or the file was changed');
  } finally { key.fill(0); }
  try {
    const payload = JSON.parse(plain.toString('utf8')) as CredsPayload;
    if (payload?.v !== 1 || !Array.isArray(payload.items)) throw new Error('shape');
    for (const i of payload.items) if (typeof i?.id !== 'string' || typeof i.value !== 'string' || typeof i.type !== 'string') throw new Error('item');
    return { header, payload };
  } catch { throw new CredsFileError('format', 'the credentials file opened, but its content is not one dop writes'); } finally { plain.fill(0); }
}

/** A new item id: short, random, stable from then on. */
export function newItemId(): string { return `i-${randomBytes(5).toString('hex')}`; }

/** The ids of a re-export: each sign-in keeps the id it had in the old file (by its scan id), the new ones get new ids. */
export function keepIds<T extends { sid: string }>(items: T[], old: { id: string; sid: string }[]): (T & { id: string })[] {
  const used = new Set<string>();
  return items.map((i) => {
    const prev = old.find((o) => o.sid === i.sid && !used.has(o.id));
    const id = prev?.id ?? newItemId();
    used.add(id);
    return { ...i, id };
  });
}
