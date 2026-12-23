/**
 * Probes (DESIGN.md sections 4.4 to 4.6, AMENDMENTS-1 A7, A13, A15): `selectProbes` is pure,
 * `runProbes` does read-only I/O (plus the immediate adoption callback of A7).
 */

import { needsEquality, rowOf, sameToken } from "./classify";
import {
  BYTE_COMPARE_MAX,
  PROBE_CONCURRENCY,
  TRANSFER_BYTE_BUDGET,
} from "./constants";
import { errorKind, errorMessage } from "./errors";
import { openRemote } from "./content";
import { BytePool, runPool } from "./pool";
import type {
  KeyState,
  LocalStore,
  ProbeRequest,
  ProbeResult,
  RemoteStore,
  SelectProbesFn,
} from "./types";

export const selectProbes: SelectProbesFn = (
  keys,
  mode,
  _firstSync,
  conflictAction
) => {
  const res: ProbeRequest[] = [];
  for (const s of keys) {
    const row = rowOf(s);
    const equality = needsEquality(s);
    const bidirectional = mode === "bidirectional";
    // Only B5 in bidirectional mode goes to the resolver (A8: N4 always lets the remote win).
    let needClientMtime = false;
    if (equality && bidirectional && row === "B4") {
      const plainSize = s.remote?.plainSize;
      const sizesDecide =
        conflictAction === "keep_larger" &&
        plainSize !== undefined &&
        plainSize !== s.local?.size;
      needClientMtime = !sizesDecide;
    }
    const confirmLocalAbsent = bidirectional && row === "B6";
    const confirmRemoteAbsent = bidirectional && row === "B8";
    if (equality || confirmLocalAbsent || confirmRemoteAbsent) {
      res.push({
        key: s.key,
        equality,
        needClientMtime,
        confirmLocalAbsent,
        confirmRemoteAbsent,
      });
    }
  }
  return res;
};

/** Is `part` what `whole` holds from `offset` on? */
const holdsAt = (whole: ArrayBuffer, offset: number, part: ArrayBuffer) => {
  if (offset + part.byteLength > whole.byteLength) {
    return false;
  }
  const x = new Uint8Array(whole, offset);
  const y = new Uint8Array(part);
  for (let i = 0; i < y.length; i++) {
    if (x[i] !== y[i]) {
      return false;
    }
  }
  return true;
};

export const bytesEqual = (a: ArrayBuffer, b: ArrayBuffer): boolean =>
  a.byteLength === b.byteLength && holdsAt(a, 0, b);

const partsEqual = async (
  whole: ArrayBuffer,
  parts: AsyncIterable<ArrayBuffer>
): Promise<boolean> => {
  let offset = 0;
  for await (const part of parts) {
    if (!holdsAt(whole, offset, part)) {
      return false;
    }
    offset += part.byteLength;
  }
  return offset === whole.byteLength;
};

const sameSecond = (a: number, b: number) =>
  Math.floor(a / 1000) === Math.floor(b / 1000);

/** A15: iCloud keeps an evicted file as a hidden placeholder `.<name>.icloud`. */
const icloudPlaceholder = (key: string) => {
  const i = key.lastIndexOf("/");
  return `${key.slice(0, i + 1)}.${key.slice(i + 1)}.icloud`;
};

interface ProbeContext {
  local: LocalStore;
  remote: RemoteStore;
  bytes: BytePool;
  remoteBytes?: Map<string, ArrayBuffer>;
}

const probeOne = async (
  req: ProbeRequest,
  s: KeyState,
  c: ProbeContext
): Promise<ProbeResult> => {
  const res: ProbeResult = { key: req.key };
  try {
    if (req.confirmLocalAbsent) {
      if (
        (await c.local.stat(req.key)) !== null ||
        (await c.local.stat(icloudPlaceholder(req.key))) !== null
      ) {
        res.localPresent = true;
      }
    }
    if (req.confirmRemoteAbsent && (await c.remote.head(req.key)) !== null) {
      res.remotePresent = true;
    }
    if (!req.equality || s.local === undefined || s.remote === undefined) {
      return res;
    }
    const L = s.local;
    const R = s.remote;

    // 1. size
    if (R.plainSize !== undefined && R.plainSize !== L.size) {
      res.equal = false;
    }

    // 2. HEAD: token check, client mtime; equal only on exact milliseconds (A13)
    if (res.equal === undefined || req.needClientMtime) {
      const head = await c.remote.head(req.key);
      if (head === null || !sameToken(head.token, R.token)) {
        delete res.equal;
        res.remoteChanged = true;
        return res;
      }
      if (head.clientMtimeMs !== undefined) {
        res.clientMtimeMs = head.clientMtimeMs;
      }
      if (
        res.equal === undefined &&
        R.plainSize === L.size &&
        head.clientMtimeMs === L.mtimeMs
      ) {
        res.equal = true;
        res.equalBy = "quick_client_mtime";
        return res;
      }
    }
    if (res.equal !== undefined) {
      return res;
    }

    // 3. files over 1 MiB: second-precision client mtime (never the server time), A13
    if (
      L.size > BYTE_COMPARE_MAX &&
      R.plainSize === L.size &&
      res.clientMtimeMs !== undefined &&
      sameSecond(L.mtimeMs, res.clientMtimeMs)
    ) {
      res.equal = true;
      res.equalBy = "quick_client_mtime";
      return res;
    }

    // 4. bytes: the sizes are equal, or the plain size is unknown
    const size = Math.max(L.size, R.storedSize);
    await c.bytes.acquire(size);
    try {
      const { content, meta } = await openRemote(c.remote, R);
      if (res.clientMtimeMs === undefined && meta.clientMtimeMs !== undefined) {
        res.clientMtimeMs = meta.clientMtimeMs;
      }
      const localBytes = await c.local.read(req.key);
      if (Symbol.asyncIterator in content) {
        res.equal = await partsEqual(localBytes, content);
      } else {
        res.equal = bytesEqual(localBytes, content);
        if (!res.equal && content.byteLength <= BYTE_COMPARE_MAX) {
          c.remoteBytes?.set(req.key, content); // A2: reused for the remote loser copy
        }
      }
      res.equalBy = "bytes";
    } catch (e) {
      const k = errorKind(e);
      if (k === "precondition" || k === "not_found") {
        res.remoteChanged = true;
        return res;
      }
      throw e;
    } finally {
      c.bytes.release(size);
    }
    return res;
  } catch (e) {
    return {
      key: req.key,
      error: { kind: errorKind(e), message: errorMessage(e) },
    };
  }
};

export interface RunProbesOptions {
  signal?: AbortSignal;
  /** A7: called as soon as a key is proven equal (real runs write its base here). */
  adopt?: (state: KeyState, result: ProbeResult) => Promise<void>;
  /** Default TRANSFER_BYTE_BUDGET. */
  transferByteBudget?: number;
  /** A2: remote bytes read by a byte comparison that found a difference. */
  remoteBytes?: Map<string, ArrayBuffer>;
  /** Called after each probe (watchdog progress). */
  onProbeDone?: () => void;
}

/** Runs the probes, 16 at a time. Never throws: errors are in the results. */
export const runProbes = async (
  requests: ProbeRequest[],
  keys: KeyState[],
  ports: { local: LocalStore; remote: RemoteStore },
  opts: RunProbesOptions = {}
): Promise<Record<string, ProbeResult>> => {
  const states = new Map(keys.map((s) => [s.key, s]));
  const results: Record<string, ProbeResult> = {};
  const ctx: ProbeContext = {
    local: ports.local,
    remote: ports.remote,
    bytes: new BytePool(opts.transferByteBudget ?? TRANSFER_BYTE_BUDGET),
    remoteBytes: opts.remoteBytes,
  };
  await runPool(
    requests,
    PROBE_CONCURRENCY,
    async (req) => {
      const s = states.get(req.key);
      if (s === undefined) {
        return;
      }
      const r = await probeOne(req, s, ctx);
      results[req.key] = r;
      if (r.equal === true && opts.adopt !== undefined) {
        try {
          await opts.adopt(s, r);
        } catch (e) {
          // the plan still adopts the key in G0
        }
      }
      opts.onProbeDone?.();
    },
    () => opts.signal?.aborted === true
  );
  return results;
};
