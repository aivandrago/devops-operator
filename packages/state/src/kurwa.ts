/** The store module (KurwaDB, `@kurwa/core`): the part of its interface dop uses, and how it is loaded. */
import { createRequire } from 'node:module';

/** A chain row as the native store keeps it: dop's audit shape, `data` as canonical JSON text. */
export interface KurwaChainRow { seq: number; at: number; task?: string | null; actor: string; kind: string; data: string; prev: string; hash: string }

/** A chain checkpoint: rows `..= seq` closed, `hash`/`at` of row `seq`, signed with key `keyId` (empty: unsigned). */
export interface KurwaCheckpoint { seq: number; hash: string; at: number; made: number; rows: number; prev: string; keyId: string; sig: string; id: string }

/** The part of the native store's interface dop uses. */
export interface KurwaStore {
  put(coll: string, records: { id: number; body: string; fields?: Record<string, string | number | (string | number)[]>; text?: string | { weight: number; text: string }[]; terms?: string[]; vector?: Float32Array | number[]; embed?: boolean; indexOnly?: boolean }[]): void;
  get(coll: string, id: number): { id: number; body: string; text: string[] } | undefined;
  getBodies(coll: string, ids: number[]): string[];
  delete(coll: string, id: number): boolean;
  dropCollection(coll: string): void;
  count(coll: string): number;
  ids(coll: string): number[];
  list(coll: string, q: { field: string; eq?: string | number; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): number[];
  search(coll: string, q: { text?: string; terms?: string[]; vector?: Float32Array | number[]; embed?: boolean; filters?: Record<string, string | number | (string | number)[] | { gte?: number; lt?: number }>; k: number }): { id: number; score: number; bm25?: number; cos?: number }[];
  /** The records whose words are closest to a new text, 0 to 1 (an older addon has none). */
  alike?(coll: string, q: { terms: string[]; filters?: Record<string, string | number | (string | number)[]>; k?: number; min?: number }): { id: number; score: number }[];
  loadEmbedder(dir: string): number;
  embed(text: string): Float32Array;
  /** Give memory back after a bulk load (an older addon has none). */
  trim?(): void;
  cacheGet(key: string): string | undefined;
  cacheSet(key: string, value: string, ttlMs?: number): void;
  cacheDel(key: string): boolean;
  cacheScan(prefix: string, limit?: number): { key: string; value: string }[];
  counterAdd(items: { name: string; delta: number; limit?: number; expiresAt?: number }[]): { ok: boolean; values: number[]; refused?: number };
  counterGet(name: string): number;
  chainImportMany(stream: string, rows: KurwaChainRow[]): number;
  chainRead(stream: string, fromSeq?: number, limit?: number): KurwaChainRow[];
  chainLast(stream: string): { seq: number; hash: string };
  /** `keys`: key id → key, to check the signatures of the chain's checkpoints (a module without checkpoints ignores it). */
  chainVerify(stream: string, keys?: Record<string, Buffer>): { ok: boolean; rows: number; brokenAt?: number; reason?: string; from?: number; checkpoints?: number; unchecked?: number };
  /** Chain retention (ADR 0017 §5.1 need 3): close rows `..= upto` with a checkpoint signed by `key` (HMAC-SHA-256), the rows moved to an archive file; a module without it has none. */
  chainCheckpoint?(stream: string, upto: number, o?: { keyId?: string; key?: Buffer; archive?: boolean }): KurwaCheckpoint;
  chainCheckpoints?(stream: string): KurwaCheckpoint[];
  /** The first row a chain still holds (1 until a checkpoint). */
  chainFirst?(stream: string): number;
  /** Step-0 features (schemas, ordered indexes, unique keys, sequences): a store module without them has none of these. */
  schemaSet?(coll: string, def?: { version?: number; unique?: { name: string; fields: string[] }[]; indexes?: { name: string; fields: string[] }[]; keepLast?: { by: string[]; keep: number }; ttlMs?: number; coldBodies?: boolean; fieldIndex?: boolean }): void;
  schema?(coll: string): { version: number; coldBodies?: boolean; fieldIndex?: boolean } | undefined;
  /** The parsed bodies (JSON) of the records an ordered index read finds, in one call (a module without it: listIndex + getBodies). */
  listIndexJson?(coll: string, q: { index: string; prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): unknown[];
  listIndex?(coll: string, q: { index: string; prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): number[];
  getUnique?(coll: string, name: string, key: (string | number)[]): { id: number; body: string } | undefined;
  seqNext?(name: string, n?: number): number;
  /** Key sets (ADR 0017 step 2): a store module without them has none of these. */
  setPut?(set: string, items: { key: string; at?: number; exp?: number; val?: string }[]): void;
  setGet?(set: string, key: string): { at: number; exp: number; val?: string } | undefined;
  setFirst?(set: string, keys: string[], now: number): { key: string; index: number; at: number; exp: number; val?: string } | undefined;
  setDel?(set: string, keys: string[]): number;
  setDrop?(set: string): void;
  setCount?(set: string): number;
  setScan?(set: string): { hash: string; at: number; exp: number; val?: string }[];
  setMemory?(): number;
  /**
   * Several writes as one (step 0): all or none. `put`/`delete` name a collection, a condition that fails (or a unique
   * key taken) writes nothing and says which. A store module older than step 0 has none.
   */
  txn?(ops: KurwaTxnOp[], conds?: KurwaTxnCond[]): { ok: boolean; failed?: { index: number; kind: string; message: string }; lsn?: number };
  sync(): void;
  stats(): { collections: number; docs: number; vectors: number; cacheEntries: number; counters: number; chains: number; chainRows: number; walBytes: number; chainBytes: number; generation: number; recoveredCut: number };
  close(): void;
}

export type KurwaTxnOp = { put: string; record: { id: number; body: string; fields?: Record<string, string | number | (string | number)[]>; terms?: string[]; text?: string | { weight: number; text: string }[]; vector?: Float32Array | number[]; embed?: boolean } } | { delete: string; id: number }
  /** A chain row with the transaction (the audit row and its chain row as one). */
  | { chain: string; row: { at: number; task?: string; actor: string; kind: string; data: string } };
export type KurwaTxnCond = { coll: string; id: number; version: number } | { coll: string; id: number; exists: true } | { coll: string; id: number; absent: true };

/** What `Store.backup` copied: the files are in the new directory, opened once and every chain verified. */
export interface KurwaBackup { generation: number; bytes: number; files: string[]; collections: number; records: number; chains: number; chainRows: number }
export interface KurwaModule {
  Store: {
    open(dir: string, o?: { durability?: 'group' | 'always' | 'never'; groupMs?: number }): KurwaStore;
    openReadOnly?(dir: string): KurwaStore;
    /** A checked copy of the store in `dir`, also while core writes it (a store module from 0.2.0 on). */
    backup?(dir: string, into: string): KurwaBackup;
    /** Whether a process has the store in `dir` open for writing. */
    isLocked?(dir: string): boolean;
  };
}

/** The native module: DOP_KURWA_ADDON (the package directory or its index.js), else the package `@kurwa/core`. */
export function loadKurwa(env: NodeJS.ProcessEnv = process.env): KurwaModule {
  const req = createRequire(import.meta.url);
  const from = env.DOP_KURWA_ADDON || '@kurwa/core';
  try {
    return req(from) as KurwaModule;
  } catch (e) {
    throw new Error(`the store module "${from}" cannot be loaded (${String((e as Error).message).split('\n')[0]}); install it (node hack/fetch-store-module.mjs in a checkout) or set DOP_KURWA_ADDON`);
  }
}

/** Drafts are answers of the model: kept 90 days unless replaced, then made again when asked. */
export const DRAFT_TTL = 90 * 86_400_000;
