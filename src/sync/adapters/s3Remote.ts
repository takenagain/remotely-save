/**
 * RemoteStore over S3-compatible storage (DESIGN.md section 12.1).
 *
 * The S3 client and the name/content cipher are injected: the plugin passes the configured
 * client of `FakeFsS3` (fsS3.ts) and a `FakeFsEncrypt` (fsEncrypt.ts), see s3RemoteFactory.ts.
 * This file imports neither, so that it loads outside Obsidian (tests).
 *
 * Objects stay byte-compatible with the old engine: same encrypted names, same content
 * encryption, a single PutObject with the same ContentType and `MTime`/`CTime` metadata.
 *
 * AMENDMENTS-1: tokens are normalised ETags (A9), the encryption marker lives next to the prefix
 * (A3), every request has a timeout (A11), and RClone Crypt is the only encryption method (A14).
 */

import {
  type _Object,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandInput,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { add, decryptedSize } from "@fyears/rclone-crypt";
import * as mime from "mime-types";
import { DEFAULT_CONTENT_TYPE, type S3Config } from "../../baseTypes";
import { isSpecialFolderNameToSkip } from "../../misc";
import {
  fallbackToken,
  isFallbackToken,
  normalizeEtag,
  sameToken,
} from "../classify";
import { MARKER_CHECK_NAME, PART_BYTES, requestTimeoutMs } from "../constants";
import { SyncError } from "../errors";
import { canonicalIdentity, canonicalPrefix, markerKey } from "../identity";
import { runPool } from "../pool";
import type {
  EncryptionMarker,
  RemoteCapabilities,
  RemoteFile,
  RemoteIdentity,
  RemoteListing,
  RemoteObjectMeta,
  RemotePartsResult,
  RemoteReadResult,
  RemoteStore,
  RemoteWriteExpectation,
  SyncErrorKind,
} from "../types";

/** The cipher methods of FakeFsEncrypt that the adapter uses. Identity when no password. */
export interface S3RemoteCipher {
  _encryptName(name: string): Promise<string>;
  _decryptName(name: string): Promise<string>;
  _encryptContent(content: ArrayBuffer): Promise<ArrayBuffer>;
  _decryptContent(content: ArrayBuffer): Promise<ArrayBuffer>;
  closeResources(): Promise<void> | void;
}

/** Anything with the S3Client `send` method. */
export interface S3SendClient {
  // biome-ignore lint/suspicious/noExplicitAny: commands of several types share one client
  send(command: any, options?: any): Promise<any>;
}

export interface S3RemoteDeps {
  client: S3SendClient;
  cipher: S3RemoteCipher;
}

const NAME_DECRYPT_CONCURRENCY = 32;

/**
 * An encrypted file: a header of 8 magic bytes and a nonce of 24, then blocks of 64 KiB that
 * take 16 bytes more when stored. The nonce goes up by one with every block.
 */
const CRYPT_MAGIC = 8;
const CRYPT_HEADER = 32;
const CRYPT_BLOCK = 64 * 1024;
const CRYPT_STORED_BLOCK = CRYPT_BLOCK + 16;
const BLOCKS_PER_PART = PART_BYTES / CRYPT_BLOCK;

/** Token from an ETag, or the fallback token when the server sent none (A9). */
const tokenOf = (
  etag: string | undefined,
  storedSize: number,
  lastModifiedMs: number
) =>
  etag === undefined || normalizeEtag(etag) === ""
    ? fallbackToken(storedSize, lastModifiedMs)
    : normalizeEtag(etag);

/**
 * Client mtime from user metadata (DESIGN.md 4.4): a decimal number; values >= 1e12 are
 * milliseconds (old uploads), smaller ones seconds. Rounded to integer milliseconds.
 */
export const parseClientMtime = (
  value: string | undefined
): number | undefined => {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  return Math.round(n >= 1e12 ? n : n * 1000);
};

/** Metadata value by name, any case (the SDK lower-cases user metadata keys). */
const metaValue = (
  metadata: Record<string, string> | undefined,
  name: string
): string | undefined => {
  if (metadata === undefined) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const k of Object.keys(metadata)) {
    if (k.toLowerCase() === lower) {
      return metadata[k];
    }
  }
  return undefined;
};

/** Maps an SDK (or other) error to a SyncError. */
export const toSyncError = (e: unknown, what: string): SyncError => {
  if (e instanceof SyncError) {
    return e;
  }
  // biome-ignore lint/suspicious/noExplicitAny: SDK errors carry untyped fields
  const err = e as any;
  const status: number | undefined = err?.$metadata?.httpStatusCode;
  const name: string = err?.name ?? "";
  let kind: SyncErrorKind;
  if (status === 401 || status === 403) {
    kind = "auth";
  } else if (status === 412 || name === "PreconditionFailed") {
    kind = "precondition";
  } else if (status === 404 || name === "NotFound" || name === "NoSuchKey") {
    kind = "not_found";
  } else if (status === undefined || status >= 500 || status === 429) {
    kind = "network";
  } else {
    kind = "unknown";
  }
  return new SyncError(kind, `${what}: ${err?.message ?? String(e)}`, status);
};

const isNotFound = (e: unknown) =>
  toSyncError(e, "").syncErrorKind === "not_found";

/** The content of a stream. One chunk, as Obsidian's requests give it, is not copied. */
const readStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
  }
  return chunks.length === 1
    ? chunks[0]
    : new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
};

/** GetObject body to ArrayBuffer (web stream, SDK stream mixin or Blob). */
const bodyToArrayBuffer = async (body: unknown): Promise<ArrayBuffer> => {
  // biome-ignore lint/suspicious/noExplicitAny: the SDK body type is a union of stream types
  const b = body as any;
  if (b === undefined || b === null) {
    throw new Error("the object has no body");
  }
  let bytes: Uint8Array;
  if (typeof ReadableStream !== "undefined" && b instanceof ReadableStream) {
    bytes = await readStream(b);
  } else if (typeof b.transformToByteArray === "function") {
    bytes = await b.transformToByteArray();
  } else if (typeof b.arrayBuffer === "function") {
    bytes = new Uint8Array(await b.arrayBuffer());
  } else if (b instanceof Uint8Array) {
    bytes = b;
  } else {
    throw new Error("unsupported object body type");
  }
  const { buffer, byteOffset, byteLength } = bytes;
  return (
    byteLength === buffer.byteLength
      ? buffer
      : buffer.slice(byteOffset, byteOffset + byteLength)
  ) as ArrayBuffer;
};

type ListedObject = _Object &
  Required<Pick<_Object, "Key" | "Size" | "LastModified">>;

export class S3RemoteStore implements RemoteStore {
  readonly kind = "s3";
  private readonly s3Config: S3Config;
  private readonly password: string;
  private readonly encryptionMethod: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly client: S3SendClient;
  private readonly cipher: S3RemoteCipher;
  /** Plain key to raw object key (after the prefix), from the last listing and writes. */
  private readonly rawKeys = new Map<string, string>();
  /** Plain key to stored size, from the last listing (request timeouts). */
  private readonly sizes = new Map<string, number>();
  /** Plain key to the ETag exactly as listed, so IfMatch keeps the server's spelling. */
  private readonly etags = new Map<string, string>();

  constructor(
    s3Config: S3Config,
    password: string,
    encryptionMethod: string,
    deps: S3RemoteDeps
  ) {
    this.s3Config = s3Config;
    this.password = password ?? "";
    this.encryptionMethod = encryptionMethod;
    this.bucket = s3Config.s3BucketName;
    this.prefix = canonicalPrefix(s3Config.remotePrefix ?? "");
    this.client = deps.client;
    this.cipher = deps.cipher;
  }

  /**
   * Throws when the connection settings are incomplete, or when a password is set with an
   * unknown encryption method: the engine reports config_invalid before listing.
   */
  describe(): RemoteIdentity {
    const c = this.s3Config;
    const missing = (
      [
        ["endpoint", c.s3Endpoint],
        ["bucket", c.s3BucketName],
        ["access key ID", c.s3AccessKeyID],
        ["secret access key", c.s3SecretAccessKey],
      ] as const
    )
      .filter(([, v]) => (v ?? "").trim() === "")
      .map(([n]) => n);
    if (missing.length > 0) {
      throw new Error(`missing S3 settings: ${missing.join(", ")}`);
    }
    return canonicalIdentity({
      endpoint: c.s3Endpoint,
      bucket: c.s3BucketName,
      prefix: c.remotePrefix ?? "",
      password: this.password,
      encryptionMethod: this.encryptionMethod,
    });
  }

  private get encrypted() {
    return this.password !== "";
  }

  private plainSizeOf(storedSize: number): number | undefined {
    if (!this.encrypted) {
      return storedSize;
    }
    if (this.encryptionMethod === "rclone-base64") {
      try {
        return decryptedSize(storedSize);
      } catch (e) {
        return undefined;
      }
    }
    return undefined;
  }

  private async rawKeyOf(key: string): Promise<string> {
    const known = this.rawKeys.get(key);
    if (known !== undefined) {
      return known;
    }
    const raw = this.encrypted ? await this.cipher._encryptName(key) : key;
    this.rawKeys.set(key, raw);
    return raw;
  }

  /**
   * Sends one request with a timeout (A11). A run signal, when given, also cancels it.
   */
  private async send<T = any>(
    // biome-ignore lint/suspicious/noExplicitAny: commands of several types share one client
    command: any,
    what: string,
    bodyBytes = 0,
    signal?: AbortSignal
  ): Promise<T> {
    const ms = requestTimeoutMs(bodyBytes);
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, ms);
    const onAbort = () => ctl.abort();
    signal?.addEventListener?.("abort", onAbort);
    try {
      return await this.client.send(command, { abortSignal: ctl.signal });
    } catch (e) {
      if (timedOut) {
        throw new SyncError(
          "network",
          `${what}: no answer after ${ms / 1000} s`
        );
      }
      if (signal?.aborted) {
        throw new SyncError("cancelled", `${what}: cancelled`);
      }
      throw toSyncError(e, what);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }
  }

  /**
   * Conditional PutObject is unverified on B2 (DESIGN.md 17.1): the engine pre-checks with HEAD.
   * AMENDMENTS-1 A2: no bucket-versioning request; B2 buckets always keep versions.
   */
  async capabilities(): Promise<RemoteCapabilities> {
    return { versioning: "unknown", conditionalWrites: false };
  }

  private get markerObjectKey() {
    return markerKey(this.prefix);
  }

  async expectedMarker(): Promise<EncryptionMarker> {
    const id = this.describe();
    return {
      format: 1,
      encryption: id.encryption,
      check: this.encrypted
        ? await this.cipher._encryptName(MARKER_CHECK_NAME)
        : MARKER_CHECK_NAME,
    };
  }

  async readMarker(): Promise<EncryptionMarker | null> {
    // biome-ignore lint/suspicious/noExplicitAny: SDK response
    let rsp: any;
    let bytes: ArrayBuffer;
    try {
      rsp = await this.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.markerObjectKey,
        }),
        "reading the encryption marker"
      );
      bytes = await bodyToArrayBuffer(rsp.Body);
    } catch (e) {
      if (isNotFound(e)) {
        return null;
      }
      throw toSyncError(e, "reading the encryption marker");
    }
    // biome-ignore lint/suspicious/noExplicitAny: parsed JSON
    let m: any;
    try {
      m = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      m = undefined;
    }
    if (
      m === null ||
      typeof m !== "object" ||
      m.format !== 1 ||
      typeof m.encryption !== "string" ||
      typeof m.check !== "string"
    ) {
      throw new SyncError(
        "unknown",
        `the encryption marker ${this.markerObjectKey} is not readable`
      );
    }
    return { format: 1, encryption: m.encryption, check: m.check };
  }

  async writeMarker(): Promise<void> {
    const body = new TextEncoder().encode(
      JSON.stringify(await this.expectedMarker())
    );
    await this.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.markerObjectKey,
        Body: body,
        ContentType: "application/json",
      }),
      "writing the encryption marker",
      body.byteLength
    );
  }

  /**
   * All objects under the prefix, page by page. An answer that is incomplete or no bucket list
   * is an error: it must not look like missing files.
   */
  private async *pages(signal?: AbortSignal): AsyncGenerator<ListedObject[]> {
    const input: ListObjectsV2CommandInput = { Bucket: this.bucket };
    if (this.prefix !== "") {
      input.Prefix = this.prefix;
    }
    for (;;) {
      if (signal?.aborted) {
        throw new SyncError("cancelled", "listing cancelled");
      }
      // biome-ignore lint/suspicious/noExplicitAny: SDK response
      let rsp: any;
      try {
        rsp = await this.send(
          new ListObjectsV2Command({ ...input }),
          "listing the bucket",
          0,
          signal
        );
      } catch (e) {
        const err = toSyncError(e, "listing the bucket");
        throw new SyncError(
          err.syncErrorKind === "auth" || err.syncErrorKind === "cancelled"
            ? err.syncErrorKind
            : "listing",
          err.message,
          err.httpStatus
        );
      }
      if (rsp?.$metadata?.httpStatusCode !== 200) {
        throw new SyncError(
          "listing",
          `listing the bucket returned status ${rsp?.$metadata?.httpStatusCode}`
        );
      }
      if (
        rsp.IsTruncated === undefined &&
        rsp.KeyCount === undefined &&
        rsp.Name === undefined &&
        rsp.Contents === undefined
      ) {
        // An empty answer or some other page (a network login) must not look like an empty bucket.
        throw new SyncError("listing", "the answer is not a bucket list");
      }
      yield (rsp.Contents ?? []).map((o: _Object) => this.checkListed(o));
      if (!rsp.IsTruncated) {
        return;
      }
      if (
        rsp.NextContinuationToken === undefined ||
        rsp.NextContinuationToken === ""
      ) {
        throw new SyncError(
          "listing",
          "the listing is truncated but has no continuation token"
        );
      }
      input.ContinuationToken = rsp.NextContinuationToken;
    }
  }

  private checkListed(o: _Object): ListedObject {
    if (
      o.Key === undefined ||
      o.Size === undefined ||
      o.LastModified === undefined
    ) {
      throw new SyncError(
        "listing",
        `listed object without key, size or last-modified time: ${JSON.stringify(o)}`
      );
    }
    if (!o.Key.startsWith(this.prefix)) {
      throw new SyncError(
        "listing",
        `listed object ${o.Key} is outside the prefix ${this.prefix}`
      );
    }
    return o as ListedObject;
  }

  async list(
    signal?: AbortSignal,
    onProgress?: (files: number) => void
  ): Promise<RemoteListing> {
    const listing: RemoteListing = {
      files: [],
      folderMarkers: [],
      skippedRaw: [],
      duplicates: [],
    };
    const objects: ListedObject[] = [];
    for await (const page of this.pages(signal)) {
      objects.push(...page);
      onProgress?.(objects.length);
    }

    interface Raw {
      raw: string;
      size: number;
      lastModifiedMs: number;
      etag?: string;
    }
    const raws: Raw[] = [];
    for (const o of objects) {
      const raw = o.Key.slice(this.prefix.length);
      if (raw === "") {
        continue; // the prefix itself, created by some tools as a folder marker
      }
      if (o.Key === this.markerObjectKey) {
        // A3: with an empty prefix the marker is listed; it is never a vault file.
        listing.skippedRaw.push({ rawKey: raw, reason: "junk" });
        continue;
      }
      const lastModifiedMs =
        Math.floor(new Date(o.LastModified).valueOf() / 1000) * 1000;
      raws.push({ raw, size: o.Size, lastModifiedMs, etag: o.ETag });
    }

    // Decrypt names, in parallel on the cipher's worker pool.
    const plain: (string | undefined)[] = new Array(raws.length);
    const todo: number[] = [];
    raws.forEach((r, i) => {
      if (!this.encrypted) {
        plain[i] = r.raw;
      } else if (isSpecialFolderNameToSkip(r.raw, [])) {
        listing.skippedRaw.push({ rawKey: r.raw, reason: "junk" });
      } else {
        todo.push(i);
      }
    });
    await runPool(todo, NAME_DECRYPT_CONCURRENCY, async (i) => {
      onProgress?.(objects.length);
      const raw = raws[i].raw;
      let name: string | undefined;
      try {
        name = await this.cipher._decryptName(raw);
      } catch (e) {
        name = undefined;
      }
      // A3: a name that unpads but is not valid UTF-8 (decoded with U+FFFD) is a wrong key too.
      if (name === undefined || name.includes("\uFFFD")) {
        if (raw.endsWith("/")) {
          plain[i] = raw; // best effort for folder markers
          return;
        }
        throw new SyncError(
          "crypto",
          `cannot decrypt the remote name ${raw}: wrong password or encryption method?`
        );
      }
      plain[i] = name;
    });

    this.rawKeys.clear();
    this.sizes.clear();
    this.etags.clear();
    const dupes = new Map<string, string[]>();
    raws.forEach((r, i) => {
      const key = plain[i];
      if (key === undefined) {
        return;
      }
      if (r.raw.endsWith("/") || key.endsWith("/")) {
        listing.folderMarkers.push(key);
        return;
      }
      const known = this.rawKeys.get(key);
      if (known !== undefined) {
        const d = dupes.get(key) ?? [known];
        d.push(r.raw);
        dupes.set(key, d);
        return;
      }
      this.rawKeys.set(key, r.raw);
      this.sizes.set(key, r.size);
      if (r.etag !== undefined) {
        this.etags.set(key, r.etag);
      }
      const file: RemoteFile = {
        key,
        token: tokenOf(r.etag, r.size, r.lastModifiedMs),
        storedSize: r.size,
        lastModifiedMs: r.lastModifiedMs,
      };
      const plainSize = this.plainSizeOf(r.size);
      if (plainSize !== undefined) {
        file.plainSize = plainSize;
      }
      listing.files.push(file);
    });
    for (const [key, rawKeys] of dupes) {
      listing.duplicates.push({ key, rawKeys });
    }
    return listing;
  }

  async findExisting(
    keys: string[],
    opts: { signal?: AbortSignal; onProgress?: (files: number) => void } = {}
  ): Promise<Set<string>> {
    const wanted = new Map<string, string>();
    await runPool(keys, NAME_DECRYPT_CONCURRENCY, async (key) => {
      wanted.set(await this.rawKeyOf(key), key);
    });
    const found = new Set<string>();
    let files = 0;
    for await (const page of this.pages(opts.signal)) {
      for (const o of page) {
        const key = wanted.get(o.Key.slice(this.prefix.length));
        if (key !== undefined) {
          found.add(key);
        }
      }
      files += page.length;
      opts.onProgress?.(files);
    }
    return found;
  }

  /** The If-Match value for a token: the listed ETag when it matches, else the quoted token. */
  private ifMatch(key: string, token: string | undefined): string | undefined {
    if (token === undefined || isFallbackToken(token)) {
      return undefined;
    }
    const listed = this.etags.get(key);
    return listed !== undefined && sameToken(listed, token)
      ? listed
      : `"${token}"`;
  }

  // biome-ignore lint/suspicious/noExplicitAny: SDK HEAD/GET output
  private metaFrom(
    key: string,
    rsp: any,
    storedSize: number
  ): RemoteObjectMeta {
    const lastModifiedMs =
      rsp.LastModified === undefined
        ? 0
        : Math.floor(new Date(rsp.LastModified).valueOf() / 1000) * 1000;
    const meta: RemoteObjectMeta = {
      key,
      token: tokenOf(rsp.ETag, storedSize, lastModifiedMs),
      storedSize,
      lastModifiedMs,
    };
    const plainSize = this.plainSizeOf(storedSize);
    if (plainSize !== undefined) {
      meta.plainSize = plainSize;
    }
    const m = parseClientMtime(metaValue(rsp.Metadata, "mtime"));
    if (m !== undefined) {
      meta.clientMtimeMs = m;
    }
    const c = parseClientMtime(metaValue(rsp.Metadata, "ctime"));
    if (c !== undefined) {
      meta.clientCtimeMs = c;
    }
    return meta;
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const raw = await this.rawKeyOf(key);
    // biome-ignore lint/suspicious/noExplicitAny: SDK response
    let rsp: any;
    try {
      rsp = await this.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.prefix + raw }),
        `HEAD ${key}`
      );
    } catch (e) {
      if (isNotFound(e)) {
        return null;
      }
      throw toSyncError(e, `HEAD ${key}`);
    }
    return this.metaFrom(key, rsp, rsp.ContentLength ?? 0);
  }

  /** GetObject of the whole object, or of `length` bytes from `start`. */
  private async get(
    key: string,
    expect: string | undefined,
    range?: { start: number; length: number }
  ): Promise<{ meta: RemoteObjectMeta; stored: ArrayBuffer; ranged: boolean }> {
    const raw = await this.rawKeyOf(key);
    // biome-ignore lint/suspicious/noExplicitAny: SDK response
    let rsp: any;
    let stored: ArrayBuffer;
    try {
      rsp = await this.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.prefix + raw,
          // A fallback token is checked below only.
          IfMatch: this.ifMatch(key, expect),
          Range:
            range === undefined
              ? undefined
              : `bytes=${range.start}-${range.start + range.length - 1}`,
        }),
        `GET ${key}`,
        range?.length ?? this.sizes.get(key) ?? 0
      );
      stored = await bodyToArrayBuffer(rsp.Body);
    } catch (e) {
      throw toSyncError(e, `GET ${key}`);
    }
    // "bytes <first>-<last>/<size of the object>", missing when the server ignored the range
    const sent = /^bytes (\d+)-\d+\/(\d+)$/.exec(rsp.ContentRange ?? "");
    const meta = this.metaFrom(
      key,
      rsp,
      sent === null ? (rsp.ContentLength ?? stored.byteLength) : Number(sent[2])
    );
    if (expect !== undefined && !sameToken(meta.token, expect)) {
      throw new SyncError(
        "precondition",
        `GET ${key}: token ${meta.token} differs from the listed ${expect}`,
        412
      );
    }
    const ranged = range !== undefined && sent !== null;
    const complete = ranged
      ? Number(sent[1]) === range.start &&
        stored.byteLength ===
          Math.min(range.length, meta.storedSize - range.start)
      : rsp.ContentLength === undefined ||
        rsp.ContentEncoding !== undefined || // the length before it was unpacked
        stored.byteLength === rsp.ContentLength;
    if (!complete) {
      throw new SyncError(
        "network",
        `GET ${key}: the answer is incomplete or another part`
      );
    }
    return { meta, stored, ranged };
  }

  private async decrypt(
    key: string,
    stored: ArrayBuffer
  ): Promise<ArrayBuffer> {
    if (!this.encrypted) {
      return stored;
    }
    try {
      return await this.cipher._decryptContent(stored);
    } catch (e) {
      throw new SyncError(
        "crypto",
        `cannot decrypt the content of ${key}: ${(e as Error)?.message ?? e}`
      );
    }
  }

  /**
   * Every stored block has a checksum, so bytes damaged on the way show here. They are fetched
   * once more; damage that stays is an error.
   */
  private async getPlain(
    key: string,
    get: () => Promise<ArrayBuffer>
  ): Promise<ArrayBuffer> {
    try {
      return await this.decrypt(key, await get());
    } catch (e) {
      if (!(e instanceof SyncError) || e.syncErrorKind !== "crypto") {
        throw e;
      }
      console.warn(`Remotely Save: ${e.message}. Reading it again.`);
      return await this.decrypt(key, await get());
    }
  }

  async read(
    key: string,
    opts: { expectToken?: string } = {}
  ): Promise<RemoteReadResult> {
    let meta!: RemoteObjectMeta;
    const bytes = await this.getPlain(key, async () => {
      const got = await this.get(key, opts.expectToken);
      meta = got.meta;
      return got.stored;
    });
    meta.plainSize = bytes.byteLength;
    return { bytes, meta };
  }

  /** Missing as soon as an answer has shown that parts do not work with this server. */
  readParts?: RemoteStore["readParts"] = async (key, opts = {}) => {
    // The cipher takes complete files only. So each request also covers the 32 bytes before its
    // blocks, and they are replaced by a header whose nonce is counted on to the first block.
    const lead = this.encrypted ? CRYPT_HEADER : 0;
    const step = this.encrypted
      ? BLOCKS_PER_PART * CRYPT_STORED_BLOCK
      : PART_BYTES;
    const length = lead + step;
    const begin = await this.get(key, opts.expectToken, { start: 0, length });
    const { meta } = begin;
    if (!begin.ranged) {
      // The whole file, or a part that does not say so: only a new request can tell.
      this.readParts = undefined;
      const whole = await this.read(key, { expectToken: meta.token });
      const once = async function* () {
        yield whole.bytes;
      };
      return { meta: whole.meta, parts: once() };
    }
    let first: ArrayBuffer | undefined = begin.stored;
    let header: Uint8Array;
    const fetchFrom = async (start: number) => {
      const got = await this.get(key, meta.token, { start, length });
      if (!got.ranged) {
        throw new SyncError(
          "network",
          `GET ${key}: not every answer is a part`
        );
      }
      return got.stored;
    };
    const read = (part: number) =>
      this.getPlain(key, async () => {
        const stored = first ?? (await fetchFrom(part * step));
        first = undefined;
        if (part === 0) {
          header = new Uint8Array(stored.slice(0, lead));
        } else if (this.encrypted) {
          const own = header.slice();
          add(part * BLOCKS_PER_PART, own.subarray(CRYPT_MAGIC));
          new Uint8Array(stored).set(own);
        }
        return stored;
      });
    const parts = async function* () {
      yield await read(0);
      for (let part = 1; part * step + lead < meta.storedSize; part++) {
        yield await read(part);
      }
    };
    return { meta, parts: parts() };
  };

  async write(
    key: string,
    bytes: ArrayBuffer,
    opts: { mtimeMs: number; ctimeMs: number; expect: RemoteWriteExpectation }
  ): Promise<RemoteObjectMeta> {
    const raw = await this.rawKeyOf(key);
    const fullKey = this.prefix + raw;
    const plainSize = bytes.byteLength; // the cipher empties the buffer
    const body = this.encrypted
      ? await this.cipher._encryptContent(bytes)
      : bytes;
    // Same ContentType and metadata as FakeFsS3._writeFileFromRoot. Always a single
    // PutObject, never multipart (B2 rejects the multipart POST with a CORS error).
    const contentType =
      mime.contentType(mime.lookup(fullKey) || DEFAULT_CONTENT_TYPE) ||
      DEFAULT_CONTENT_TYPE;
    // biome-ignore lint/suspicious/noExplicitAny: SDK response
    let rsp: any;
    try {
      rsp = await this.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: fullKey,
          Body: new Uint8Array(body),
          ContentType: contentType,
          Metadata: {
            MTime: `${opts.mtimeMs / 1000.0}`,
            CTime: `${opts.ctimeMs / 1000.0}`,
          },
        }),
        `PUT ${key}`,
        body.byteLength
      );
    } catch (e) {
      throw toSyncError(e, `PUT ${key}`);
    }
    this.sizes.set(key, body.byteLength);
    this.etags.delete(key);
    // A9: the token comes from the PUT response only. "" (no ETag) means no base is written;
    // a later HEAD could see another device's write.
    return {
      key,
      token: rsp?.ETag === undefined ? "" : normalizeEtag(rsp.ETag),
      storedSize: body.byteLength,
      plainSize,
      lastModifiedMs: Math.floor(Date.now() / 1000) * 1000,
      clientMtimeMs: opts.mtimeMs,
      clientCtimeMs: opts.ctimeMs,
    };
  }

  async delete(key: string): Promise<void> {
    const raw = await this.rawKeyOf(key);
    await this.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + raw }),
      `DELETE ${key}`
    );
    this.rawKeys.delete(key);
    this.sizes.delete(key);
    this.etags.delete(key);
  }

  async close(): Promise<void> {
    await this.cipher.closeResources();
  }
}
