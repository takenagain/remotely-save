/**
 * Engine entry point `runSync` (DESIGN.md sections 2, 9 and 11, with AMENDMENTS-1): preflight,
 * encryption marker, listing, skip rules, classification, probes, plan, execution and
 * finalisation. Never throws.
 */

import { classify, isFirstSync } from "./classify";
import {
  REPEATED_SKIP_WARN_RUNS,
  WATCHDOG_STALL_MS,
  requestTimeoutMs,
} from "./constants";
import { errorKind, errorMessage } from "./errors";
import { executePlan, remotePart } from "./execute";
import { identityHash } from "./identity";
import { plan } from "./plan";
import { runProbes, selectProbes } from "./probe";
import { applySkipRules, compileIgnorePaths, isInvalidKey } from "./skip";
import type {
  AbortReason,
  BaseRecord,
  EncryptionMarker,
  EnginePorts,
  EngineSettings,
  HistoryMeta,
  LocalListing,
  OpFailure,
  PlanAction,
  PlanItem,
  RemoteCapabilities,
  RemoteIdentity,
  RemoteListing,
  RunContext,
  RunSyncFn,
  RuntimeSkip,
  SkipReason,
  SkippedEntry,
  SyncCallbacks,
  SyncPhase,
  SyncPlan,
  SyncResult,
  SyncRunOptions,
  SyncWarning,
  SyncWarningCode,
} from "./types";

/** Vaults with a run in progress (S12). */
const running = new Set<string>();

/** How often the watchdog looks at the run (A11). */
const WATCHDOG_CHECK_MS = 10_000;

const WARN_ON_SKIP: Partial<Record<SkipReason, SyncWarningCode>> = {
  case_conflict: "case_conflict",
  type_conflict: "type_conflict",
  duplicate_remote_key: "duplicate_remote_key",
  too_large: "too_large",
};

const bump = <K extends string>(m: Partial<Record<K, number>>, k: K) => {
  m[k] = (m[k] ?? 0) + 1;
};

const emptyResult = (
  settings: EngineSettings,
  startedAtMs: number
): SyncResult => ({
  status: "ok",
  mode: settings.syncDirection,
  firstSync: false,
  firstSyncCompleted: false,
  countsByAction: {},
  countsBySkipReason: {},
  failures: [],
  runtimeSkips: [],
  conflicts: [],
  warnings: [],
  startedAtMs,
  durationMs: 0,
});

export const runSync: RunSyncFn = async (
  ports,
  settings,
  ctx,
  options,
  callbacks
) => {
  const startedAtMs = ports.clock.now();
  if (running.has(ctx.vaultId)) {
    return {
      ...emptyResult(settings, startedAtMs),
      status: "rejected_already_running",
    };
  }
  running.add(ctx.vaultId);

  // A11 watchdog: a run without progress for WATCHDOG_STALL_MS is abandoned. No new operation
  // starts after that, and the lock is released. An upload shows no progress before its end, so
  // it gets the time of its request as well.
  const internal = new AbortController();
  const outer = options.signal;
  const onOuterAbort = () => internal.abort();
  outer?.addEventListener?.("abort", onOuterAbort);
  if (outer?.aborted) {
    internal.abort();
  }
  let lastProgress = ports.clock.now();
  let executing = false;
  let abandoned = false;
  let patience = WATCHDOG_STALL_MS;
  const watchdog: Watchdog = {
    touch: () => {
      lastProgress = ports.clock.now();
    },
    expectUpload: (size) => {
      patience = WATCHDOG_STALL_MS + requestTimeoutMs(size);
    },
    isAbandoned: () => abandoned,
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const stalled = new Promise<SyncResult>((resolve) => {
    timer = setInterval(() => {
      if (ports.clock.now() - lastProgress > patience) {
        abandoned = true;
        internal.abort();
        resolve({
          ...emptyResult(settings, startedAtMs),
          status: executing ? "partial" : "aborted",
          abortReason: "stalled",
          abortDetail: `no progress for ${Math.floor(patience / 60000)} minutes`,
          durationMs: ports.clock.now() - startedAtMs,
        });
      }
    }, WATCHDOG_CHECK_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  const wrapped: SyncCallbacks = {
    onPhase: (p) => {
      watchdog.touch();
      if (p === "executing") {
        executing = true;
      }
      callbacks?.onPhase?.(p);
    },
    onProgress: (p) => {
      watchdog.touch();
      callbacks?.onProgress?.(p);
    },
    onWarning: (w) => callbacks?.onWarning?.(w),
  };

  try {
    return await Promise.race([
      runLocked(
        ports,
        settings,
        ctx,
        { ...options, signal: internal.signal },
        wrapped,
        startedAtMs,
        watchdog
      ),
      stalled,
    ]);
  } finally {
    clearInterval(timer);
    outer?.removeEventListener?.("abort", onOuterAbort);
    running.delete(ctx.vaultId);
  }
};

interface Watchdog {
  touch: () => void;
  /** `size` is that of the largest upload to come, in bytes. */
  expectUpload: (size: number) => void;
  isAbandoned: () => boolean;
}

const runLocked = async (
  ports: EnginePorts,
  settings: EngineSettings,
  ctx: RunContext,
  options: SyncRunOptions,
  callbacks: SyncCallbacks,
  startedAtMs: number,
  watchdog: Watchdog
): Promise<SyncResult> => {
  const { local, remote, history, clock, hasher } = ports;
  const mode = settings.syncDirection;
  const conflictAction = settings.conflictAction;
  const concurrency = Math.min(
    20,
    Math.max(1, Math.floor(Number(settings.concurrency) || 5))
  );
  const signal = options.signal;
  const real = !options.dryRun;

  const result = emptyResult(settings, startedAtMs);
  const phase = (p: SyncPhase) => {
    try {
      callbacks.onPhase?.(p);
    } catch (e) {
      // fire-and-forget
    }
  };
  const warn = (w: SyncWarning) => {
    result.warnings.push(w);
    try {
      callbacks.onWarning?.(w);
    } catch (e) {
      // fire-and-forget
    }
  };
  const finish = (): SyncResult => {
    phase("done");
    result.durationMs = clock.now() - startedAtMs;
    return result;
  };
  const abort = (reason: AbortReason, detail?: string): SyncResult => {
    result.status = "aborted";
    result.abortReason = reason;
    if (detail !== undefined) {
      result.abortDetail = detail;
    }
    return finish();
  };

  // Preflight: configuration and identity.
  phase("preflight");
  const compiled = compileIgnorePaths(settings.ignorePaths ?? []);
  if (compiled.error !== undefined) {
    return abort("config_invalid", compiled.error);
  }
  let identity: RemoteIdentity;
  try {
    identity = remote.describe();
  } catch (e) {
    return abort("config_invalid", errorMessage(e));
  }
  const manual = ctx.trigger === "manual";
  const allowGuardOverride = options.allowGuardOverride === true && manual;
  const approvedMissing = manual ? options.approvedMissing : undefined;
  if (
    !manual &&
    (options.allowGuardOverride === true ||
      options.approvedMissing !== undefined)
  ) {
    warn({
      code: "guard_override_ignored",
      message: `the guard override applies to manual runs only, not to trigger "${ctx.trigger}"`,
    });
  }
  if (real && local.removeStaleTempFiles !== undefined) {
    try {
      await local.removeStaleTempFiles();
    } catch (e) {
      // leftovers are skipped by the skip rules; try again next run
    }
  }

  // A3: the encryption marker must match the configured encryption.
  let marker: EncryptionMarker | null;
  let expectedMarker: EncryptionMarker;
  try {
    marker = await remote.readMarker();
    expectedMarker = await remote.expectedMarker();
  } catch (e) {
    return abort(
      "listing_failed",
      `reading the encryption marker: ${errorMessage(e)}`
    );
  }
  if (
    marker !== null &&
    (marker.encryption !== expectedMarker.encryption ||
      marker.check !== expectedMarker.check)
  ) {
    return abort(
      "config_invalid",
      "encryption settings do not match this remote (wrong password or encryption method)"
    );
  }
  identity = { ...identity, check: expectedMarker.check };

  // History bound to the identity (S2, A4).
  let hash: string;
  let meta: HistoryMeta | null;
  let base: BaseRecord[];
  try {
    hash = await identityHash(identity, hasher);
    meta = await history.loadMeta(ctx.vaultId);
    const stale = meta === null || meta.identityHash !== hash;
    base = stale
      ? []
      : (await history.loadBase(ctx.vaultId, hash)).filter(
          (r) => r.identityHash === hash
        );
  } catch (e) {
    return abort("listing_failed", `history: ${errorMessage(e)}`);
  }
  const stale = meta === null || meta.identityHash !== hash;
  result.firstSync = isFirstSync(meta, hash);
  if (signal?.aborted) {
    return abort("cancelled");
  }
  let caps: RemoteCapabilities;
  try {
    caps = await remote.capabilities();
  } catch (e) {
    caps = { versioning: "unknown", conditionalWrites: false };
  }

  // Listing.
  phase("listing");
  let localListing: LocalListing;
  let remoteListing: RemoteListing;
  try {
    [localListing, remoteListing] = await Promise.all([
      local.list(),
      remote.list(signal),
    ]);
  } catch (e) {
    return abort(
      errorKind(e) === "crypto" ? "decrypt_failed" : "listing_failed",
      errorMessage(e)
    );
  }
  if (signal?.aborted) {
    return abort("cancelled");
  }
  watchdog.touch();

  // A3: without a marker, only an empty remote or a legacy rclone remote whose names all
  // decrypt to safe paths may be synced.
  const remoteIsEmpty =
    remoteListing.files.length === 0 &&
    remoteListing.folderMarkers.length === 0 &&
    remoteListing.skippedRaw.length === 0 &&
    remoteListing.duplicates.length === 0;
  let writeMarkerAtEnd = false;
  if (marker === null && !remoteIsEmpty) {
    if (identity.encryption !== "rclone-base64") {
      return abort(
        "config_invalid",
        "this remote has files but no encryption marker, and the configured encryption is not rclone-base64"
      );
    }
    const unsafe = remoteListing.files
      .map((f) => f.key)
      .filter((k) => isInvalidKey(k, true));
    if (unsafe.length > 0) {
      return abort(
        "config_invalid",
        `remote names decrypt to unsafe paths (wrong password?): ${unsafe.slice(0, 5).join(", ")}`
      );
    }
    writeMarkerAtEnd = true;
  }

  // A real run discards a stale history before anything is adopted (S2.2, A4, A7).
  let currentMeta: HistoryMeta;
  if (real) {
    try {
      if (stale || meta === null) {
        await history.reset(ctx.vaultId);
        currentMeta = {
          schemaVersion: 1,
          vaultId: ctx.vaultId,
          identityHash: hash,
          identity,
          createdAtMs: clock.now(),
        };
        await history.saveMeta(currentMeta);
      } else {
        currentMeta = meta;
      }
    } catch (e) {
      return abort("listing_failed", `history: ${errorMessage(e)}`);
    }
  }

  // Planning: skip rules, classification, probe selection.
  phase("planning");
  const filtered = applySkipRules({
    settings: {
      syncConfigDir: settings.syncConfigDir,
      ignorePaths: settings.ignorePaths,
      skipSizeLargerThan: settings.skipSizeLargerThan,
      syncHiddenFolders: settings.syncHiddenFolders ?? [],
    },
    configDir: ctx.configDir,
    pluginId: ctx.pluginId,
    local: localListing,
    remote: remoteListing,
    base,
  });
  if (filtered.configError !== undefined) {
    return abort("config_invalid", filtered.configError);
  }
  emitSkipWarnings(filtered.skipped, warn);
  const unknownSize = filtered.remote
    .filter((f) => f.plainSize === undefined)
    .map((f) => f.key);
  if (unknownSize.length > 0) {
    warn({
      code: "plain_size_unknown",
      message: `the plain size of ${unknownSize.length} remote file(s) could not be derived`,
      keys: unknownSize,
    });
  }
  const keys = classify(filtered);
  const requests = selectProbes(keys, mode, result.firstSync, conflictAction);

  // Probes. A7: a real run adopts every key proven equal at once.
  phase("probing");
  const adoptedKeys = new Set<string>();
  const probes = await runProbes(requests, keys, ports, {
    signal,
    transferByteBudget: options.transferByteBudget,
    onActivity: watchdog.touch,
    adopt: real
      ? async (s, r) => {
          await history.apply(ctx.vaultId, [
            {
              kind: "upsert",
              record: {
                key: s.key,
                identityHash: hash,
                local: { size: s.local!.size, mtimeMs: s.local!.mtimeMs },
                remote: remotePart(
                  s.remote!,
                  r.clientMtimeMs ?? s.remote!.clientMtimeMs
                ),
                syncedAtMs: clock.now(),
                via: "adopt",
              },
            },
          ]);
          adoptedKeys.add(s.key);
        }
      : undefined,
  });
  if (signal?.aborted) {
    return abort("cancelled");
  }
  const thePlan: SyncPlan = plan({
    mode,
    firstSync: result.firstSync,
    conflictAction,
    protectModifyPercentage: settings.protectModifyPercentage,
    allowGuardOverride,
    approvedChanges: options.approvedChanges,
    approvedMissing,
    keys,
    probes,
    skipped: filtered.skipped,
    baseRecordCount: base.length,
  });
  result.guard = thePlan.guard;
  result.missing = thePlan.missing;
  if (options.dryRun || options.includePlanInResult) {
    result.plan = thePlan;
  }

  const counts = result.countsBySkipReason;
  for (const s of thePlan.skipped) {
    bump(counts, s.reason);
  }
  const failures: OpFailure[] = result.failures;
  const runtimeSkips: RuntimeSkip[] = result.runtimeSkips;
  for (const item of thePlan.items) {
    if (item.skipReason !== undefined) {
      bump(counts, item.skipReason);
    }
    if (item.conflict !== undefined) {
      result.conflicts.push(item.conflict);
    }
    const p = probes[item.key];
    if (p?.error !== undefined) {
      failures.push({
        key: item.key,
        action: item.action,
        kind: p.error.kind,
        message: p.error.message,
      });
    } else if (item.skipReason === "probe_failed") {
      failures.push({
        key: item.key,
        action: item.action,
        kind: "unknown",
        message: "the equality probe did not run",
      });
    }
    if (item.skipReason === "remote_changed_during_sync") {
      runtimeSkips.push({
        key: item.key,
        action: item.action,
        reason: "remote_changed_during_sync",
      });
    }
  }

  if (thePlan.abort !== undefined) {
    const g = thePlan.guard;
    return abort(
      thePlan.abort,
      thePlan.abort === "guard_tripped"
        ? `${g.m} of ${g.d} files (${g.percent.toFixed(1)}%) would be overwritten or deleted; the limit is ${g.p}%`
        : undefined
    );
  }

  const planned: Partial<Record<PlanAction, number>> = {};
  for (const item of thePlan.items) {
    bump(planned, item.action);
  }
  if (options.dryRun) {
    result.status = "dry_run";
    result.countsByAction = planned;
    phase("finalizing");
    return finish();
  }

  // A3: an empty remote gets its marker before the first object is written.
  if (marker === null && remoteIsEmpty) {
    try {
      await remote.writeMarker();
    } catch (e) {
      return abort(
        "listing_failed",
        `writing the encryption marker: ${errorMessage(e)}`
      );
    }
  }

  phase("executing");
  const uploads = thePlan.items.filter((x) => x.group === "G1");
  if (uploads.length > 0) {
    const size = (x: PlanItem) => x.expectLocal?.size ?? 0;
    watchdog.expectUpload(uploads.reduce((n, x) => Math.max(n, size(x)), 0));
  }
  const prunedKeys = filtered.skipped
    .filter((s) => s.pruneBase && s.sources.includes("base"))
    .map((s) => s.key);
  const exec = await executePlan(thePlan, ports, {
    vaultId: ctx.vaultId,
    identityHash: hash,
    configDir: ctx.configDir,
    concurrency,
    transferByteBudget: options.transferByteBudget,
    conditionalWrites: caps.conditionalWrites,
    prunedKeys,
    adoptedKeys,
    signal,
    callbacks,
    onActivity: watchdog.touch,
  });
  for (const w of exec.warnings) {
    warn(w);
  }
  failures.push(...exec.failures);
  runtimeSkips.push(...exec.runtimeSkips);
  for (const r of exec.runtimeSkips) {
    bump(counts, r.reason);
  }
  const countsByAction: Partial<Record<PlanAction, number>> = {
    ...exec.executed,
  };
  if (planned.noop !== undefined) {
    countsByAction.noop = planned.noop;
  }
  if (planned.skip !== undefined) {
    countsByAction.skip = planned.skip;
  }
  result.countsByAction = countsByAction;

  phase("finalizing");
  if (exec.cancelled || exec.breakerTripped || failures.length > 0) {
    result.status = "partial";
  }
  if (exec.cancelled) {
    result.abortReason = "cancelled";
  } else if (exec.breakerTripped) {
    result.abortReason = "too_many_failures";
  }
  const clean = result.status === "ok" && runtimeSkips.length === 0;
  if (watchdog.isAbandoned()) {
    // The watchdog already reported this run and released the lock: write nothing more.
    return finish();
  }

  // A3: a legacy remote gets its marker after its first clean run.
  if (writeMarkerAtEnd && clean) {
    try {
      await remote.writeMarker();
    } catch (e) {
      failures.push({
        key: "",
        action: "noop",
        kind: errorKind(e),
        message: `writing the encryption marker: ${errorMessage(e)}`,
      });
      result.status = "partial";
    }
  }

  // A8: keys that keep failing or being skipped at runtime.
  const troubled = new Set<string>([
    ...failures.map((f) => f.key).filter((k) => k !== ""),
    ...runtimeSkips.map((r) => r.key),
  ]);
  const streaks: Record<string, number> = {};
  for (const key of [...troubled].sort()) {
    streaks[key] = (currentMeta!.skipStreaks?.[key] ?? 0) + 1;
  }
  const repeated = Object.keys(streaks).filter(
    (k) => streaks[k] >= REPEATED_SKIP_WARN_RUNS
  );
  if (repeated.length > 0) {
    warn({
      code: "key_skipped_repeatedly",
      message: `not synced for ${REPEATED_SKIP_WARN_RUNS} or more runs in a row: ${repeated.join(", ")}`,
      keys: repeated,
    });
  }

  const now = clock.now();
  const nextMeta: HistoryMeta = {
    ...currentMeta!,
    lastRunAtMs: now,
    lastRunStatus: result.status,
    skipStreaks: streaks,
  };
  const completed = result.firstSync && result.status === "ok" && clean;
  if (nextMeta.firstSyncCompletedAtMs === undefined && result.status === "ok") {
    nextMeta.firstSyncCompletedAtMs = now;
  }
  try {
    await history.saveMeta(nextMeta);
    result.firstSyncCompleted = completed;
  } catch (e) {
    failures.push({
      key: "",
      action: "noop",
      kind: errorKind(e),
      message: `history meta: ${errorMessage(e)}`,
    });
    result.status = "partial";
  }
  return finish();
};

const emitSkipWarnings = (
  skipped: SkippedEntry[],
  warn: (w: SyncWarning) => void
) => {
  const byCode = new Map<SyncWarningCode, string[]>();
  for (const s of skipped) {
    let code = WARN_ON_SKIP[s.reason];
    if (s.reason === "plugin_data" && s.sources.includes("remote")) {
      code = "plugin_data_on_remote";
    }
    if (code === undefined) {
      continue;
    }
    const keys = byCode.get(code) ?? [];
    keys.push(s.key);
    byCode.set(code, keys);
  }
  const messages: Record<string, string> = {
    case_conflict:
      "skipped: these paths differ only in letter case or Unicode form",
    type_conflict:
      "skipped: these paths are a file on one side and a folder on the other",
    duplicate_remote_key:
      "skipped: more than one remote object decrypts to these paths",
    too_large: "skipped: these files are larger than the size limit",
    plugin_data_on_remote:
      "the remote holds this plugin's data.json, which is never synced; delete it by hand",
  };
  for (const [code, keys] of byCode) {
    warn({ code, message: `${messages[code]}: ${keys.join(", ")}`, keys });
  }
};
