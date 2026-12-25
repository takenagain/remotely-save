/**
 * Planner: decision tables, conflict resolver, guard and sanity aborts (DESIGN.md sections 6
 * to 8, AMENDMENTS-1 A5, A6, A8). Pure.
 *
 * A8: there is no global first-sync mode. A key without a base record (rows N1 to N4) gets
 * first-sync behaviour; rows B1 to B10 always use the normal-mode column of the tables.
 */

import { needsEquality, rowOf } from "./classify";
import {
  GUARD_MIN_COUNT,
  MAX_PROBE_FAILURES,
  MOSTLY_MISSING_MIN_BASE,
} from "./constants";
import type {
  AbortReason,
  ApprovedMissing,
  ConflictAction,
  ConflictInfo,
  DecisionRow,
  ExecGroup,
  GuardEvaluation,
  KeyState,
  MissingEvaluation,
  MissingSide,
  PlanAction,
  PlanFn,
  PlanItem,
  PlannerInput,
  PlanSkipReason,
  ProbeResult,
  SyncMode,
} from "./types";

const GROUP_OF: Partial<Record<PlanAction, ExecGroup>> = {
  adopt: "G0",
  prune_base: "G0",
  upload_create: "G1",
  upload_overwrite: "G1",
  download_create: "G2",
  download_overwrite: "G2",
  delete_remote: "G3",
  delete_local: "G4",
};

const COUNTED = new Set<PlanAction>([
  "upload_overwrite",
  "download_overwrite",
  "delete_remote",
  "delete_local",
]);

/** Remote client mtime for the resolver: probe, then listing, then server time. */
const remoteTime = (s: KeyState, probe: ProbeResult | undefined) =>
  probe?.clientMtimeMs ?? s.remote?.clientMtimeMs ?? s.remote!.lastModifiedMs;

/** DESIGN.md section 7, bidirectional normal mode. */
export const resolveConflict = (
  s: KeyState,
  probe: ProbeResult | undefined,
  conflictAction: ConflictAction
): ConflictInfo => {
  const L = s.local!;
  const R = s.remote!;
  const tL = L.mtimeMs;
  const tR = remoteTime(s, probe);
  const info = (
    winner: "local" | "remote",
    rule: ConflictInfo["rule"]
  ): ConflictInfo => ({
    key: s.key,
    winner,
    rule,
    localMtimeMs: tL,
    remoteMtimeMs: tR,
    localSize: L.size,
    remoteSize: R.plainSize,
  });
  const byTime = () =>
    tL === tR ? undefined : info(tL > tR ? "local" : "remote", "newer");
  const bySize = () =>
    R.plainSize === undefined || R.plainSize === L.size
      ? undefined
      : info(L.size > R.plainSize ? "local" : "remote", "larger");
  if (conflictAction === "keep_larger" && R.plainSize !== undefined) {
    return bySize() ?? byTime() ?? info("remote", "tie_remote");
  }
  return byTime() ?? bySize() ?? info("remote", "tie_remote");
};

/**
 * DESIGN.md section 8, step 4. A18: an override covers the `approved` changes that the user was shown
 * (all of them without a number). Changes on top of those are judged as in any other run.
 */
export const evaluateGuard = (
  p: number,
  m: number,
  d: number,
  allowOverride: boolean,
  approved = m
): GuardEvaluation => {
  const trips = (count: number) => {
    if (p >= 100) {
      return false;
    }
    if (p <= 0) {
      return !(count < 1);
    }
    return !(count < GUARD_MIN_COUNT || 100 * count < p * d);
  };
  const tripped = trips(m);
  return {
    p,
    m,
    d,
    percent: d === 0 ? 0 : (100 * m) / d,
    tripped,
    overridden: tripped && allowOverride && !trips(m - approved),
  };
};

interface Decision {
  action: PlanAction;
  skipReason?: PlanSkipReason;
  conflict?: ConflictInfo;
}

const skip = (reason: PlanSkipReason): Decision => ({
  action: "skip",
  skipReason: reason,
});

const sourceWins = (
  s: KeyState,
  probe: ProbeResult | undefined,
  winner: "local" | "remote",
  rule: ConflictInfo["rule"]
): ConflictInfo => ({
  key: s.key,
  winner,
  rule,
  localMtimeMs: s.local!.mtimeMs,
  remoteMtimeMs: remoteTime(s, probe),
  localSize: s.local!.size,
  remoteSize: s.remote!.plainSize,
});

/** One row of the decision tables 6.2 to 6.4. `eq` is only read for N3/N4/B4/B5. */
const decide = (
  row: DecisionRow,
  eq: boolean | undefined,
  mode: SyncMode,
  conflictAction: ConflictAction,
  s: KeyState,
  probe: ProbeResult | undefined
): Decision => {
  const both = row === "N3" || row === "B4";
  if (
    (both && eq) ||
    (s.treat === "presence" &&
      row !== "B1" &&
      s.local !== undefined &&
      s.remote !== undefined)
  ) {
    return { action: "adopt" };
  }
  if (mode === "bidirectional") {
    if (row === "N3") {
      // N4: never synced, both differ: the remote wins (A8, S2.4)
      return {
        action: "download_overwrite",
        conflict: sourceWins(s, probe, "remote", "first_sync_remote"),
      };
    }
    if (both) {
      const conflict = resolveConflict(s, probe, conflictAction);
      if (s.treat === "merge") {
        conflict.rule = "merged";
      }
      return {
        action:
          conflict.winner === "local"
            ? "upload_overwrite"
            : "download_overwrite",
        conflict,
      };
    }
    switch (row) {
      case "N1":
        return { action: "upload_create" };
      case "N2":
        return { action: "download_create" };
      case "B1":
        return { action: "noop" };
      case "B2":
        return { action: "upload_overwrite" };
      case "B3":
        return { action: "download_overwrite" };
      case "B6":
        return { action: "delete_remote" };
      case "B7":
        return { action: "download_create" };
      case "B8":
        return { action: "delete_local" };
      case "B9":
        return { action: "upload_create" };
      default:
        return { action: "prune_base" };
    }
  }
  if (mode === "pull") {
    if (both) {
      return {
        action: "download_overwrite",
        conflict: sourceWins(s, probe, "remote", "source_wins"),
      };
    }
    switch (row) {
      case "N1":
        return skip("local_only_in_pull");
      case "N2":
        return { action: "download_create" };
      case "B1":
        return { action: "noop" };
      case "B2":
        return skip("local_change_not_pushed");
      case "B3":
        return { action: "download_overwrite" };
      case "B6":
        // A6: the base goes, so a later bidirectional run copies the file back
        return {
          action: "prune_base",
          skipReason: "target_delete_not_propagated",
        };
      case "B7":
        return { action: "download_create" };
      case "B8":
      case "B9":
        return skip("source_delete_not_propagated");
      default:
        return { action: "prune_base" };
    }
  }
  // push
  if (row === "N3") {
    return skip("conflict_never_synced");
  }
  if (row === "B4") {
    return {
      action: "upload_overwrite",
      conflict: sourceWins(s, probe, "local", "source_wins"),
    };
  }
  switch (row) {
    case "N1":
      return { action: "upload_create" };
    case "N2":
      return skip("remote_only_in_push");
    case "B1":
      return { action: "noop" };
    case "B2":
      return { action: "upload_overwrite" };
    case "B3":
      return skip("remote_change_not_pulled");
    case "B6":
    case "B7":
      return skip("source_delete_not_propagated");
    case "B8":
      // A6: the base goes, so a later bidirectional run copies the file back
      return {
        action: "prune_base",
        skipReason: "target_delete_not_propagated",
      };
    case "B9":
      return { action: "upload_create" };
    default:
      return { action: "prune_base" };
  }
};

/** A18: what an approval of the shown numbers covers. A side that did not stop was not shown. */
export const approvalOf = (missing: MissingEvaluation): ApprovedMissing => ({
  remote: missing.remote.mostly ? missing.remote.missing : undefined,
  local: missing.local.mostly ? missing.local.missing : undefined,
});

/**
 * A5: is most of what was synced gone from one side? This needs no probe, so the engine asks
 * before it checks files one by one (A19).
 */
export const judgeMissing = (
  input: Pick<
    PlannerInput,
    "keys" | "skipped" | "baseRecordCount" | "approvedMissing"
  >
): { missing: MissingEvaluation; abort?: AbortReason } => {
  const { keys } = input;
  const localFiles = keys.filter((s) => s.local !== undefined).length;
  const remoteFiles = keys.filter((s) => s.remote !== undefined).length;
  // A5: base keys that survive the skip rules and are present on each side
  const withBase = keys.filter((s) => s.base !== undefined);
  const baseRemote = withBase.filter((s) => s.remote !== undefined).length;
  const baseLocal = withBase.filter((s) => s.local !== undefined).length;
  const n = input.baseRecordCount;
  // A16: base keys skipped for a case or Unicode-normalisation collision leave the A5 ratio on
  // both sides (they are already absent from the numerator), so many accented names on a
  // normalising filesystem cannot trip it.
  const collided = input.skipped.filter(
    (s) => s.reason === "case_conflict" && s.sources.includes("base")
  ).length;
  const nMostly = n - collided;
  const missingOn = (
    side: "remote" | "local",
    present: number
  ): MissingSide => ({
    missing: Math.max(0, nMostly - present),
    added: keys.filter((s) => s.base === undefined && s[side] !== undefined)
      .length,
    mostly: nMostly >= MOSTLY_MISSING_MIN_BASE && 2 * present < nMostly,
  });
  const missing: MissingEvaluation = {
    base: nMostly,
    remote: missingOn("remote", baseRemote),
    local: missingOn("local", baseLocal),
  };
  // A18: an approval covers what the user was shown. More missing files than that ask again.
  const stops = (side: "remote" | "local") =>
    missing[side].mostly &&
    !(missing[side].missing <= (input.approvedMissing?.[side] ?? -1));

  let abort: AbortReason | undefined;
  if (n > 0 && remoteFiles === 0) {
    abort = "remote_empty_with_history";
  } else if (n > 0 && localFiles === 0) {
    abort = "local_empty_with_history";
  } else if (stops("remote")) {
    abort = "remote_mostly_missing_with_history";
  } else if (stops("local")) {
    abort = "local_mostly_missing_with_history";
  }
  return { missing, abort };
};

export const plan: PlanFn = (input) => {
  const keys = [...input.keys].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  );
  const items: PlanItem[] = [];
  let probeFailures = 0;
  let localInconsistent = false;
  let remoteInconsistent = false;

  for (const s of keys) {
    const probe: ProbeResult | undefined = input.probes[s.key];
    const baseRow = rowOf(s);
    let decision: Decision;
    let eq: boolean | undefined;
    if (probe?.error !== undefined) {
      probeFailures++;
      decision = skip("probe_failed");
    } else if (probe?.remoteChanged) {
      decision = skip("remote_changed_during_sync");
    } else if (needsEquality(s) && probe?.equal === undefined) {
      // an equality probe is required for this row but did not run
      decision = skip("probe_failed");
    } else {
      if (probe?.localPresent) {
        localInconsistent = true;
      }
      if (probe?.remotePresent) {
        remoteInconsistent = true;
      }
      eq = needsEquality(s) ? probe!.equal : undefined;
      decision = decide(
        baseRow,
        eq,
        input.mode,
        input.conflictAction,
        s,
        probe
      );
    }
    const row: DecisionRow =
      baseRow === "N3" && eq === false
        ? "N4"
        : baseRow === "B4" && eq === false
          ? "B5"
          : baseRow;
    const action = decision.action;
    const item: PlanItem = {
      key: s.key,
      row,
      action,
      guardCounted: COUNTED.has(action),
      trashLocalFirst:
        action === "download_overwrite" &&
        (s.localState === "new" || s.localState === "changed"),
      expectLocal: s.local ?? null,
      expectRemote:
        s.remote === undefined
          ? null
          : probe?.clientMtimeMs !== undefined
            ? { ...s.remote, clientMtimeMs: probe.clientMtimeMs }
            : s.remote,
    };
    const group = GROUP_OF[action];
    if (group !== undefined) {
      item.group = group;
    }
    if (decision.skipReason !== undefined) {
      item.skipReason = decision.skipReason;
    }
    if (action === "adopt" && probe?.equalBy !== undefined) {
      item.equalBy = probe.equalBy;
    }
    if (decision.conflict !== undefined) {
      item.conflict = decision.conflict;
      if (decision.conflict.rule === "merged") {
        item.merge = true;
      }
    }
    items.push(item);
  }

  const m = items.filter((x) => x.guardCounted).length;
  const d = keys.length;
  const guard = evaluateGuard(
    input.protectModifyPercentage,
    m,
    d,
    input.allowGuardOverride,
    input.approvedChanges
  );
  const localFiles = keys.filter((s) => s.local !== undefined).length;
  const remoteFiles = keys.filter((s) => s.remote !== undefined).length;
  const judged = judgeMissing(input);
  let { abort } = judged;
  if (abort !== undefined) {
    // the reasons below need the probes, which did not run
  } else if (localInconsistent) {
    abort = "local_listing_inconsistent";
  } else if (remoteInconsistent) {
    abort = "remote_listing_inconsistent";
  } else if (probeFailures > MAX_PROBE_FAILURES) {
    abort = "too_many_failures";
  } else if (guard.tripped && !guard.overridden) {
    abort = "guard_tripped";
  }

  const res: ReturnType<PlanFn> = {
    schemaVersion: 1,
    mode: input.mode,
    firstSync: input.firstSync,
    conflictAction: input.conflictAction,
    items,
    skipped: [...input.skipped].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    ),
    guard,
    missing: judged.missing,
    stats: {
      localFiles,
      remoteFiles,
      baseRecords: keys.filter((s) => s.base !== undefined).length,
      unionKeys: d,
    },
  };
  if (abort !== undefined) {
    res.abort = abort;
  }
  return res;
};
