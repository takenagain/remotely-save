/**
 * Executor (DESIGN.md section 9, AMENDMENTS-1 A1, A2, A4, A9): groups G0 to G5, per-operation
 * pre-checks, base updates, cancellation and circuit breaker. All I/O goes through the ports.
 */

import { normalizeEtag, sameToken } from "./classify";
import {
  MAX_CONSECUTIVE_FAILURES,
  PART_BYTES,
  TRANSFER_BYTE_BUDGET,
} from "./constants";
import { comesInParts, openRemote } from "./content";
import { errorKind, errorMessage } from "./errors";
import { isMergedFile, mergeSettings } from "./merge";
import { fileName } from "./names";
import { BytePool, runPool } from "./pool";
import { bytesEqual } from "./probe";
import type {
  BaseChange,
  BaseRecord,
  EnginePorts,
  ExecGroup,
  LocalFile,
  LocalStatResult,
  OpFailure,
  PlanAction,
  PlanItem,
  RemoteFile,
  RemoteObjectMeta,
  RuntimeSkip,
  RuntimeSkipReason,
  SyncCallbacks,
  SyncPlan,
  SyncWarning,
} from "./types";

export interface ExecuteOptions {
  vaultId: string;
  /** A4: written into every base record. */
  identityHash: string;
  configDir: string;
  concurrency: number;
  /** Default TRANSFER_BYTE_BUDGET. */
  transferByteBudget?: number;
  conditionalWrites: boolean;
  /** Base keys removed in G0 because a skip rule now excludes them (K7). */
  prunedKeys: string[];
  /** A7: keys already adopted during the probes. */
  adoptedKeys?: Set<string>;
  /** The base records of the keys that have one. */
  baseRecords: ReadonlyMap<string, BaseRecord | undefined>;
  signal?: AbortSignal;
  callbacks?: SyncCallbacks;
  /** Called whenever an operation or a part of a large file finishes (watchdog progress). */
  onActivity?: () => void;
}

export interface ExecuteResult {
  /** Succeeded operations per action. */
  executed: Partial<Record<PlanAction, number>>;
  failures: OpFailure[];
  runtimeSkips: RuntimeSkip[];
  warnings: SyncWarning[];
  cancelled: boolean;
  breakerTripped: boolean;
}

class RuntimeSkipSignal {
  constructor(readonly reason: RuntimeSkipReason) {}
}

export const sameLocal = (
  s: LocalStatResult | null,
  expect: LocalFile | null
) => {
  if (expect === null) {
    return s === null;
  }
  return (
    s !== null &&
    s.kind === "file" &&
    s.file.size === expect.size &&
    s.file.mtimeMs === expect.mtimeMs
  );
};

/** Remote part of a base record, with the normalised token (A9). */
export const remotePart = (
  meta: RemoteFile,
  clientMtimeMs: number | undefined
): BaseRecord["remote"] => {
  const r: BaseRecord["remote"] = {
    token: normalizeEtag(meta.token),
    storedSize: meta.storedSize,
  };
  if (meta.plainSize !== undefined) {
    r.plainSize = meta.plainSize;
  }
  if (clientMtimeMs !== undefined) {
    r.clientMtimeMs = clientMtimeMs;
  }
  return r;
};

const isRemoteChangeError = (e: unknown) => {
  const k = errorKind(e);
  return k === "precondition" || k === "not_found";
};

const parentFolder = (key: string): string | undefined => {
  const body = key.endsWith("/") ? key.slice(0, -1) : key;
  const i = body.lastIndexOf("/");
  return i < 0 ? undefined : `${body.slice(0, i)}/`;
};

/** A2: `note.md` gives `note.remote-20261221T150000Z.md`. */
export const remoteCopyName = (key: string, nowMs: number): string => {
  const name = key.slice(key.lastIndexOf("/") + 1);
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const dot = name.lastIndexOf(".");
  return dot > 0
    ? fileName(name.slice(0, dot), `.remote-${stamp}${name.slice(dot)}`)
    : fileName(name, `.remote-${stamp}`);
};

/** A2: up! rows that overwrite a remote version this device never synced. */
const overwritesUnsyncedRemote = (item: PlanItem) =>
  item.action === "upload_overwrite" &&
  (item.row === "N4" || item.row === "B3" || item.row === "B5");

export const executePlan = async (
  plan: SyncPlan,
  ports: EnginePorts,
  opts: ExecuteOptions
): Promise<ExecuteResult> => {
  const { local, remote, history, clock } = ports;
  const res: ExecuteResult = {
    executed: {},
    failures: [],
    runtimeSkips: [],
    warnings: [],
    cancelled: false,
    breakerTripped: false,
  };
  const actionable = plan.items.filter(
    (x) => x.action !== "noop" && x.action !== "skip"
  );
  const total = actionable.length;
  let done = 0;
  let consecutiveFailures = 0;

  const shouldStop = () => {
    if (opts.signal?.aborted) {
      res.cancelled = true;
    }
    return res.cancelled || res.breakerTripped;
  };
  const report = (item: PlanItem) => {
    done++;
    opts.onActivity?.();
    try {
      opts.callbacks?.onProgress?.({
        done,
        total,
        key: item.key,
        action: item.action,
        group: item.group as ExecGroup,
      });
    } catch (e) {
      // callbacks are fire-and-forget
    }
  };
  const succeeded = (item: PlanItem) => {
    res.executed[item.action] = (res.executed[item.action] ?? 0) + 1;
    consecutiveFailures = 0;
  };
  const failed = (item: PlanItem, e: unknown) => {
    res.failures.push({
      key: item.key,
      action: item.action,
      kind: errorKind(e),
      message: errorMessage(e),
    });
    consecutiveFailures++;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      res.breakerTripped = true;
    }
  };
  const record = (
    key: string,
    file: { size: number; mtimeMs: number },
    remotePart: BaseRecord["remote"],
    via: BaseRecord["via"],
    text?: string
  ): BaseRecord => ({
    key,
    identityHash: opts.identityHash,
    local: { size: file.size, mtimeMs: file.mtimeMs },
    remote: remotePart,
    syncedAtMs: clock.now(),
    via,
    ...(text === undefined ? {} : { text }),
  });
  /** A20: the content to remember, of a file that is merged. */
  const textToKeep = (key: string, bytes: ArrayBuffer | undefined) =>
    bytes !== undefined && isMergedFile(key, opts.configDir)
      ? new TextDecoder().decode(bytes)
      : undefined;
  const upsert = (r: BaseRecord) =>
    history.apply(opts.vaultId, [{ kind: "upsert", record: r }]);
  const remove = (key: string) =>
    history.apply(opts.vaultId, [{ kind: "remove", key }]);

  /**
   * The listed remote version of an item. `size` tells how many bytes have come so far. When the
   * remote file changed since the listing, the item is skipped.
   */
  const readRemote = async (item: PlanItem) => {
    const skipIfChanged = (e: unknown) =>
      isRemoteChangeError(e)
        ? new RuntimeSkipSignal("remote_changed_during_sync")
        : e;
    let size = 0;
    const onPart = (n: number) => {
      size += n;
      opts.onActivity?.();
    };
    try {
      const { content, meta } = await openRemote(
        remote,
        item.expectRemote!,
        onPart,
        opts.signal
      );
      if (!(Symbol.asyncIterator in content)) {
        return {
          bytes: content,
          content,
          meta,
          size: () => content.byteLength,
        };
      }
      const parts = async function* () {
        try {
          yield* content;
        } catch (e) {
          throw skipIfChanged(e);
        }
      };
      return { content: parts(), meta, size: () => size };
    } catch (e) {
      throw skipIfChanged(e);
    }
  };

  /** A2: keep the remote loser in the local trash before overwriting it. */
  const keepRemoteLoser = async (item: PlanItem) => {
    const { content } = await readRemote(item);
    await local.trashBytes(remoteCopyName(item.key, clock.now()), content);
  };

  const upload = async (item: PlanItem) => {
    const key = item.key;
    const s1 = await local.stat(key);
    if (!sameLocal(s1, item.expectLocal)) {
      throw new RuntimeSkipSignal("local_changed_during_sync");
    }
    const bytes = await local.read(key);
    if (!sameLocal(await local.stat(key), item.expectLocal)) {
      throw new RuntimeSkipSignal("local_changed_during_sync");
    }
    const text = textToKeep(key, bytes);
    const file = (s1 as { kind: "file"; file: LocalFile }).file;
    const expect =
      item.expectRemote === null
        ? ({ kind: "absent" } as const)
        : ({ kind: "token", token: item.expectRemote.token } as const);
    if (!opts.conditionalWrites) {
      const h = await remote.head(key);
      const ok =
        expect.kind === "absent"
          ? h === null
          : h !== null && sameToken(h.token, expect.token);
      if (!ok) {
        throw new RuntimeSkipSignal("remote_changed_during_sync");
      }
    }
    if (overwritesUnsyncedRemote(item)) {
      await keepRemoteLoser(item);
    }
    let meta: RemoteObjectMeta;
    try {
      meta = await remote.write(key, bytes, {
        mtimeMs: file.mtimeMs,
        ctimeMs: file.ctimeMs ?? file.mtimeMs,
        expect,
      });
    } catch (e) {
      if (errorKind(e) === "precondition") {
        throw new RuntimeSkipSignal("remote_changed_during_sync");
      }
      throw e;
    }
    // A9: no ETag in the PUT response, no base: the next run probes the key again.
    if (normalizeEtag(meta.token) === "") {
      return;
    }
    await upsert(
      record(
        key,
        file,
        remotePart(meta, meta.clientMtimeMs ?? file.mtimeMs),
        "upload",
        text
      )
    );
  };

  const download = async (item: PlanItem) => {
    const key = item.key;
    const read = await readRemote(item);
    let identical = false;
    if (item.action === "download_overwrite" && item.expectLocal !== null) {
      if (!sameLocal(await local.stat(key), item.expectLocal)) {
        throw new RuntimeSkipSignal("local_changed_during_sync");
      }
      identical =
        read.bytes !== undefined &&
        bytesEqual(await local.read(key), read.bytes);
    }
    const mtimeMs = read.meta.clientMtimeMs ?? read.meta.lastModifiedMs;
    const synced = opts.baseRecords.get(key);
    let after: LocalFile;
    if (identical) {
      if (!sameLocal(await local.stat(key), item.expectLocal)) {
        throw new RuntimeSkipSignal("local_changed_during_sync");
      }
      after = item.expectLocal!;
    } else {
      // A1: temp file, re-check, move the old version aside, rename into place.
      try {
        after = await local.write(key, read.content, {
          mtimeMs,
          ctimeMs: read.meta.clientCtimeMs,
          expect: item.expectLocal,
          trashExisting: item.trashLocalFirst,
          // A21: when the pull is stopped between moving the old file and renaming the new one, the
          // file is missing here, and the next bidirectional run must not take that for a deletion.
          beforeReplace:
            plan.mode === "pull" && synced !== undefined
              ? () => upsert({ ...synced, replacing: true })
              : undefined,
        });
      } catch (e) {
        if (errorKind(e) === "precondition") {
          throw new RuntimeSkipSignal("local_changed_during_sync");
        }
        throw e;
      }
    }
    // A1 step 5: record the base only if the file is still what was written. Another size means
    // a save in between. Another mtime means either a save in between or a platform that does
    // not set the mtime: the old base stays either way, and the next run probes the key again
    // (adopting it when the bytes are still equal). A save after this point differs from the
    // recorded base, so the next run sees it as a local change.
    if (after.size !== read.size()) {
      throw new RuntimeSkipSignal("local_changed_during_sync");
    }
    if (!identical && after.mtimeMs !== mtimeMs) {
      return;
    }
    await upsert(
      record(
        key,
        after,
        remotePart(read.meta, read.meta.clientMtimeMs),
        "download",
        textToKeep(key, read.bytes)
      )
    );
  };

  /**
   * A20: puts the changes of both sides into one file, here first and then in the bucket. When the
   * upload does not happen, the next run finds two changed files again and merges them. False when
   * one of the files is not JSON: nothing was done.
   */
  const mergeBoth = async (item: PlanItem): Promise<boolean> => {
    const key = item.key;
    const { bytes } = await readRemote(item);
    const mine = new TextDecoder().decode(await local.read(key));
    if (!sameLocal(await local.stat(key), item.expectLocal)) {
      throw new RuntimeSkipSignal("local_changed_during_sync");
    }
    const merged =
      bytes === undefined
        ? undefined
        : mergeSettings(
            opts.baseRecords.get(key)?.text,
            mine,
            new TextDecoder().decode(bytes),
            item.conflict!.winner
          );
    if (merged === undefined) {
      return false;
    }
    let after = item.expectLocal!;
    if (merged !== mine) {
      try {
        after = await local.write(
          key,
          new TextEncoder().encode(merged).buffer as ArrayBuffer,
          {
            mtimeMs: clock.now(),
            expect: item.expectLocal,
            trashExisting: true,
          }
        );
      } catch (e) {
        if (errorKind(e) === "precondition") {
          throw new RuntimeSkipSignal("local_changed_during_sync");
        }
        throw e;
      }
    }
    await upload({ ...item, action: "upload_overwrite", expectLocal: after });
    return true;
  };

  const deleteRemote = async (item: PlanItem) => {
    const h = await remote.head(item.key);
    if (h === null || !sameToken(h.token, item.expectRemote?.token)) {
      throw new RuntimeSkipSignal("remote_changed_during_sync");
    }
    await remote.delete(item.key);
    await remove(item.key);
  };

  const deleteLocal = async (item: PlanItem) => {
    if (!sameLocal(await local.stat(item.key), item.expectLocal)) {
      throw new RuntimeSkipSignal("local_changed_during_sync");
    }
    await local.trash(item.key);
    await remove(item.key);
  };

  const OPS: Partial<Record<PlanAction, (item: PlanItem) => Promise<void>>> = {
    upload_create: upload,
    upload_overwrite: upload,
    download_create: download,
    download_overwrite: download,
    delete_remote: deleteRemote,
    delete_local: deleteLocal,
  };

  /** How much of a file an operation holds in memory at once. */
  const bytesInMemory = (item: PlanItem) => {
    const { expectLocal, expectRemote, group } = item;
    return group === "G2" &&
      local.appends &&
      comesInParts(remote, expectRemote!)
      ? PART_BYTES
      : Math.max(expectLocal?.size ?? 0, expectRemote?.storedSize ?? 0);
  };

  const deletedLocally: string[] = [];
  const runGroup = async (group: ExecGroup, budget: BytePool | undefined) => {
    const items = actionable.filter((x) => x.group === group);
    await runPool(
      items,
      opts.concurrency,
      async (item) => {
        const size = bytesInMemory(item);
        await budget?.acquire(size);
        if (shouldStop()) {
          budget?.release(size);
          return;
        }
        try {
          if (!(item.merge && (await mergeBoth(item)))) {
            await OPS[item.action]!(item);
          }
          succeeded(item);
          if (item.action === "delete_local") {
            deletedLocally.push(item.key);
          }
        } catch (e) {
          if (e instanceof RuntimeSkipSignal) {
            res.runtimeSkips.push({
              key: item.key,
              action: item.action,
              reason: e.reason,
            });
          } else if (errorKind(e) === "cancelled" && shouldStop()) {
            return; // not done, and no failure either
          } else {
            failed(item, e);
          }
        } finally {
          budget?.release(size);
        }
        report(item);
      },
      shouldStop
    );
  };

  // G0: one history batch.
  if (shouldStop()) {
    return res;
  }
  const g0 = actionable.filter((x) => x.group === "G0");
  const changes: BaseChange[] = opts.prunedKeys.map((key) => ({
    kind: "remove",
    key,
  }));
  for (const item of g0) {
    if (item.action === "prune_base") {
      changes.push({ kind: "remove", key: item.key });
    } else if (!opts.adoptedKeys?.has(item.key)) {
      const R = item.expectRemote!;
      changes.push({
        kind: "upsert",
        record: record(
          item.key,
          item.expectLocal!,
          remotePart(R, R.clientMtimeMs),
          "adopt"
        ),
      });
    }
  }
  try {
    if (changes.length > 0) {
      await history.apply(opts.vaultId, changes);
    }
    for (const item of g0) {
      succeeded(item);
    }
  } catch (e) {
    for (const item of g0) {
      failed(item, e);
    }
  }
  for (const item of g0) {
    report(item);
  }

  // G1 and G2: transfers with the byte budget.
  const bytes = new BytePool(opts.transferByteBudget ?? TRANSFER_BYTE_BUDGET);
  await runGroup("G1", bytes);
  await runGroup("G2", bytes);

  // G3 and G4 only after fully successful earlier groups (S5.3). A G0 failure is a history
  // failure: deletions wait as well.
  const clean = res.failures.length === 0 && res.runtimeSkips.length === 0;
  if (clean && !shouldStop()) {
    await runGroup("G3", undefined);
    await runGroup("G4", undefined);
  }

  // G5: folders emptied by this run's local deletions (bidirectional only).
  if (plan.mode === "bidirectional" && deletedLocally.length > 0) {
    const stop = new Set(["", `${opts.configDir}/`]);
    const removed = new Set<string>();
    const depth = (k: string) => k.split("/").length;
    const folders = [...new Set(deletedLocally.map(parentFolder))]
      .filter((k) => k !== undefined)
      .sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0));
    for (const start of folders) {
      let folder: string | undefined = start;
      while (folder !== undefined && !stop.has(folder)) {
        if (!removed.has(folder)) {
          let ok = false;
          try {
            ok = await local.removeFolderIfEmpty(folder);
          } catch (e) {
            res.warnings.push({
              code: "folder_cleanup_failed",
              message: `could not remove the empty folder ${folder}: ${errorMessage(e)}`,
              keys: [folder],
            });
          }
          if (!ok) {
            break;
          }
          removed.add(folder);
        }
        folder = parentFolder(folder);
      }
    }
  }
  return res;
};
