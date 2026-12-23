/**
 * SSH keys for ToolServers of type ssh (SPEC §5.10.12): a key pair made in dop, the public line a person pastes on a
 * server, fingerprints, and the host keys `ssh-keyscan` reports. No secret leaves this file except as the return
 * value of `generateSshKey` (which the caller stores encrypted at once) and nothing is written to disk.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const sshString = (b: Buffer | string) => { const x = typeof b === 'string' ? Buffer.from(b) : b; return Buffer.concat([u32(x.length), x]); };
const sshMpint = (b: Buffer) => { let x = b; while (x.length > 1 && x[0] === 0 && !(x[1]! & 0x80)) x = x.subarray(1); if (x[0]! & 0x80) x = Buffer.concat([Buffer.from([0]), x]); return sshString(x); };

/** `SHA256:…` of a public key blob, as `ssh-keygen -lf` prints it. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** The blob of a public key line ("ssh-ed25519 AAAA… comment"), checked to say what it claims. */
export function parsePublicLine(line: string): { type: string; blob: Buffer; base64: string; fingerprint: string } {
  const m = /^\s*(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa|sk-ssh-ed25519@openssh\.com)\s+([A-Za-z0-9+/]+={0,2})(?:\s.*)?$/.exec(line);
  if (!m) throw new Error('not an SSH public key line (ssh-ed25519 AAAA…)');
  const blob = Buffer.from(m[2]!, 'base64');
  if (blob.length < 8) throw new Error('the key is too short');
  const n = blob.readUInt32BE(0);
  if (blob.subarray(4, 4 + n).toString() !== m[1]) throw new Error('the key says another type inside');
  return { type: m[1]!, blob, base64: m[2]!, fingerprint: fingerprint(blob) };
}

/** The OpenSSH private key format for one unencrypted ed25519 key (what `ssh-keygen -t ed25519 -N ''` writes). */
function opensshEd25519(pub: Buffer, seed: Buffer, comment: string): string {
  const pubBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4);
  let priv = Buffer.concat([check, check, sshString('ssh-ed25519'), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(comment)]);
  const pad: number[] = [];
  for (let i = 1; (priv.length + pad.length) % 8 !== 0; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshString('none'), sshString('none'), sshString(''), u32(1), sshString(pubBlob), sshString(priv)]);
  const b64 = body.toString('base64').replace(/(.{70})/g, '$1\n').replace(/\n$/, '');
  const label = 'OPENSSH PRIVATE ' + 'KEY';
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

export interface SshKeyPair {
  /** The private key in OpenSSH format: store it encrypted at once, never show it. */
  privateKey: string;
  /** "ssh-ed25519 AAAA… comment" */
  publicKey: string;
  fingerprint: string;
}

/** A new ed25519 key pair, in memory only. */
export function generateSshKey(comment = 'devops-operator'): SshKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pj = publicKey.export({ format: 'jwk' }) as { x: string };
  const sj = privateKey.export({ format: 'jwk' }) as { d: string };
  const pub = Buffer.from(pj.x, 'base64url');
  const seed = Buffer.from(sj.d, 'base64url');
  const c = comment.replace(/[^\w@.:-]/g, '-').slice(0, 60);
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  return { privateKey: opensshEd25519(pub, seed, c), publicKey: `ssh-ed25519 ${blob.toString('base64')} ${c}`, fingerprint: fingerprint(blob) };
}

/**
 * The public line of a private key: from the header of an OpenSSH key (also an encrypted one), or derived from a PEM
 * key (RSA, ed25519, ECDSA). Throws when it is not a private key.
 */
export function publicLineOf(privateKey: string, comment = ''): { publicKey: string; fingerprint: string; type: string } {
  const k = privateKey.trim();
  const tail = comment ? ` ${comment}` : '';
  const om = /^-----BEGIN OPENSSH PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END OPENSSH PRIVATE KEY-----$/.exec(k);
  if (om) {
    const b = Buffer.from(om[1]!.replace(/\s+/g, ''), 'base64');
    const magic = 'openssh-key-v1\0';
    if (b.subarray(0, magic.length).toString('latin1') !== magic) throw new Error('not an OpenSSH private key');
    let o = magic.length;
    const next = () => { const n = b.readUInt32BE(o); const v = b.subarray(o + 4, o + 4 + n); o += 4 + n; return v; };
    next(); next(); next(); // cipher, kdf, kdf options
    const count = b.readUInt32BE(o); o += 4;
    if (count !== 1) throw new Error('the file holds more than one key');
    const blob = next();
    const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString();
    return { publicKey: `${type} ${blob.toString('base64')}${tail}`, fingerprint: fingerprint(blob), type };
  }
  let pub;
  try { pub = createPublicKey(createPrivateKey(k)); } catch { throw new Error('not a private key (OpenSSH or PEM)'); }
  const jwk = pub.export({ format: 'jwk' }) as { kty: string; crv?: string; x?: string; y?: string; n?: string; e?: string };
  let blob: Buffer;
  let type: string;
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') { type = 'ssh-ed25519'; blob = Buffer.concat([sshString(type), sshString(Buffer.from(jwk.x!, 'base64url'))]); }
  else if (jwk.kty === 'RSA') { type = 'ssh-rsa'; blob = Buffer.concat([sshString(type), sshMpint(Buffer.from(jwk.e!, 'base64url')), sshMpint(Buffer.from(jwk.n!, 'base64url'))]); }
  else if (jwk.kty === 'EC' && /^P-(256|384|521)$/.test(jwk.crv ?? '')) {
    const bits = jwk.crv!.slice(2);
    type = `ecdsa-sha2-nistp${bits}`;
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    blob = Buffer.concat([sshString(type), sshString(`nistp${bits}`), sshString(point)]);
  } else throw new Error(`a ${jwk.kty} key is not supported for SSH`);
  return { publicKey: `${type} ${blob.toString('base64')}${tail}`, fingerprint: fingerprint(blob), type };
}

/**
 * The line a person puts into ~/.ssh/authorized_keys of the account dop signs in as: only from dop's address, and
 * no agent, X11 or port forwarding. Without an address it has no `from=` and says so in the note.
 */
export function authorizedKeysLine(publicKey: string, egress?: string): string {
  const { type, base64 } = parsePublicLine(publicKey);
  const comment = publicKey.trim().split(/\s+/)[2] ?? 'devops-operator';
  const from = egress?.trim();
  if (from && !/^[0-9A-Fa-f:.,/*?]+$/.test(from)) throw new Error('the address is one IP address or a pattern like 192.0.2.10 or 192.0.2.0/24');
  const opts = [...(from ? [`from="${from}"`] : []), 'no-agent-forwarding', 'no-X11-forwarding', 'no-port-forwarding'].join(',');
  return `${opts} ${type} ${base64} ${comment}`;
}

/** The line for TrustedUserCAKeys (an ssh-ca credential: the CA's public key). */
export function trustedCaLine(caPrivateKey: string): string {
  return publicLineOf(caPrivateKey, 'devops-operator-ca').publicKey;
}

export interface ScannedKey { type: string; key: string; fingerprint: string }

/** The keys in `ssh-keyscan` output ("host keytype base64" per line), fingerprinted; comments and junk ignored. */
export function parseKeyscan(out: string): ScannedKey[] {
  const seen = new Set<string>();
  const keys: ScannedKey[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    try {
      const p = parsePublicLine(`${parts[1]} ${parts[2]}`);
      const key = `${p.type} ${p.base64}`;
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push({ type: p.type, key, fingerprint: p.fingerprint });
    } catch { /* not a key line */ }
  }
  const rank = (t: string) => (t === 'ssh-ed25519' ? 0 : t.startsWith('ecdsa') ? 1 : 2);
  return keys.sort((a, b) => rank(a.type) - rank(b.type));
}

/** The command a person runs on the server to print its real fingerprint, per key type. */
export function fingerprintCommand(type: string): string {
  const file = type === 'ssh-ed25519' ? 'ed25519' : type.startsWith('ecdsa') ? 'ecdsa' : 'rsa';
  return `ssh-keygen -lf /etc/ssh/ssh_host_${file}_key.pub`;
}
