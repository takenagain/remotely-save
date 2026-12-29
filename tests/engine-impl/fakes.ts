/**
 * In-memory ports for the implementer's engine tests.
 */

import { createHash } from "crypto";
import { sameToken } from "../../src/sync/classify";
import { PART_BYTES } from "../../src/sync/constants";
import { SyncError } from "../../src/sync/errors";
import type {
  BaseChange,
  BaseRecord,
  Clock,
  EncryptionMarker,
  EnginePorts,
  EngineSettings,
  FileContent,
  Hasher,
  HistoryMeta,
  HistoryStore,
  LocalFile,
  LocalListing,
  LocalStatResult,
  LocalStore,
  RemoteCapabilities,
  RemoteIdentity,
  RemoteListing,
  RemoteObjectMeta,
  RemotePartsResult,
  RemoteReadResult,
  RemoteStore,
  RemoteWriteExpectation,
  RunContext,
} from "../../src/sync/types";

export const enc = (s: string): ArrayBuffer => {
  const u = new TextEncoder().encode(s);
  return u.buffer.slice(
    u.byteOffset,
    u.byteOffset + u.byteLength
  ) as ArrayBuffer;
};
export const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

export class FakeClock implements Clock {
  constructor(public t = 1_700_000_000_000) {}
  now() {
    return this.t;
  }
  advance(ms: number) {
    this.t += ms;
  }
}

export const nodeHasher: Hasher = {
  sha256Hex: async (text) =>
    createHash("sha256").update(text, "utf8").digest("hex"),
};

export interface Calls {
  [op: string]: number;
}

/** All parts of a content in one buffer of its own. */
const joined = async (content: FileContent): Promise<ArrayBuffer> => {
  if (content instanceof ArrayBuffer) {
    return content.slice(0);
  }
  const parts: ArrayBuffer[] = [];
  for await (const p of content) {
    parts.push(p);
  }
  return await new Blob(parts).arrayBuffer();
};

export class MemLocal implements LocalStore {
  files = new Map<
    string,
    { bytes: ArrayBuffer; mtimeMs: number; ctimeMs: number }
  >();
  extraFolders = new Set<string>();
  trashed: { key: string; bytes: ArrayBuffer }[] = [];
  /** A2: remote conflict losers stored by trashBytes. */
  trashedCopies: { name: string; bytes: ArrayBuffer }[] = [];
  /** A1 fault: called between the temp write and the rename (target may change here). */
  onBeforeRename?: (key: string) => void;
  calls: Calls = {};
  appends = true;
  ignoreMtimeOnWrite = false;
  hidden = new Set<string>();
  failOps = new Set<string>();
  /** Called before a mutating op: lets a test edit the state mid-run. */
  onBeforeOp?: (op: string, key: string) => void;

  constructor(private clock: FakeClock) {}

  private count(op: string, key: string) {
    this.calls[op] = (this.calls[op] ?? 0) + 1;
    if (this.failOps.has(`${op}:${key}`) || this.failOps.has(op)) {
      throw new SyncError("local_io", `injected ${op} failure on ${key}`);
    }
  }

  put(key: string, text: string, mtimeMs = this.clock.now()) {
    this.files.set(key, { bytes: enc(text), mtimeMs, ctimeMs: mtimeMs });
  }

  text(key: string) {
    const f = this.files.get(key);
    return f === undefined ? undefined : dec(f.bytes);
  }

  private file(key: string): LocalFile {
    const f = this.files.get(key)!;
    return {
      key,
      size: f.bytes.byteLength,
      mtimeMs: f.mtimeMs,
      ctimeMs: f.ctimeMs,
    };
  }

  private folderSet(): Set<string> {
    const res = new Set(this.extraFolders);
    for (const k of this.files.keys()) {
      const segs = k.split("/");
      for (let i = 1; i < segs.length; i++) {
        res.add(`${segs.slice(0, i).join("/")}/`);
      }
    }
    return res;
  }

  async list(onProgress?: (files: number) => void): Promise<LocalListing> {
    this.count("list", "");
    onProgress?.(this.files.size);
    return {
      files: [...this.files.keys()]
        .filter((k) => !this.hidden.has(k))
        .map((k) => this.file(k)),
      folders: [...this.folderSet()],
    };
  }

  async stat(key: string): Promise<LocalStatResult | null> {
    this.count("stat", key);
    if (this.files.has(key)) {
      return { kind: "file", file: this.file(key) };
    }
    const folderKey = key.endsWith("/") ? key : `${key}/`;
    if (this.folderSet().has(folderKey)) {
      return { kind: "folder", key: folderKey };
    }
    return null;
  }

  async read(key: string): Promise<ArrayBuffer> {
    this.count("read", key);
    const f = this.files.get(key);
    if (f === undefined) {
      throw new SyncError("local_io", `no file ${key}`);
    }
    return f.bytes.slice(0);
  }

  async write(
    key: string,
    content: FileContent,
    opts: {
      mtimeMs: number;
      ctimeMs?: number;
      expect?: LocalFile | null;
      trashExisting?: boolean;
      beforeReplace?: () => Promise<void>;
    }
  ): Promise<LocalFile> {
    this.onBeforeOp?.("write", key);
    this.count("write", key);
    const bytes = await joined(content);
    this.onBeforeRename?.(key);
    const now = this.files.has(key) ? this.file(key) : null;
    if (opts.expect !== undefined) {
      const same =
        opts.expect === null
          ? now === null
          : now !== null &&
            now.size === opts.expect.size &&
            now.mtimeMs === opts.expect.mtimeMs;
      if (!same) {
        throw new SyncError("precondition", `${key} changed before the rename`);
      }
    }
    if (now !== null) {
      await opts.beforeReplace?.();
    }
    if (now !== null && opts.trashExisting) {
      this.trashed.push({ key, bytes: this.files.get(key)!.bytes });
    }
    const mtimeMs = this.ignoreMtimeOnWrite
      ? this.clock.now() + 7
      : opts.mtimeMs;
    this.files.set(key, {
      bytes: bytes.slice(0),
      mtimeMs,
      ctimeMs: opts.ctimeMs ?? mtimeMs,
    });
    return this.file(key);
  }

  async trashBytes(fileName: string, content: FileContent): Promise<void> {
    this.count("trashBytes", fileName);
    this.trashedCopies.push({ name: fileName, bytes: await joined(content) });
  }

  async trash(key: string): Promise<void> {
    this.onBeforeOp?.("trash", key);
    this.count("trash", key);
    const f = this.files.get(key);
    if (f === undefined) {
      throw new SyncError("local_io", `no file ${key}`);
    }
    this.trashed.push({ key, bytes: f.bytes });
    this.files.delete(key);
  }

  async removeFolderIfEmpty(folderKey: string): Promise<boolean> {
    this.count("removeFolderIfEmpty", folderKey);
    const k = folderKey.endsWith("/") ? folderKey : `${folderKey}/`;
    for (const f of this.files.keys()) {
      if (f.startsWith(k)) {
        return false;
      }
    }
    for (const f of this.extraFolders) {
      if (f !== k && f.startsWith(k)) {
        return false;
      }
    }
    this.extraFolders.delete(k);
    return true;
  }

  mutations() {
    return (this.calls.write ?? 0) + (this.calls.trash ?? 0);
  }
}

interface RemoteObj {
  bytes: ArrayBuffer;
  token: string;
  lastModifiedMs: number;
  clientMtimeMs?: number;
  clientCtimeMs?: number;
}

export class MemRemote implements RemoteStore {
  readonly kind = "mem";
  objects = new Map<string, RemoteObj>();
  versions: { key: string; bytes: ArrayBuffer }[] = [];
  calls: Calls = {};
  versioning: RemoteCapabilities["versioning"] = "enabled";
  folderMarkers: string[] = [];
  failList = false;
  failOps = new Set<string>();
  onBeforeOp?: (op: string, key: string) => void;
  /** A3: the stored marker; null means none. */
  marker: EncryptionMarker | null = null;
  /** The check value this store's configured cipher produces. */
  check = "remotely-save-check";
  /** A9: when true, write() returns token "" (no ETag in the PUT response). */
  noEtagOnWrite = false;
  private counter = 0;

  constructor(
    private clock: FakeClock,
    public identity: RemoteIdentity = {
      kind: "s3",
      endpoint: "https://s3.example.invalid",
      bucket: "bucket",
      prefix: "vault/",
      encryption: "none",
    }
  ) {}

  private count(op: string, key: string) {
    this.calls[op] = (this.calls[op] ?? 0) + 1;
    if (this.failOps.has(`${op}:${key}`) || this.failOps.has(op)) {
      throw new SyncError("network", `injected ${op} failure on ${key}`);
    }
  }

  private nextToken() {
    this.counter++;
    return `"${this.counter}"`;
  }

  put(key: string, text: string, clientMtimeMs?: number) {
    this.objects.set(key, {
      bytes: enc(text),
      token: this.nextToken(),
      lastModifiedMs: Math.floor(this.clock.now() / 1000) * 1000,
      clientMtimeMs,
    });
  }

  text(key: string) {
    const o = this.objects.get(key);
    return o === undefined ? undefined : dec(o.bytes);
  }

  private meta(key: string): RemoteObjectMeta {
    const o = this.objects.get(key)!;
    const m: RemoteObjectMeta = {
      key,
      token: o.token,
      storedSize: o.bytes.byteLength,
      plainSize: o.bytes.byteLength,
      lastModifiedMs: o.lastModifiedMs,
    };
    if (o.clientMtimeMs !== undefined) {
      m.clientMtimeMs = o.clientMtimeMs;
    }
    if (o.clientCtimeMs !== undefined) {
      m.clientCtimeMs = o.clientCtimeMs;
    }
    return m;
  }

  describe() {
    return { ...this.identity };
  }

  async capabilities(): Promise<RemoteCapabilities> {
    return { versioning: this.versioning, conditionalWrites: false };
  }

  async readMarker(): Promise<EncryptionMarker | null> {
    this.count("readMarker", "");
    return this.marker === null ? null : { ...this.marker };
  }

  async expectedMarker(): Promise<EncryptionMarker> {
    return {
      format: 1,
      encryption: this.identity.encryption,
      check: this.check,
    };
  }

  async writeMarker(): Promise<void> {
    this.count("writeMarker", "");
    this.marker = await this.expectedMarker();
  }

  /** Marks the remote as initialised by this engine (marker matches the configuration). */
  withMarker(): this {
    this.marker = {
      format: 1,
      encryption: this.identity.encryption,
      check: this.check,
    };
    return this;
  }

  async list(
    _signal?: AbortSignal,
    onProgress?: (files: number) => void
  ): Promise<RemoteListing> {
    this.count("list", "");
    if (this.failList) {
      throw new SyncError("listing", "injected listing failure");
    }
    onProgress?.(this.objects.size);
    return {
      files: [...this.objects.keys()].map((k) => {
        const m = this.meta(k);
        delete m.clientMtimeMs;
        delete m.clientCtimeMs;
        return m;
      }),
      folderMarkers: [...this.folderMarkers],
      skippedRaw: [],
      duplicates: [],
    };
  }

  async findExisting(
    keys: string[],
    opts: { signal?: AbortSignal; onProgress?: (files: number) => void } = {}
  ): Promise<Set<string>> {
    this.count("findExisting", "");
    opts.onProgress?.(this.objects.size);
    return new Set(keys.filter((k) => this.objects.has(k)));
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    this.count("head", key);
    return this.objects.has(key) ? this.meta(key) : null;
  }

  async read(
    key: string,
    opts: { expectToken?: string } = {}
  ): Promise<RemoteReadResult> {
    this.count("read", key);
    const o = this.objects.get(key);
    if (o === undefined) {
      throw new SyncError("not_found", `no object ${key}`);
    }
    if (
      opts.expectToken !== undefined &&
      !sameToken(opts.expectToken, o.token)
    ) {
      throw new SyncError("precondition", `token mismatch on ${key}`, 412);
    }
    return { bytes: o.bytes.slice(0), meta: this.meta(key) };
  }

  /** Called before the second and every later part is fetched. */
  onBeforePart?: (key: string) => void;

  async readParts(
    key: string,
    opts: { expectToken?: string } = {}
  ): Promise<RemotePartsResult> {
    const { bytes, meta } = await this.read(key, opts);
    this.calls.read!--;
    this.count("readParts", key);
    const next = async function* (this: MemRemote) {
      for (let i = 0; i < bytes.byteLength; i += PART_BYTES) {
        if (i > 0) {
          this.onBeforePart?.(key);
          if (this.objects.get(key)?.token !== meta.token) {
            throw new SyncError("precondition", `${key} changed`, 412);
          }
        }
        yield bytes.slice(i, i + PART_BYTES);
      }
    };
    return { meta, parts: next.call(this) };
  }

  async write(
    key: string,
    bytes: ArrayBuffer,
    opts: { mtimeMs: number; ctimeMs: number; expect: RemoteWriteExpectation }
  ): Promise<RemoteObjectMeta> {
    this.onBeforeOp?.("write", key);
    this.count("write", key);
    const prev = this.objects.get(key);
    if (prev !== undefined) {
      this.versions.push({ key, bytes: prev.bytes });
    }
    this.objects.set(key, {
      bytes: bytes.slice(0),
      token: this.nextToken(),
      lastModifiedMs: Math.floor(this.clock.now() / 1000) * 1000,
      clientMtimeMs: opts.mtimeMs,
      clientCtimeMs: opts.ctimeMs,
    });
    const m = this.meta(key);
    if (this.noEtagOnWrite) {
      m.token = "";
    }
    return m;
  }

  async delete(key: string): Promise<void> {
    this.onBeforeOp?.("delete", key);
    this.count("delete", key);
    const prev = this.objects.get(key);
    if (prev !== undefined) {
      this.versions.push({ key, bytes: prev.bytes });
    }
    this.objects.delete(key);
  }

  async close() {}

  mutations() {
    return (this.calls.write ?? 0) + (this.calls.delete ?? 0);
  }
}

export class MemHistory implements HistoryStore {
  metas = new Map<string, HistoryMeta>();
  bases = new Map<string, Map<string, BaseRecord>>();
  calls: Calls = {};
  failApply = false;

  private count(op: string) {
    this.calls[op] = (this.calls[op] ?? 0) + 1;
  }

  async loadMeta(vaultId: string) {
    this.count("loadMeta");
    const m = this.metas.get(vaultId);
    return m === undefined ? null : structuredClone(m);
  }

  async loadBase(vaultId: string, identityHash?: string) {
    this.count("loadBase");
    return [...(this.bases.get(vaultId)?.values() ?? [])]
      .filter(
        (r) => identityHash === undefined || r.identityHash === identityHash
      )
      .map((r) => structuredClone(r));
  }

  async apply(vaultId: string, changes: BaseChange[]) {
    this.count("apply");
    if (this.failApply) {
      throw new Error("injected history failure");
    }
    let m = this.bases.get(vaultId);
    if (m === undefined) {
      m = new Map();
      this.bases.set(vaultId, m);
    }
    for (const c of changes) {
      if (c.kind === "upsert") {
        m.set(c.record.key, structuredClone(c.record));
      } else {
        m.delete(c.key);
      }
    }
  }

  async saveMeta(meta: HistoryMeta) {
    this.count("saveMeta");
    this.metas.set(meta.vaultId, structuredClone(meta));
  }

  async reset(vaultId: string) {
    this.count("reset");
    this.metas.delete(vaultId);
    this.bases.delete(vaultId);
  }

  base(vaultId = "v1") {
    return this.bases.get(vaultId) ?? new Map<string, BaseRecord>();
  }

  snapshot() {
    return JSON.stringify([
      [...this.metas],
      [...this.bases].map(([k, v]) => [k, [...v]]),
    ]);
  }
}

export interface Device {
  clock: FakeClock;
  local: MemLocal;
  remote: MemRemote;
  history: MemHistory;
  ports: EnginePorts;
}

export const makeDevice = (clock: FakeClock, remote: MemRemote): Device => {
  const local = new MemLocal(clock);
  const history = new MemHistory();
  return {
    clock,
    local,
    remote,
    history,
    ports: { local, remote, history, clock, hasher: nodeHasher },
  };
};

export const defaultSettings = (
  over: Partial<EngineSettings> = {}
): EngineSettings => ({
  syncDirection: "bidirectional",
  syncConfigDir: true,
  conflictAction: "keep_newer",
  concurrency: 5,
  protectModifyPercentage: 100,
  ignorePaths: [],
  skipSizeLargerThan: -1,
  deleteToWhere: "system",
  ...over,
});

export const ctx = (over: Partial<RunContext> = {}): RunContext => ({
  vaultId: "v1",
  configDir: ".obsidian",
  pluginId: "remotely-save",
  trigger: "manual",
  ...over,
});
