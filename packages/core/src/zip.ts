/**
 * A small zip writer and reader (no dependency) for the Markdown knowledge export (docs/knowledge-export.md): text
 * files only, deflated, no zip64, no encryption (an age file wraps the zip when it is encrypted). The reader takes
 * what this writer and the usual zip tools make (stored or deflated entries) and refuses what is too large before it
 * inflates it: at most `maxFiles` entries and `maxBytes` of text in all, each entry inflated with that cap.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class ZipError extends Error { constructor(message: string) { super(message); this.name = 'ZipError'; } }

export interface ZipFile { path: string; text: string }

/** DOS time and date of a moment (zip keeps local time to 2 s; UTC here, so the same files give the same bytes). */
function dos(at: number): { time: number; date: number } {
  const d = new Date(at);
  return { time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2), date: ((Math.max(1980, d.getUTCFullYear()) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate() };
}

export function zip(files: ZipFile[], at = Date.now()): Buffer {
  const { time, date } = dos(at);
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const raw = Buffer.from(f.text, 'utf8');
    const data = deflateRawSync(raw);
    const crc = crc32(raw);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    local.push(h, name, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += h.length + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

export const isZip = (b: Buffer): boolean => b.length >= 4 && b.readUInt32LE(0) === 0x04034b50;

/** The text files of a zip; folders are skipped. */
export function unzip(b: Buffer, o: { maxFiles?: number; maxBytes?: number } = {}): ZipFile[] {
  return unzipEntries(b, o).map((e) => ({ path: e.path, text: e.data.toString('utf8') }));
}

/** The files of a zip as bytes (their text may be in another encoding); folders are skipped. */
export function unzipEntries(b: Buffer, o: { maxFiles?: number; maxBytes?: number } = {}): { path: string; data: Buffer }[] {
  const maxFiles = o.maxFiles ?? 5000;
  const maxBytes = o.maxBytes ?? 64 * 1024 * 1024;
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) if (b.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new ZipError('not a zip file (no end of its directory)');
  const count = b.readUInt16LE(e + 10);
  const cdAt = b.readUInt32LE(e + 16);
  if (count > maxFiles) throw new ZipError(`the zip has ${count} entries: at most ${maxFiles}`);
  const out: { path: string; data: Buffer }[] = [];
  let total = 0;
  let p = cdAt;
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) throw new ZipError('the zip directory is damaged');
    const method = b.readUInt16LE(p + 10);
    const crc = b.readUInt32LE(p + 16);
    const csize = b.readUInt32LE(p + 20);
    const usize = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32);
    const lh = b.readUInt32LE(p + 42);
    const flags = b.readUInt16LE(p + 8);
    const rawName = b.subarray(p + 46, p + 46 + nl);
    // without the UTF-8 flag, older Windows tools write names in the DOS code page: keep them readable
    let path = rawName.toString('utf8');
    if (!(flags & 0x800) && path.includes('\uFFFD')) { try { path = new TextDecoder('ibm866').decode(rawName); } catch { /* no such code page here: as it is */ } }
    p += 46 + nl + xl + cl;
    if (path.endsWith('/')) continue;
    if (lh + 30 > b.length || b.readUInt32LE(lh) !== 0x04034b50) throw new ZipError(`${path}: its entry is damaged`);
    const start = lh + 30 + b.readUInt16LE(lh + 26) + b.readUInt16LE(lh + 28);
    if (start + csize > b.length) throw new ZipError(`${path}: cut short`);
    total += usize;
    if (usize > maxBytes || total > maxBytes) throw new ZipError(`the zip holds more than ${Math.round(maxBytes / 1024 / 1024)} MB of text`);
    const data = b.subarray(start, start + csize);
    let raw: Buffer;
    if (method === 0) raw = Buffer.from(data);
    else if (method === 8) { try { raw = inflateRawSync(data, { maxOutputLength: Math.max(1, usize) }); } catch { throw new ZipError(`${path}: does not inflate (or is larger than it says)`); } }
    else throw new ZipError(`${path}: compression method ${method} is not read here (stored or deflated only)`);
    if (raw.length !== usize || crc32(raw) !== crc) throw new ZipError(`${path}: its checksum does not match`);
    out.push({ path, data: raw });
  }
  return out;
}
