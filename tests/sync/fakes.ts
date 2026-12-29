/**
 * In-memory fakes for the sync engine ports (docs/engine/DESIGN.md section 16.1, amended by
 * docs/engine/AMENDMENTS-1.md).
 *
 * Written from docs/engine/REQUIREMENTS.md, docs/engine/DESIGN.md, docs/engine/AMENDMENTS-1.md
 * and src/sync/types.ts only. This file imports types only.
 *
 * Contents:
 * - byte helpers, FakePortError, FakeClock, NodeHasher, a seeded PRNG (mulberry32);
 * - Recorder: a global, ordered log of every port call (the "Spy" of 16.1);
 * - LossTracker: every bytes value an engine call displaced (invariant I1, amended by A2);
 * - RemoteBucket: the objects under one prefix, versioned, with the encryption marker (A3);
 * - MemRemote: one device's view of a bucket (its configured encryption and password);
 * - MemLocal: files, folders, trash; atomic writes (A1) with torn-write and save-after-write
 *   hooks; case-insensitive and normalising file-system modes (A15);
 * - MemHistory: meta and identity-tagged base records per vault id (A4);
 * - World and Device.
 */
import { createHash } from "crypto";
import type {
  BaseChange,
  BaseRecord,
  Clock,
  EncryptionMarker,
  EncryptionMode,
  EnginePorts,
  EngineSettings,
  Hasher,
  HistoryMeta,
  HistoryStore,
  LocalFile,
  LocalListing,
  LocalStatResult,
  LocalStore,
  RemoteCapabilities,
  RemoteDuplicate,
  RemoteFile,
  RemoteIdentity,
  RemoteListing,
  RemoteObjectMeta,
  RemoteReadResult,
  RemoteSkippedRaw,
  RemoteStore,
  RemoteVersioning,
  RemoteWriteExpectation,
  RunContext,
  SyncErrorKind,
  SyncPortError,
  SyncTrigger,
} from "../../src/sync/types";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CONFIG_DIR = ".obsidian";
export const PLUGIN_ID = "remotely-save";
export const OWN_PLUGIN_DIR = `${CONFIG_DIR}/plugins/${PLUGIN_ID}/`;
export const OWN_DATA_JSON = `${OWN_PLUGIN_DIR}data.json`;
/** 2026-01-01T12:00:00.000Z. Start of every fake clock. */
export const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
export const MiB = 1024 * 1024;
export const HOUR = 3_600_000;
export const CHECK_NAME = "remotely-save-check";

// ---------------------------------------------------------------------------
// Bytes and small helpers
// ---------------------------------------------------------------------------

export function toBytes(v: string | ArrayBuffer | Uint8Array): ArrayBuffer {
  if (v instanceof ArrayBuffer) return v;
  const u = typeof v === "string" ? new TextEncoder().encode(v) : v;
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

export function fromBytes(b: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(b));
}

export function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

const hashCache = new WeakMap<ArrayBuffer, string>();
export function hashBytes(b: ArrayBuffer): string {
  const c = hashCache.get(b);
  if (c) return c;
  const h = createHash("sha256").update(Buffer.from(b)).digest("hex");
  hashCache.set(b, h);
  return h;
}

export function sha256HexSync(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** AMENDMENTS-1 A9: strip a leading W/ and surrounding quotes, lower-case. */
export function normEtag(t: string): string {
  let x = t.trim();
  if (x.startsWith("W/")) x = x.slice(2);
  if (x.length >= 2 && x.startsWith('"') && x.endsWith('"')) x = x.slice(1, -1);
  return x.toLowerCase();
}

/** JSON with object keys sorted, so that equal values give equal strings. */
export function stableStringify(v: unknown): string {
  return JSON.stringify(sortDeep(v));
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortDeep(x);
    }
    return out;
  }
  return v;
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function byKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Errors, clock, hasher, PRNG
// ---------------------------------------------------------------------------

export class FakePortError extends Error implements SyncPortError {
  readonly syncErrorKind: SyncErrorKind;
  readonly httpStatus?: number;
  constructor(kind: SyncErrorKind, message: string, httpStatus?: number) {
    super(message);
    this.name = "FakePortError";
    this.syncErrorKind = kind;
    this.httpStatus = httpStatus;
  }
}

export class FakeClock implements Clock {
  ms: number;
  constructor(startMs: number = T0) {
    this.ms = startMs;
  }
  now(): number {
    return this.ms;
  }
  advance(ms: number): number {
    this.ms += ms;
    return this.ms;
  }
}

export class NodeHasher implements Hasher {
  async sha256Hex(text: string): Promise<string> {
    return sha256HexSync(text);
  }
}

/** mulberry32: small, fast, seeded. Same seed, same sequence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Rng {
  private readonly next01: () => number;
  constructor(readonly seed: number) {
    this.next01 = mulberry32(seed);
  }
  float(): number {
    return this.next01();
  }
  /** Integer in [lo, hi], both included. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next01() * (hi - lo + 1));
  }
  chance(p: number): boolean {
    return this.next01() < p;
  }
  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) throw new Error("Rng.pick on empty array");
    return arr[Math.floor(this.next01() * arr.length)];
  }
  shuffle<T>(arr: readonly T[]): T[] {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.next01() * (i + 1));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
  /** Weighted choice: entries are [weight, value]. */
  weighted<T>(entries: readonly (readonly [number, T])[]): T {
    const total = entries.reduce((s, e) => s + e[0], 0);
    let x = this.next01() * total;
    for (const [w, v] of entries) {
      if (x < w) return v;
      x -= w;
    }
    return entries[entries.length - 1][1];
  }
  /** Printable random text of n characters (ASCII). */
  text(n: number): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 \n#-";
    let s = "";
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(this.next01() * alphabet.length)];
    return s;
  }
}

// ---------------------------------------------------------------------------
// Recorder (spy) and loss tracker
// ---------------------------------------------------------------------------

export type PortName = "local" | "remote" | "history";

export interface CallRecord {
  seq: number;
  port: PortName;
  /** Device name. */
  owner: string;
  op: string;
  key?: string;
  keys?: string[];
  ok: boolean;
  error?: string;
}

export class Recorder {
  private n = 0;
  readonly calls: CallRecord[] = [];
  begin(port: PortName, owner: string, op: string, key?: string, keys?: string[]): CallRecord {
    const rec: CallRecord = { seq: ++this.n, port, owner, op, key, keys, ok: false };
    this.calls.push(rec);
    return rec;
  }
  mark(): number {
    return this.calls.length;
  }
  since(mark: number): CallRecord[] {
    return this.calls.slice(mark);
  }
}

/** Calls that change vault files or remote objects. */
export function isDataMutation(c: CallRecord): boolean {
  if (c.port === "local") return ["write", "trash", "trashBytes", "removeFolderIfEmpty"].includes(c.op);
  if (c.port === "remote") return ["write", "delete"].includes(c.op);
  return false;
}

/** Any call that changes state: data, marker, temp clean-up, history. */
export function isAnyMutation(c: CallRecord): boolean {
  if (isDataMutation(c)) return true;
  if (c.port === "local") return c.op === "removeStaleTempFiles";
  if (c.port === "remote") return c.op === "writeMarker";
  return ["apply", "saveMeta", "reset"].includes(c.op);
}

export interface Displaced {
  owner: string;
  key: string;
  hash: string;
  why: "local_overwrite" | "local_delete" | "remote_overwrite" | "remote_delete";
  /**
   * The displaced value was the version this device last synced for the key (local unchanged
   * since base, or remote token equal to the base token). Replacing a synced version propagates
   * an edit made on top of it, so it is not a loss.
   */
  synced: boolean;
  /** A racing write by "device C" inside the pre-check window (DESIGN.md 9.3). */
  race: boolean;
}

/** Invariant I1: every bytes value an engine call overwrote or deleted. */
export class LossTracker {
  readonly displaced: Displaced[] = [];
  /** Hashes written by a simulated racing device inside the pre-check window. */
  readonly raceHashes = new Set<string>();
  add(d: Displaced): void {
    this.displaced.push(d);
  }
}

// ---------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------

/** nth call (1-based, counted from when the rule is added, one-shot) or a key predicate. */
export type FaultMatcher = number | ((key: string | undefined) => boolean);

interface FaultRule<Op extends string> {
  op: Op;
  nth?: number;
  when?: (key: string | undefined) => boolean;
  seen: number;
  spent: boolean;
  error: () => Error;
}

export class Faults<Op extends string> {
  private rules: FaultRule<Op>[] = [];
  readonly fired: { op: Op; key: string | undefined }[] = [];
  constructor(private readonly defaultError: (op: Op) => Error) {}

  fail(op: Op, match: FaultMatcher, error?: () => Error): void {
    this.rules.push({
      op,
      nth: typeof match === "number" ? match : undefined,
      when: typeof match === "function" ? match : undefined,
      seen: 0,
      spent: false,
      error: error ?? (() => this.defaultError(op)),
    });
  }

  clear(): void {
    this.rules = [];
  }

  check(op: Op, key?: string): void {
    for (const r of this.rules) {
      if (r.op !== op || r.spent) continue;
      if (r.nth !== undefined) {
        r.seen++;
        if (r.seen === r.nth) {
          r.spent = true;
          this.fired.push({ op, key });
          throw r.error();
        }
      } else if (r.when?.(key)) {
        this.fired.push({ op, key });
        throw r.error();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Remote
// ---------------------------------------------------------------------------

export type RemoteOp =
  | "list"
  | "head"
  | "read"
  | "write"
  | "delete"
  | "capabilities"
  | "readMarker"
  | "writeMarker";

/** Size models (DESIGN.md 3.2): plain size derivable for none and rclone. */
export function storedSizeFor(enc: EncryptionMode, n: number): number {
  if (enc === "none") return n;
  return 32 + n + 16 * Math.ceil(n / 65536);
}

export function plainSizeFor(_enc: EncryptionMode, n: number): number {
  return n;
}

/** The marker check value of a cipher: for the fakes, a keyed hash of the fixed name. */
export function checkFor(enc: EncryptionMode, password: string): string {
  if (enc === "none") return CHECK_NAME;
  return `chk-${sha256HexSync(`${enc}|${password}|${CHECK_NAME}`).slice(0, 24)}`;
}

/** What an object name looks like in the raw listing when names are encrypted. */
export function rawNameFor(key: string, enc: EncryptionMode, password: string): string {
  if (enc === "none") return key;
  return sha256HexSync(`${enc}|${password}|${key}`).slice(0, 32);
}

export interface RemoteObject {
  bytes: ArrayBuffer;
  /** Canonical (normalised) ETag. */
  etag: string;
  storedSize: number;
  plainSize?: number;
  lastModifiedMs: number;
  clientMtimeMs?: number;
  clientCtimeMs?: number;
}

export interface RemoteVersionEntry {
  key: string;
  obj: RemoteObject;
  reason: "overwrite" | "delete";
  by: string;
}

export interface TransferRecord {
  owner: string;
  op: "read" | "write";
  key: string;
  bytes: number;
  startTick: number;
  endTick: number;
}

let TICK = 0;

/**
 * How ETags are presented. "quoted": `"abc"` everywhere. "mixed": the listing gives upper-case
 * quoted ETags, HEAD gives weak `W/"abc"`, GET gives bare `abc` (A9 normalisation test).
 */
export type EtagStyle = "quoted" | "mixed";

export interface BucketOptions {
  prefix?: string;
  encryption?: EncryptionMode;
  password?: string;
  /** Store the encryption marker of the bucket's own cipher. Default true. */
  marker?: boolean;
  endpoint?: string;
  bucketName?: string;
}

/** The objects under one remote prefix. Shared by every device's view. */
export class RemoteBucket {
  readonly prefix: string;
  readonly endpoint: string;
  readonly bucketName: string;
  /** Cipher the stored names and contents were written with. */
  readonly encryption: EncryptionMode;
  readonly password: string;
  readonly objects = new Map<string, RemoteObject>();
  readonly versions: RemoteVersionEntry[] = [];
  marker: EncryptionMarker | null;
  folderMarkers: string[] = [];
  skippedRaw: RemoteSkippedRaw[] = [];
  duplicates: RemoteDuplicate[] = [];
  versioning: RemoteVersioning = "enabled";
  conditionalWrites = false;
  etagStyle: EtagStyle = "quoted";
  /** Objects per listing page (S3 uses 1,000). */
  pageSize = 1000;
  lastListPages = 0;
  readonly transfers: TransferRecord[] = [];
  inFlight = 0;
  maxInFlight = 0;
  inFlightBytes = 0;
  maxInFlightBytes = 0;
  private counter = 1;

  constructor(
    readonly clock: FakeClock,
    opts: BucketOptions = {}
  ) {
    this.prefix = opts.prefix ?? "vault/";
    this.endpoint = opts.endpoint ?? "https://s3.example.com";
    this.bucketName = opts.bucketName ?? "bucket";
    this.encryption = opts.encryption ?? "none";
    this.password = opts.password ?? (this.encryption === "none" ? "" : "secret");
    this.marker =
      opts.marker === false
        ? null
        : { format: 1, encryption: this.encryption, check: checkFor(this.encryption, this.password) };
  }

  newEtag(): string {
    return `e${(this.counter++).toString(16).padStart(6, "0")}cafe`;
  }

  lastModifiedNow(): number {
    return Math.floor(this.clock.now() / 1000) * 1000;
  }

  makeObject(bytes: ArrayBuffer, clientMtimeMs?: number, clientCtimeMs?: number, lastModifiedMs?: number): RemoteObject {
    return {
      bytes,
      etag: this.newEtag(),
      storedSize: storedSizeFor(this.encryption, bytes.byteLength),
      plainSize: plainSizeFor(this.encryption, bytes.byteLength),
      lastModifiedMs: lastModifiedMs ?? this.lastModifiedNow(),
      clientMtimeMs,
      clientCtimeMs,
    };
  }

  /** Put an object directly (initial state). No version entry. */
  seed(
    key: string,
    content: string | ArrayBuffer,
    opts: { clientMtimeMs?: number | null; lastModifiedMs?: number } = {}
  ): RemoteObject {
    const mt = opts.clientMtimeMs === null ? undefined : (opts.clientMtimeMs ?? this.clock.now());
    const obj = this.makeObject(toBytes(content), mt, mt, opts.lastModifiedMs);
    this.objects.set(key, obj);
    return obj;
  }

  /** Another device or tool writes (versioned). */
  externalWrite(key: string, content: string | ArrayBuffer, opts: { clientMtimeMs?: number | null } = {}): RemoteObject {
    const prev = this.objects.get(key);
    if (prev) this.versions.push({ key, obj: prev, reason: "overwrite", by: "external" });
    const mt = opts.clientMtimeMs === null ? undefined : (opts.clientMtimeMs ?? this.clock.now());
    const obj = this.makeObject(toBytes(content), mt, mt);
    this.objects.set(key, obj);
    return obj;
  }

  /** Another device or tool deletes (versioned). */
  externalDelete(key: string): void {
    const prev = this.objects.get(key);
    if (!prev) return;
    this.versions.push({ key, obj: prev, reason: "delete", by: "external" });
    this.objects.delete(key);
  }

  content(key: string): string | undefined {
    const o = this.objects.get(key);
    return o ? fromBytes(o.bytes) : undefined;
  }

  etagOf(key: string): string | undefined {
    return this.objects.get(key)?.etag;
  }

  liveKeys(): string[] {
    return [...this.objects.keys()].sort(byKey);
  }

  presentEtag(etag: string, where: "list" | "head" | "read" | "write"): string {
    if (this.etagStyle === "quoted") return `"${etag}"`;
    if (where === "list") return `"${etag.toUpperCase()}"`;
    if (where === "head") return `W/"${etag}"`;
    if (where === "read") return etag;
    return `"${etag}"`;
  }

  resetTransferStats(): void {
    this.transfers.length = 0;
    this.maxInFlight = 0;
    this.maxInFlightBytes = 0;
  }
}

export interface RemoteViewOptions {
  encryption?: EncryptionMode;
  password?: string;
  owner?: Device;
  name?: string;
}

/**
 * One device's view of a bucket, with its configured encryption and password. A view whose
 * cipher differs from the bucket's cannot decrypt names or contents.
 */
export class MemRemote implements RemoteStore {
  readonly kind = "memory";
  readonly name: string;
  readonly encryption: EncryptionMode;
  readonly password: string;
  readonly owner: Device | null;
  readonly faults: Faults<RemoteOp>;
  /** Fail the listing when this page (1-based) or the last page is fetched. */
  failListPage: number | "last" | null = null;
  /** The last page comes back truncated without a continuation token. */
  truncateLastPage = false;
  /** list() throws this. */
  listError: Error | null = null;
  /** With a wrong cipher: "throw" (crypto error) or "garbage" (names that decrypt to junk). */
  wrongCipherListing: "throw" | "garbage" = "throw";
  /** Keys the listing omits while head/read still find them (inconsistent listing). */
  readonly hiddenFromList = new Set<string>();
  /** The PUT response carries no ETag for these keys (A9). */
  putWithoutEtag: ((key: string) => boolean) | null = null;
  /** Runs at the start of every op, before faults. */
  onBeforeOp: ((op: RemoteOp, key?: string) => void | Promise<void>) | null = null;
  /** Runs after list() built its result: the listing snapshot is now stale. */
  onAfterList: (() => void | Promise<void>) | null = null;
  /** Awaited inside every transfer. Default: one microtask. */
  latency: (() => Promise<void>) | null = null;

  constructor(
    readonly bucket: RemoteBucket,
    readonly recorder: Recorder,
    readonly loss: LossTracker,
    opts: RemoteViewOptions = {}
  ) {
    this.encryption = opts.encryption ?? bucket.encryption;
    this.password = opts.password ?? bucket.password;
    this.owner = opts.owner ?? null;
    this.name = opts.name ?? opts.owner?.name ?? "remote";
    this.faults = new Faults<RemoteOp>((op) => new FakePortError("network", `injected remote ${op} failure`, 503));
  }

  get cipherMatches(): boolean {
    return this.encryption === this.bucket.encryption && this.password === this.bucket.password;
  }

  failList(page: number | "last"): void {
    this.failListPage = page;
  }

  failOp(op: RemoteOp, match: FaultMatcher, error?: () => Error): void {
    this.faults.fail(op, match, error);
  }

  hideFromList(keys: Iterable<string>): void {
    for (const k of keys) this.hiddenFromList.add(k);
  }

  clearFaults(): void {
    this.faults.clear();
    this.failListPage = null;
    this.truncateLastPage = false;
    this.listError = null;
    this.hiddenFromList.clear();
    this.putWithoutEtag = null;
    this.onBeforeOp = null;
    this.onAfterList = null;
  }

  meta(key: string, o: RemoteObject, where: "head" | "read" | "write"): RemoteObjectMeta {
    const m: RemoteObjectMeta = {
      key,
      token: this.bucket.presentEtag(o.etag, where),
      storedSize: o.storedSize,
      lastModifiedMs: o.lastModifiedMs,
    };
    if (o.plainSize !== undefined) m.plainSize = o.plainSize;
    if (o.clientMtimeMs !== undefined) m.clientMtimeMs = o.clientMtimeMs;
    if (o.clientCtimeMs !== undefined) m.clientCtimeMs = o.clientCtimeMs;
    return m;
  }

  private listedFile(key: string, o: RemoteObject): RemoteFile {
    // The listing never carries the client mtime (DESIGN.md 3.2).
    const f: RemoteFile = {
      key,
      token: this.bucket.presentEtag(o.etag, "list"),
      storedSize: o.storedSize,
      lastModifiedMs: o.lastModifiedMs,
    };
    if (o.plainSize !== undefined) f.plainSize = o.plainSize;
    return f;
  }

  private async run<T>(op: RemoteOp, key: string | undefined, body: () => Promise<T>): Promise<T> {
    const rec = this.recorder.begin("remote", this.name, op, key);
    try {
      if (this.onBeforeOp) await this.onBeforeOp(op, key);
      this.faults.check(op, key);
      const r = await body();
      rec.ok = true;
      return r;
    } catch (e) {
      rec.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  private async transfer<T>(op: "read" | "write", key: string, bytes: number, body: () => T): Promise<T> {
    const b = this.bucket;
    const rec: TransferRecord = { owner: this.name, op, key, bytes, startTick: ++TICK, endTick: -1 };
    b.inFlight++;
    b.inFlightBytes += bytes;
    b.maxInFlight = Math.max(b.maxInFlight, b.inFlight);
    b.maxInFlightBytes = Math.max(b.maxInFlightBytes, b.inFlightBytes);
    try {
      if (this.latency) await this.latency();
      else await Promise.resolve();
      return body();
    } finally {
      b.inFlight--;
      b.inFlightBytes -= bytes;
      rec.endTick = ++TICK;
      b.transfers.push(rec);
    }
  }

  private displace(key: string, prev: RemoteObject, why: "remote_overwrite" | "remote_delete"): void {
    const synced = this.owner ? this.owner.isSyncedRemote(key, prev.etag) : false;
    const hash = hashBytes(prev.bytes);
    this.loss.add({ owner: this.name, key, hash, why, synced, race: this.loss.raceHashes.has(hash) });
  }

  // ----- RemoteStore -----

  describe(): RemoteIdentity {
    return {
      kind: "s3",
      endpoint: this.bucket.endpoint,
      bucket: this.bucket.bucketName,
      prefix: this.bucket.prefix,
      encryption: this.encryption,
    };
  }

  async capabilities(): Promise<RemoteCapabilities> {
    const rec = this.recorder.begin("remote", this.name, "capabilities");
    rec.ok = true;
    return { versioning: this.bucket.versioning, conditionalWrites: this.bucket.conditionalWrites };
  }

  async list(_signal?: AbortSignal): Promise<RemoteListing> {
    return this.run("list", undefined, async () => {
      if (this.listError) throw this.listError;
      const b = this.bucket;
      const keys = [...b.objects.keys()].filter((k) => !this.hiddenFromList.has(k)).sort(byKey);
      const total = keys.length + b.folderMarkers.length;
      const pages = Math.max(1, Math.ceil(total / b.pageSize));
      for (let p = 1; p <= pages; p++) {
        if (this.failListPage === p || (this.failListPage === "last" && p === pages)) {
          throw new FakePortError("listing", `injected listing failure on page ${p}`, 500);
        }
        if (this.truncateLastPage && p === pages) {
          throw new FakePortError("listing", "IsTruncated without NextContinuationToken");
        }
      }
      let files: RemoteFile[];
      if (this.cipherMatches || keys.length === 0) {
        files = keys.map((k) => this.listedFile(k, b.objects.get(k) as RemoteObject));
      } else if (this.encryption === "none") {
        // Unencrypted configuration on an encrypted remote: raw names look like valid keys.
        files = keys.map((k) => ({
          ...this.listedFile(k, b.objects.get(k) as RemoteObject),
          key: rawNameFor(k, b.encryption, b.password),
        }));
      } else if (this.wrongCipherListing === "throw") {
        throw new FakePortError("crypto", "cannot decrypt object name");
      } else {
        files = keys.map((k, i) => ({
          ...this.listedFile(k, b.objects.get(k) as RemoteObject),
          key: `\u0007\u0013garbage-${i}\u00ff`,
        }));
      }
      b.lastListPages = pages;
      const listing: RemoteListing = {
        files,
        folderMarkers: b.folderMarkers.slice(),
        skippedRaw: b.skippedRaw.map((s) => ({ ...s })),
        duplicates: b.duplicates.map((d) => ({ key: d.key, rawKeys: d.rawKeys.slice() })),
      };
      if (this.onAfterList) await this.onAfterList();
      return listing;
    });
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    return this.run("head", key, async () => {
      if (!this.cipherMatches) return null;
      const o = this.bucket.objects.get(key);
      return o ? this.meta(key, o, "head") : null;
    });
  }

  async read(key: string, opts?: { expectToken?: string }): Promise<RemoteReadResult> {
    return this.run("read", key, async () => {
      if (!this.cipherMatches) throw new FakePortError("crypto", `cannot decrypt ${key}`);
      const o = this.bucket.objects.get(key);
      if (!o) throw new FakePortError("not_found", `no object ${key}`, 404);
      return this.transfer("read", key, o.storedSize, () => {
        const cur = this.bucket.objects.get(key);
        if (!cur) throw new FakePortError("not_found", `no object ${key}`, 404);
        if (opts?.expectToken !== undefined && normEtag(opts.expectToken) !== cur.etag) {
          throw new FakePortError("precondition", `token mismatch on ${key}`, 412);
        }
        return { bytes: cur.bytes, meta: this.meta(key, cur, "read") };
      });
    });
  }

  async write(
    key: string,
    bytes: ArrayBuffer,
    opts: { mtimeMs: number; ctimeMs: number; expect: RemoteWriteExpectation }
  ): Promise<RemoteObjectMeta> {
    return this.run("write", key, async () => {
      if (!this.cipherMatches) throw new FakePortError("crypto", "wrong cipher for this remote");
      return this.transfer("write", key, bytes.byteLength, () => {
        const b = this.bucket;
        const prev = b.objects.get(key);
        if (b.conditionalWrites) {
          if (opts.expect.kind === "absent" && prev) {
            throw new FakePortError("precondition", `If-None-Match failed on ${key}`, 412);
          }
          if (opts.expect.kind === "token" && (!prev || prev.etag !== normEtag(opts.expect.token))) {
            throw new FakePortError("precondition", `If-Match failed on ${key}`, 412);
          }
        }
        if (prev) {
          b.versions.push({ key, obj: prev, reason: "overwrite", by: this.name });
          this.displace(key, prev, "remote_overwrite");
        }
        const obj = b.makeObject(bytes, opts.mtimeMs, opts.ctimeMs);
        b.objects.set(key, obj);
        const m = this.meta(key, obj, "write");
        if (this.putWithoutEtag?.(key)) m.token = "";
        return m;
      });
    });
  }

  async delete(key: string): Promise<void> {
    return this.run("delete", key, async () => {
      const b = this.bucket;
      const prev = b.objects.get(key);
      if (!prev) return;
      b.versions.push({ key, obj: prev, reason: "delete", by: this.name });
      this.displace(key, prev, "remote_delete");
      b.objects.delete(key);
    });
  }

  async readMarker(): Promise<EncryptionMarker | null> {
    return this.run("readMarker", undefined, async () => clone(this.bucket.marker) ?? null);
  }

  async expectedMarker(): Promise<EncryptionMarker> {
    return { format: 1, encryption: this.encryption, check: checkFor(this.encryption, this.password) };
  }

  async writeMarker(): Promise<void> {
    return this.run("writeMarker", undefined, async () => {
      this.bucket.marker = await this.expectedMarker();
    });
  }

  async close(): Promise<void> {
    // nothing to release
  }
}

// ---------------------------------------------------------------------------
// Local
// ---------------------------------------------------------------------------

/**
 * "write" faults fire before anything happens. "write_rename" fires after the temp file was
 * written and before the target is touched (torn write, A1). "write_replace" fires when the existing
 * target is about to be moved aside. "write_after_trash" fires after the
 * existing target was moved aside and before the rename (download fails after the trash move).
 */
export type LocalOp =
  | "list"
  | "stat"
  | "read"
  | "write"
  | "write_rename"
  | "write_replace"
  | "write_after_trash"
  | "trash"
  | "trashBytes"
  | "removeStaleTempFiles"
  | "removeFolderIfEmpty";

export interface LocalEntry {
  bytes: ArrayBuffer;
  mtimeMs: number;
  ctimeMs: number;
}

export interface TrashEntry {
  key: string;
  bytes: ArrayBuffer;
  atMs: number;
  /** Stored with trashBytes (A2): a remote conflict loser. */
  fromRemote: boolean;
}

export type NormalizeMode = "none" | "NFC" | "NFD";

export const TEMP_MARK = ".rs-tmp-";

export function isTempKey(key: string): boolean {
  const last = key.split("/").pop() ?? "";
  return last.startsWith(".") && last.includes(TEMP_MARK);
}

function parentFolders(key: string): string[] {
  const segs = key.split("/");
  const out: string[] = [];
  for (let i = 1; i < segs.length; i++) out.push(`${segs.slice(0, i).join("/")}/`);
  return out;
}

function asFolderKey(k: string): string {
  return k.endsWith("/") ? k : `${k}/`;
}

export class MemLocal implements LocalStore {
  readonly appends = true;
  readonly name: string;
  readonly clock: FakeClock;
  readonly recorder: Recorder;
  readonly loss: LossTracker;
  owner: Device | null = null;
  /** Stored name to entry. */
  readonly files = new Map<string, LocalEntry>();
  readonly folders = new Set<string>();
  readonly trashBin: TrashEntry[] = [];
  readonly faults: Faults<LocalOp>;
  /** A15: names that differ only in case address the same file (macOS, iOS default). */
  readonly caseInsensitive: boolean;
  /** A15: names are stored normalised to this form, and lookups are normalised too. */
  readonly normalize: NormalizeMode;
  /** Platform that does not keep the requested mtime: write() stamps clock.now(). */
  ignoreMtimeOnWrite = false;
  readonly hiddenFromList = new Set<string>();
  listError: Error | null = null;
  onBeforeOp: ((op: LocalOp, key?: string) => void | Promise<void>) | null = null;
  onAfterList: (() => void | Promise<void>) | null = null;
  /** A1 save-after-write: runs after the rename into place, before write() returns. */
  onAfterWrite: ((key: string) => void | Promise<void>) | null = null;
  private readonly fileIdx = new Map<string, string>();
  private readonly folderIdx = new Map<string, string>();
  private tempCounter = 0;

  constructor(opts: {
    name: string;
    clock: FakeClock;
    recorder?: Recorder;
    loss?: LossTracker;
    caseInsensitive?: boolean;
    normalize?: NormalizeMode;
  }) {
    this.name = opts.name;
    this.clock = opts.clock;
    this.recorder = opts.recorder ?? new Recorder();
    this.loss = opts.loss ?? new LossTracker();
    this.caseInsensitive = opts.caseInsensitive ?? false;
    this.normalize = opts.normalize ?? "none";
    this.faults = new Faults<LocalOp>((op) => new FakePortError("local_io", `injected local ${op} failure`));
  }

  // ----- name handling -----

  private norm(s: string): string {
    return this.normalize === "none" ? s : s.normalize(this.normalize);
  }

  private idx(s: string): string {
    const n = this.norm(s);
    return this.caseInsensitive ? n.normalize("NFC").toLowerCase() : n;
  }

  /** Stored name for a requested key: existing folders keep their stored spelling. */
  private canonicalPath(key: string): string {
    const segs = key.split("/");
    let built = "";
    for (let i = 0; i < segs.length - 1; i++) {
      const cand = `${built}${segs[i]}/`;
      built = this.folderIdx.get(this.idx(cand)) ?? this.norm(cand);
    }
    return built + this.norm(segs[segs.length - 1]);
  }

  private resolveFile(key: string): string | undefined {
    return this.fileIdx.get(this.idx(key));
  }

  private setFile(stored: string, e: LocalEntry): void {
    const old = this.fileIdx.get(this.idx(stored));
    if (old !== undefined && old !== stored) this.files.delete(old);
    this.files.set(stored, e);
    this.fileIdx.set(this.idx(stored), stored);
    for (const f of parentFolders(stored)) this.addFolder(f);
  }

  private deleteFile(stored: string): void {
    this.files.delete(stored);
    this.fileIdx.delete(this.idx(stored));
  }

  private addFolder(f: string): void {
    const i = this.idx(f);
    if (!this.folderIdx.has(i)) {
      this.folderIdx.set(i, f);
      this.folders.add(f);
    }
  }

  // ----- user actions (not recorded, no faults, no loss tracking) -----

  put(key: string, content: string | ArrayBuffer, mtimeMs?: number, ctimeMs?: number): string {
    const m = mtimeMs ?? this.clock.now();
    const existing = this.resolveFile(key);
    const stored = existing ?? this.canonicalPath(key);
    this.setFile(stored, { bytes: toBytes(content), mtimeMs: m, ctimeMs: ctimeMs ?? m });
    return stored;
  }

  remove(key: string): void {
    const s = this.resolveFile(key);
    if (s !== undefined) this.deleteFile(s);
  }

  rename(from: string, to: string, mtimeMs?: number): void {
    const s = this.resolveFile(from);
    if (s === undefined) throw new Error(`rename: no file ${from}`);
    const e = this.files.get(s) as LocalEntry;
    this.deleteFile(s);
    this.put(to, e.bytes, mtimeMs ?? this.clock.now());
  }

  mkdir(folder: string): void {
    const f = asFolderKey(folder);
    for (const p of parentFolders(f.slice(0, -1))) this.addFolder(p);
    this.addFolder(f);
  }

  /** iCloud evicted the file: only the placeholder `.<name>.icloud` remains (A15). */
  evictToICloud(key: string): void {
    const s = this.resolveFile(key);
    if (s === undefined) throw new Error(`evict: no file ${key}`);
    this.deleteFile(s);
    const segs = s.split("/");
    const last = segs.pop() as string;
    const ph = [...segs, `.${last}.icloud`].join("/");
    this.setFile(ph, { bytes: toBytes("placeholder"), mtimeMs: this.clock.now(), ctimeMs: this.clock.now() });
  }

  has(key: string): boolean {
    return this.resolveFile(key) !== undefined;
  }

  content(key: string): string | undefined {
    const s = this.resolveFile(key);
    return s === undefined ? undefined : fromBytes((this.files.get(s) as LocalEntry).bytes);
  }

  entry(key: string): LocalEntry | undefined {
    const s = this.resolveFile(key);
    return s === undefined ? undefined : this.files.get(s);
  }

  liveKeys(): string[] {
    return [...this.files.keys()].sort(byKey);
  }

  fileOf(key: string): LocalFile | null {
    const s = this.resolveFile(key);
    if (s === undefined) return null;
    const e = this.files.get(s) as LocalEntry;
    return { key, size: e.bytes.byteLength, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs };
  }

  trashedContents(key?: string): string[] {
    return this.trashBin.filter((t) => key === undefined || t.key === key).map((t) => fromBytes(t.bytes));
  }

  tempFiles(): string[] {
    return this.liveKeys().filter(isTempKey);
  }

  failOp(op: LocalOp, match: FaultMatcher, error?: () => Error): void {
    this.faults.fail(op, match, error);
  }

  hideFromList(keys: Iterable<string>): void {
    for (const k of keys) this.hiddenFromList.add(k);
  }

  clearFaults(): void {
    this.faults.clear();
    this.hiddenFromList.clear();
    this.listError = null;
    this.onBeforeOp = null;
    this.onAfterList = null;
    this.onAfterWrite = null;
  }

  private async run<T>(op: LocalOp, key: string | undefined, body: () => Promise<T>): Promise<T> {
    const rec = this.recorder.begin("local", this.name, op, key);
    try {
      if (this.onBeforeOp) await this.onBeforeOp(op, key);
      this.faults.check(op, key);
      const r = await body();
      rec.ok = true;
      return r;
    } catch (e) {
      rec.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  private displace(key: string, e: LocalEntry, why: "local_overwrite" | "local_delete"): void {
    const synced = this.owner ? this.owner.isSyncedLocal(key, e) : false;
    const hash = hashBytes(e.bytes);
    this.loss.add({ owner: this.name, key, hash, why, synced, race: false });
  }

  // ----- LocalStore -----

  async list(): Promise<LocalListing> {
    return this.run("list", undefined, async () => {
      if (this.listError) throw this.listError;
      const files: LocalFile[] = [];
      for (const k of [...this.files.keys()].sort(byKey)) {
        if (this.hiddenFromList.has(k)) continue;
        const e = this.files.get(k) as LocalEntry;
        files.push({ key: k, size: e.bytes.byteLength, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs });
      }
      const listing: LocalListing = { files, folders: [...this.folders].sort(byKey) };
      if (this.onAfterList) await this.onAfterList();
      return listing;
    });
  }

  async stat(key: string): Promise<LocalStatResult | null> {
    return this.run("stat", key, async () => {
      const f = this.fileOf(key);
      if (f) return { kind: "file", file: f };
      const folder = this.folderIdx.get(this.idx(asFolderKey(key)));
      if (folder !== undefined) return { kind: "folder", key: asFolderKey(key) };
      return null;
    });
  }

  async read(key: string): Promise<ArrayBuffer> {
    return this.run("read", key, async () => {
      const s = this.resolveFile(key);
      if (s === undefined) throw new FakePortError("not_found", `no local file ${key}`);
      return (this.files.get(s) as LocalEntry).bytes;
    });
  }

  /** AMENDMENTS-1 A1: temp file, re-check, move aside, rename, mtime. */
  async write(
    key: string,
    bytes: ArrayBuffer,
    opts: { mtimeMs: number; ctimeMs?: number; expect?: LocalFile | null; trashExisting?: boolean; beforeReplace?: () => Promise<void> }
  ): Promise<LocalFile> {
    return this.run("write", key, async () => {
      if (this.folderIdx.has(this.idx(asFolderKey(key)))) {
        throw new FakePortError("local_io", `a folder exists at ${key}`);
      }
      const now = this.clock.now();
      // 1. temp file in the same folder
      const segs = this.canonicalPath(key).split("/");
      const last = segs.pop() as string;
      const tmp = [...segs, `.${last}${TEMP_MARK}${++this.tempCounter}`].join("/");
      this.setFile(tmp, { bytes, mtimeMs: now, ctimeMs: now });
      this.faults.check("write_rename", key); // torn write: the temp file stays behind
      // 2. re-check the target
      const target = this.resolveFile(key);
      if (opts.expect !== undefined) {
        const cur = target === undefined ? null : (this.files.get(target) as LocalEntry);
        const ok =
          opts.expect === null
            ? cur === null
            : cur !== null && cur.bytes.byteLength === opts.expect.size && cur.mtimeMs === opts.expect.mtimeMs;
        if (!ok) {
          this.deleteFile(tmp);
          throw new FakePortError("precondition", `local ${key} changed before write`);
        }
      }
      // 3. move the existing target aside
      if (target !== undefined) {
        await opts.beforeReplace?.();
        this.faults.check("write_replace", key);
        const prev = this.files.get(target) as LocalEntry;
        if (opts.trashExisting) {
          this.trashBin.push({ key, bytes: prev.bytes, atMs: now, fromRemote: false });
        } else if (!sameBytes(prev.bytes, bytes)) {
          this.displace(key, prev, "local_overwrite");
        }
        this.deleteFile(target);
      }
      this.faults.check("write_after_trash", key);
      // 4. rename into place, set the mtime
      this.deleteFile(tmp);
      const mtimeMs = this.ignoreMtimeOnWrite ? now : opts.mtimeMs;
      this.setFile(this.canonicalPath(key), { bytes, mtimeMs, ctimeMs: opts.ctimeMs ?? now });
      if (this.onAfterWrite) await this.onAfterWrite(key);
      return this.fileOf(key) as LocalFile;
    });
  }

  async trash(key: string): Promise<void> {
    return this.run("trash", key, async () => {
      const s = this.resolveFile(key);
      if (s === undefined) throw new FakePortError("not_found", `no local file ${key}`);
      const e = this.files.get(s) as LocalEntry;
      this.trashBin.push({ key, bytes: e.bytes, atMs: this.clock.now(), fromRemote: false });
      this.deleteFile(s);
    });
  }

  async trashBytes(fileName: string, bytes: ArrayBuffer): Promise<void> {
    return this.run("trashBytes", fileName, async () => {
      if (fileName.includes("/") || fileName === "") {
        throw new FakePortError("local_io", `trashBytes takes a bare file name, got ${fileName}`);
      }
      this.trashBin.push({ key: fileName, bytes, atMs: this.clock.now(), fromRemote: true });
    });
  }

  async removeStaleTempFiles(): Promise<void> {
    return this.run("removeStaleTempFiles", undefined, async () => {
      const limit = this.clock.now() - HOUR;
      for (const k of this.liveKeys()) {
        const e = this.files.get(k) as LocalEntry;
        if (isTempKey(k) && e.ctimeMs < limit) this.deleteFile(k);
      }
    });
  }

  async removeFolderIfEmpty(folderKey: string): Promise<boolean> {
    return this.run("removeFolderIfEmpty", folderKey, async () => {
      const f = this.folderIdx.get(this.idx(asFolderKey(folderKey)));
      if (f === undefined) return false;
      for (const k of this.files.keys()) if (k.startsWith(f)) return false;
      for (const g of this.folders) if (g !== f && g.startsWith(f)) return false;
      this.folders.delete(f);
      this.folderIdx.delete(this.idx(f));
      return true;
    });
  }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export type HistoryOp = "loadMeta" | "loadBase" | "apply" | "saveMeta" | "reset";

export class MemHistory implements HistoryStore {
  readonly name: string;
  readonly recorder: Recorder;
  readonly metas = new Map<string, HistoryMeta>();
  readonly bases = new Map<string, Map<string, BaseRecord>>();
  readonly faults: Faults<HistoryOp>;
  /** apply() throws when this returns true for the batch (crash before the base write). */
  failApplyWhen: ((changes: BaseChange[]) => boolean) | null = null;

  constructor(opts: { name: string; recorder?: Recorder }) {
    this.name = opts.name;
    this.recorder = opts.recorder ?? new Recorder();
    this.faults = new Faults<HistoryOp>((op) => new FakePortError("local_io", `injected history ${op} failure`));
  }

  private async run<T>(op: HistoryOp, keys: string[] | undefined, body: () => Promise<T>): Promise<T> {
    const rec = this.recorder.begin("history", this.name, op, undefined, keys);
    try {
      this.faults.check(op);
      const r = await body();
      rec.ok = true;
      return r;
    } catch (e) {
      rec.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  // ----- direct access for tests (not recorded) -----

  meta(vaultId: string): HistoryMeta | undefined {
    return clone(this.metas.get(vaultId));
  }

  /** Base records of the vault; with identityHash, only those tagged with it. */
  base(vaultId: string, identityHash?: string): Map<string, BaseRecord> {
    const m = new Map<string, BaseRecord>();
    for (const [k, v] of this.bases.get(vaultId) ?? new Map<string, BaseRecord>()) {
      if (identityHash === undefined || v.identityHash === identityHash) m.set(k, clone(v));
    }
    return m;
  }

  setMeta(meta: HistoryMeta): void {
    this.metas.set(meta.vaultId, clone(meta));
  }

  putBase(vaultId: string, records: BaseRecord[]): void {
    let m = this.bases.get(vaultId);
    if (!m) {
      m = new Map<string, BaseRecord>();
      this.bases.set(vaultId, m);
    }
    for (const r of records) m.set(r.key, clone(r));
  }

  /** Byte-identical comparison helper. */
  snapshot(): string {
    const metas = [...this.metas.entries()].sort((a, b) => byKey(a[0], b[0]));
    const bases = [...this.bases.entries()]
      .sort((a, b) => byKey(a[0], b[0]))
      .map(([v, m]) => [v, [...m.entries()].sort((a, b) => byKey(a[0], b[0]))]);
    return stableStringify({ metas, bases });
  }

  // ----- HistoryStore -----

  async loadMeta(vaultId: string): Promise<HistoryMeta | null> {
    return this.run("loadMeta", undefined, async () => clone(this.metas.get(vaultId)) ?? null);
  }

  async loadBase(vaultId: string, identityHash?: string): Promise<BaseRecord[]> {
    return this.run("loadBase", undefined, async () =>
      [...this.base(vaultId, identityHash).values()].sort((a, b) => byKey(a.key, b.key))
    );
  }

  async apply(vaultId: string, changes: BaseChange[]): Promise<void> {
    const keys = changes.map((c) => (c.kind === "upsert" ? c.record.key : c.key));
    return this.run("apply", keys, async () => {
      if (this.failApplyWhen?.(changes)) {
        throw new FakePortError("local_io", "injected history apply failure (crash)");
      }
      let m = this.bases.get(vaultId);
      if (!m) {
        m = new Map<string, BaseRecord>();
        this.bases.set(vaultId, m);
      }
      for (const c of changes) {
        if (c.kind === "upsert") m.set(c.record.key, clone(c.record));
        else m.delete(c.key);
      }
    });
  }

  async saveMeta(meta: HistoryMeta): Promise<void> {
    return this.run("saveMeta", undefined, async () => {
      this.metas.set(meta.vaultId, clone(meta));
    });
  }

  async reset(vaultId: string): Promise<void> {
    return this.run("reset", undefined, async () => {
      this.bases.delete(vaultId);
      this.metas.delete(vaultId);
    });
  }
}

// ---------------------------------------------------------------------------
// Settings and context
// ---------------------------------------------------------------------------

/** Engine settings with the defaults of DESIGN.md 14.1. */
export function engineSettings(over: Partial<EngineSettings> = {}): EngineSettings {
  return {
    syncDirection: "bidirectional",
    syncConfigDir: false,
    conflictAction: "keep_newer",
    concurrency: 5,
    protectModifyPercentage: 10,
    ignorePaths: [],
    skipSizeLargerThan: -1,
    deleteToWhere: "system",
    ...over,
  };
}

export function runContext(vaultId: string, trigger: SyncTrigger = "manual"): RunContext {
  return { vaultId, configDir: CONFIG_DIR, pluginId: PLUGIN_ID, trigger };
}

// ---------------------------------------------------------------------------
// World and devices
// ---------------------------------------------------------------------------

export interface DeviceOptions {
  vaultId?: string;
  settings?: Partial<EngineSettings>;
  caseInsensitive?: boolean;
  normalize?: NormalizeMode;
  /** Share another device's history store (T-HI-02: two vault ids in one store). */
  history?: MemHistory;
  /** View options for the remote (wrong password, other encryption). */
  remote?: { encryption?: EncryptionMode; password?: string; bucket?: RemoteBucket };
}

export class Device {
  readonly local: MemLocal;
  readonly history: MemHistory;
  vaultId: string;
  settings: EngineSettings;
  remote: MemRemote;

  constructor(
    readonly world: World,
    readonly name: string,
    opts: DeviceOptions = {}
  ) {
    this.local = new MemLocal({
      name,
      clock: world.clock,
      recorder: world.recorder,
      loss: world.loss,
      caseInsensitive: opts.caseInsensitive,
      normalize: opts.normalize,
    });
    this.local.owner = this;
    this.history = opts.history ?? new MemHistory({ name, recorder: world.recorder });
    this.vaultId = opts.vaultId ?? `vault-${name}`;
    this.settings = engineSettings(opts.settings);
    this.remote = this.view(opts.remote?.bucket ?? world.bucket, opts.remote);
  }

  view(bucket: RemoteBucket, opts: { encryption?: EncryptionMode; password?: string } = {}): MemRemote {
    return new MemRemote(bucket, this.world.recorder, this.world.loss, { ...opts, owner: this });
  }

  /** Point the device at another bucket (prefix switch) or cipher. */
  useBucket(bucket: RemoteBucket, opts: { encryption?: EncryptionMode; password?: string } = {}): void {
    this.remote = this.view(bucket, opts);
  }

  get bucket(): RemoteBucket {
    return this.remote.bucket;
  }

  ports(): EnginePorts {
    return {
      local: this.local,
      remote: this.remote,
      history: this.history,
      clock: this.world.clock,
      hasher: this.world.hasher,
    };
  }

  meta(): HistoryMeta | undefined {
    return this.history.meta(this.vaultId);
  }

  /** Base records valid under the current meta (A4: tagged with the meta's identity hash). */
  base(): Map<string, BaseRecord> {
    const meta = this.meta();
    if (!meta) return new Map();
    return this.history.base(this.vaultId, meta.identityHash);
  }

  /** All stored records, whatever their tag. */
  rawBase(): Map<string, BaseRecord> {
    return this.history.base(this.vaultId);
  }

  isSyncedLocal(key: string, e: LocalEntry): boolean {
    const b = this.base().get(key);
    return b !== undefined && b.local.size === e.bytes.byteLength && b.local.mtimeMs === e.mtimeMs;
  }

  isSyncedRemote(key: string, etag: string): boolean {
    const b = this.base().get(key);
    return b !== undefined && normEtag(b.remote.token) === etag;
  }
}

export interface WorldOptions extends BucketOptions {
  startMs?: number;
}

export class World {
  readonly clock: FakeClock;
  readonly recorder = new Recorder();
  readonly loss = new LossTracker();
  readonly hasher = new NodeHasher();
  readonly buckets: RemoteBucket[] = [];
  readonly bucket: RemoteBucket;
  readonly devices = new Map<string, Device>();

  constructor(opts: WorldOptions = {}) {
    this.clock = new FakeClock(opts.startMs ?? T0);
    this.bucket = this.newBucket(opts);
  }

  newBucket(opts: BucketOptions = {}): RemoteBucket {
    const b = new RemoteBucket(this.clock, opts);
    this.buckets.push(b);
    return b;
  }

  device(name: string, opts: DeviceOptions = {}): Device {
    const d = new Device(this, name, opts);
    this.devices.set(name, d);
    return d;
  }

  /**
   * Hashes of every bytes value that is recoverable without bucket history: device live files,
   * device trash (including remote losers saved by trashBytes) and live remote objects.
   */
  recoverableHashes(): Set<string> {
    const s = new Set<string>();
    for (const d of this.devices.values()) {
      for (const e of d.local.files.values()) s.add(hashBytes(e.bytes));
      for (const t of d.local.trashBin) s.add(hashBytes(t.bytes));
    }
    for (const b of this.buckets) for (const o of b.objects.values()) s.add(hashBytes(o.bytes));
    return s;
  }

  bucketHistoryHashes(): Set<string> {
    const s = new Set<string>();
    for (const b of this.buckets) for (const v of b.versions) s.add(hashBytes(v.obj.bytes));
    return s;
  }

  /**
   * Invariant I1 as amended by A2: an unsynced value the engine displaced must survive in a live
   * file, a trash, or a live remote object. Bucket history does not count, except for a value a
   * racing device wrote inside the pre-check window (DESIGN.md 9.3).
   * SPEC-AMBIGUITY: A2 removes bucket history from I1, but DESIGN.md 9.3 and the T-SIM-02 race
   * fault still rely on it while conditional writes are off; only the racing value is exempt.
   * A displaced value that was the device's synced version (base) is a superseded edit, not a
   * loss: without that rule every propagated edit would count as lost once A2 applies.
   */
  silentLosses(): Displaced[] {
    const live = this.recoverableHashes();
    const hist = this.bucketHistoryHashes();
    return this.loss.displaced.filter((d) => {
      if (d.synced) return false;
      if (live.has(d.hash)) return false;
      if (d.race && hist.has(d.hash)) return false;
      return true;
    });
  }
}
