/**
 * The age file format (https://age-encryption.org/v1), with node:crypto only: what an encrypted profile export is
 * written in (docs/profile-export.md). A file made here opens with `age -d`, and a file of `age -p` or `age -r` opens here.
 *
 * - Recipients: a passphrase (the `scrypt` stanza, alone in its file) or X25519 public keys (`age1…`).
 * - The header is authenticated (HMAC-SHA256 under a key from the file key); the payload is ChaCha20-Poly1305 in
 *   64 KiB chunks with a counter and a last-chunk flag, so a cut, reordered or changed file never opens.
 * - Decryption takes a passphrase or identities (`AGE-SECRET-KEY-1…`); a scrypt work factor above MAX_LOG_N is
 *   refused (it would take more memory than core may use).
 */
import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, scrypt, scryptSync, timingSafeEqual, type KeyObject } from 'node:crypto';

const INTRO = 'age-encryption.org/v1';
const CHUNK = 64 * 1024;
/** age's own default work factor; files of `age -p` use it. */
export const DEFAULT_LOG_N = 18;
/** 2^18 × 8 × 128 bytes = 256 MiB of memory for one try. */
export const MAX_LOG_N = 18;

export class AgeError extends Error {
  constructor(readonly code: 'format' | 'no-match' | 'damaged' | 'work-factor' | 'input', message: string) { super(message); this.name = 'AgeError'; }
}

// ---------------------------------------------------------------- base64 (RFC 4648 without padding) and bech32
const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
function unb64(s: string): Buffer {
  if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) throw new AgeError('format', 'not base64 in the header');
  const b = Buffer.from(s, 'base64');
  // canonical only: re-encoding gives the same text
  if (b64(b) !== s) throw new AgeError('format', 'not canonical base64 in the header');
  return b;
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i]!;
  }
  return chk >>> 0;
}
const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convert(data: Uint8Array | number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0; let bits = 0; const out: number[] = []; const max = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & max); } }
  if (pad) { if (bits) out.push((acc << (to - bits)) & max); } else if (bits >= from || ((acc << (to - bits)) & max)) throw new AgeError('format', 'bad bech32 padding');
  return out;
}
export function bech32Encode(hrp: string, data: Buffer): string {
  const h = hrp.toLowerCase();
  const d = convert(data, 8, 5, true);
  const mod = polymod([...hrpExpand(h), ...d, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${h}1${[...d, ...chk].map((x) => CHARSET[x]).join('')}`;
}
export function bech32Decode(s: string): { hrp: string; data: Buffer } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new AgeError('format', 'mixed case in a key');
  const x = s.toLowerCase();
  const pos = x.lastIndexOf('1');
  if (pos < 1 || pos + 7 > x.length) throw new AgeError('format', 'not a bech32 key');
  const hrp = x.slice(0, pos);
  const d = [...x.slice(pos + 1)].map((c) => { const i = CHARSET.indexOf(c); if (i < 0) throw new AgeError('format', 'not a bech32 key'); return i; });
  if (polymod([...hrpExpand(hrp), ...d]) !== 1) throw new AgeError('format', 'the key has a typo (checksum)');
  return { hrp, data: Buffer.from(convert(d.slice(0, -6), 5, 8, false)) };
}

// ---------------------------------------------------------------- X25519 keys
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const privOf = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: 'der', type: 'pkcs8' });
const pubOf = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' });
const rawPub = (k: KeyObject) => (k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(SPKI.length);
const rawPriv = (k: KeyObject) => (k.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(PKCS8.length);

/** A new identity: the secret key (AGE-SECRET-KEY-1…) and its recipient (age1…). */
export function generateIdentity(): { identity: string; recipient: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { identity: bech32Encode('age-secret-key-', rawPriv(privateKey)).toUpperCase(), recipient: bech32Encode('age', rawPub(publicKey)) };
}

export function parseRecipient(s: string): Buffer {
  const { hrp, data } = bech32Decode(s.trim());
  if (hrp !== 'age' || data.length !== 32) throw new AgeError('input', 'a recipient is an age X25519 public key: age1…');
  return data;
}

/** The secret keys in an identity file (comments and blank lines allowed). */
export function parseIdentities(text: string): Buffer[] {
  const keys = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!keys.length) throw new AgeError('input', 'no AGE-SECRET-KEY-1… line in the identity');
  return keys.map((k) => {
    const { hrp, data } = bech32Decode(k);
    if (hrp !== 'age-secret-key-' || data.length !== 32) throw new AgeError('input', 'an identity is an age X25519 secret key: AGE-SECRET-KEY-1…');
    return data;
  });
}

export function recipientOf(identity: string): string {
  return bech32Encode('age', rawPub(createPublicKey(privOf(parseIdentities(identity)[0]!))));
}

// ---------------------------------------------------------------- primitives
const hkdf = (ikm: Buffer, salt: Buffer, info: string) => Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));
function seal(key: Buffer, nonce: Buffer, data: Buffer): Buffer {
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}
function open(key: Buffer, nonce: Buffer, data: Buffer): Buffer | undefined {
  if (data.length < 16) return undefined;
  try {
    const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    d.setAuthTag(data.subarray(-16));
    return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  } catch { return undefined; }
}
const ZERO12 = Buffer.alloc(12);
const scryptArgs = (pass: string, salt: Buffer, logN: number) =>
  [Buffer.from(pass.normalize('NFC'), 'utf8'), Buffer.concat([Buffer.from('age-encryption.org/v1/scrypt'), salt]), 32, { N: 2 ** logN, r: 8, p: 1, maxmem: 2 ** logN * 8 * 128 + 32 * 1024 * 1024 }] as const;
const scryptKey = (pass: string, salt: Buffer, logN: number) => scryptSync(...scryptArgs(pass, salt, logN));
/** The same off the main thread: a server stays responsive while a passphrase is worked (about a second at 2^18). */
const scryptKeyAsync = (pass: string, salt: Buffer, logN: number) =>
  new Promise<Buffer>((res, rej) => { scrypt(...scryptArgs(pass, salt, logN), (e, k) => (e ? rej(e) : res(k))); });

interface Stanza { type: string; args: string[]; body: Buffer }

function stanzaText(s: Stanza): string {
  const body = b64(s.body);
  const lines: string[] = [];
  for (let i = 0; i < body.length; i += 64) lines.push(body.slice(i, i + 64));
  // the last line is shorter than 64 columns: an empty one when the body fills the last
  if (body.length % 64 === 0) lines.push('');
  return `-> ${[s.type, ...s.args].join(' ')}\n${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- encrypt
export type AgeTo = { passphrase: string; logN?: number } | { recipients: string[] };

export function encrypt(plain: Buffer, to: AgeTo, pre?: { salt: Buffer; key: Buffer }): Buffer {
  const fileKey = randomBytes(16);
  const stanzas: Stanza[] = [];
  if ('passphrase' in to) {
    if (!to.passphrase) throw new AgeError('input', 'an empty passphrase');
    const logN = to.logN ?? DEFAULT_LOG_N;
    const salt = pre?.salt ?? randomBytes(16);
    stanzas.push({ type: 'scrypt', args: [b64(salt), String(logN)], body: seal(pre?.key ?? scryptKey(to.passphrase, salt, logN), ZERO12, fileKey) });
  } else {
    if (!to.recipients.length) throw new AgeError('input', 'no recipient');
    for (const r of to.recipients) {
      const pk = parseRecipient(r);
      const eph = generateKeyPairSync('x25519');
      const share = rawPub(eph.publicKey);
      const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pubOf(pk) });
      if (shared.every((x) => x === 0)) throw new AgeError('input', 'a recipient key of low order');
      stanzas.push({ type: 'X25519', args: [b64(share)], body: seal(hkdf(shared, Buffer.concat([share, pk]), 'age-encryption.org/v1/X25519'), ZERO12, fileKey) });
    }
  }
  const head = `${INTRO}\n${stanzas.map(stanzaText).join('')}---`;
  const mac = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(head).digest();
  const nonce = randomBytes(16);
  const key = hkdf(fileKey, nonce, 'payload');
  const parts: Buffer[] = [Buffer.from(`${head} ${b64(mac)}\n`), nonce];
  const n = Math.max(1, Math.ceil(plain.length / CHUNK));
  for (let i = 0; i < n; i++) parts.push(seal(key, chunkNonce(i, i === n - 1), plain.subarray(i * CHUNK, (i + 1) * CHUNK)));
  return Buffer.concat(parts);
}

function chunkNonce(i: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  n.writeUIntBE(i, 5, 6);
  n[11] = last ? 1 : 0;
  return n;
}

// ---------------------------------------------------------------- decrypt
export function isAge(b: Buffer): boolean { return b.subarray(0, INTRO.length + 1).toString('latin1') === `${INTRO}\n`; }

function parseHeader(file: Buffer): { stanzas: Stanza[]; head: string; mac: Buffer; rest: Buffer } {
  if (!isAge(file)) throw new AgeError('format', 'not an age file (age-encryption.org/v1)');
  let pos = INTRO.length + 1;
  const line = (): string => {
    const e = file.indexOf(0x0a, pos);
    if (e < 0) throw new AgeError('format', 'the header ends too early');
    const s = file.subarray(pos, e).toString('latin1');
    if (!/^[\x20-\x7e]*$/.test(s)) throw new AgeError('format', 'a header line that is not text');
    pos = e + 1;
    return s;
  };
  const stanzas: Stanza[] = [];
  for (;;) {
    const start = pos;
    const l = line();
    if (l.startsWith('--- ')) {
      const head = file.subarray(0, start).toString('latin1') + '---';
      return { stanzas, head, mac: unb64(l.slice(4)), rest: file.subarray(pos) };
    }
    if (!l.startsWith('-> ')) throw new AgeError('format', 'a header line that is neither a stanza nor the MAC');
    const [type, ...args] = l.slice(3).split(' ');
    if (!type || args.some((a) => !a)) throw new AgeError('format', 'an empty stanza argument');
    const body: string[] = [];
    for (;;) {
      const b = line();
      if (b.length > 64) throw new AgeError('format', 'a stanza line longer than 64 columns');
      body.push(b);
      if (b.length < 64) break;
    }
    stanzas.push({ type, args, body: unb64(body.join('')) });
  }
}

export type AgeFrom = { passphrase: string } | { identities: string };

/** encrypt() with the passphrase worked off the main thread. */
export async function encryptAsync(plain: Buffer, to: AgeTo): Promise<Buffer> {
  if (!('passphrase' in to) || !to.passphrase) return encrypt(plain, to);
  const salt = randomBytes(16);
  return encrypt(plain, to, { salt, key: await scryptKeyAsync(to.passphrase, salt, to.logN ?? DEFAULT_LOG_N) });
}

/** decrypt() with the passphrase worked off the main thread; every check before the work stays in decrypt(). */
export async function decryptAsync(file: Buffer, from: AgeFrom): Promise<Buffer> {
  if (!('passphrase' in from)) return decrypt(file, from);
  const { stanzas } = parseHeader(file);
  const s = stanzas.length === 1 && stanzas[0]!.type === 'scrypt' ? stanzas[0]! : undefined;
  const salt = s && s.args.length === 2 ? unb64(s.args[0]!) : undefined;
  const logN = s && s.args.length === 2 && /^[1-9][0-9]?$/.test(s.args[1]!) ? Number(s.args[1]) : undefined;
  // not a well-formed passphrase file: decrypt() says why, before any work
  if (!s || !salt || salt.length !== 16 || logN === undefined || logN > MAX_LOG_N || s.body.length !== 32) return decrypt(file, from);
  return decrypt(file, from, { key: await scryptKeyAsync(from.passphrase, salt, logN) });
}

export function decrypt(file: Buffer, from: AgeFrom, pre?: { key: Buffer }): Buffer {
  const { stanzas, head, mac, rest } = parseHeader(file);
  let fileKey: Buffer | undefined;
  const scrypts = stanzas.filter((s) => s.type === 'scrypt');
  if (scrypts.length && stanzas.length !== 1) throw new AgeError('format', 'a scrypt stanza must be alone in its file');
  if ('passphrase' in from) {
    const s = scrypts[0];
    if (!s) throw new AgeError('no-match', 'this file is not for a passphrase: it needs an identity (AGE-SECRET-KEY-1…)');
    if (s.args.length !== 2 || !/^[1-9][0-9]?$/.test(s.args[1]!)) throw new AgeError('format', 'a bad scrypt stanza');
    const salt = unb64(s.args[0]!);
    const logN = Number(s.args[1]);
    if (salt.length !== 16) throw new AgeError('format', 'a bad scrypt salt');
    if (logN > MAX_LOG_N) throw new AgeError('work-factor', `the passphrase work factor ${logN} is above ${MAX_LOG_N}: make the file again with the default`);
    if (s.body.length !== 32) throw new AgeError('format', 'a bad scrypt stanza body');
    fileKey = open(pre?.key ?? scryptKey(from.passphrase, salt, logN), ZERO12, s.body);
    if (!fileKey) throw new AgeError('no-match', 'wrong passphrase');
  } else {
    if (scrypts.length) throw new AgeError('no-match', 'this file is for a passphrase, not an identity');
    const ids = parseIdentities(from.identities);
    outer: for (const s of stanzas.filter((x) => x.type === 'X25519')) {
      if (s.args.length !== 1 || s.body.length !== 32) throw new AgeError('format', 'a bad X25519 stanza');
      const share = unb64(s.args[0]!);
      if (share.length !== 32) throw new AgeError('format', 'a bad X25519 share');
      for (const id of ids) {
        const priv = privOf(id);
        const shared = diffieHellman({ privateKey: priv, publicKey: pubOf(share) });
        if (shared.every((x) => x === 0)) throw new AgeError('format', 'a share of low order');
        const k = open(hkdf(shared, Buffer.concat([share, rawPub(createPublicKey(priv))]), 'age-encryption.org/v1/X25519'), ZERO12, s.body);
        if (k) { fileKey = k; break outer; }
      }
    }
    if (!fileKey) throw new AgeError('no-match', 'none of the identities opens this file');
  }
  const want = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(head).digest();
  if (mac.length !== 32 || !timingSafeEqual(mac, want)) throw new AgeError('damaged', 'the header was changed (its MAC does not match)');
  if (rest.length < 16 + 16) throw new AgeError('damaged', 'the file is cut short');
  const key = hkdf(fileKey, rest.subarray(0, 16), 'payload');
  const body = rest.subarray(16);
  const out: Buffer[] = [];
  const step = CHUNK + 16;
  const n = Math.ceil(body.length / step);
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const c = body.subarray(i * step, (i + 1) * step);
    const p = open(key, chunkNonce(i, last), c);
    if (!p) throw new AgeError('damaged', last ? 'the file was changed or cut short' : 'the file was changed');
    if (last && p.length === 0 && i > 0) throw new AgeError('damaged', 'an empty last chunk');
    out.push(p);
  }
  return Buffer.concat(out);
}
