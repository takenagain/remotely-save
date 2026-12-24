/**
 * Pure-core unit tests (DESIGN.md 16.2): classification (T-CL-01, T-CL-02), probe selection
 * (T-PR-01), probe outcomes in the planner, the decision tables (T-PL-01, T-PL-03), conflict
 * resolver (T-PL-02), determinism (T-PL-04), property test (T-PL-05), guard (T-PL-06) and
 * sanity aborts (T-PL-07).
 *
 * The decision tables below are a transcription of DESIGN.md 6.2, 6.3 and 6.4 as amended by
 * docs/engine/AMENDMENTS-1.md: A8 (no global first-sync flag: rows N1 to N4 are the per-key
 * "first sync", rows B1 to B10 always use normal behaviour, bidirectional N4 always lets the remote
 * win), A6 (one-way modes prune the base on a skipped target-side deletion), A5 (mostly-missing
 * aborts) and A9 (ETag normalisation).
 */
import { strict as assert } from "assert";
import { classify } from "../../src/sync/classify";
import { approvalOf, plan } from "../../src/sync/plan";
import { selectProbes } from "../../src/sync/probe";
import type {
  BaseRecord,
  ConflictAction,
  ConflictInfo,
  DecisionRow,
  ExecGroup,
  KeyState,
  LocalFile,
  PlanAction,
  PlanItem,
  PlannerInput,
  PlanSkipReason,
  ProbeRequest,
  ProbeResult,
  RemoteFile,
  SkippedEntry,
  SkipRuleOutput,
  SyncMode,
  SyncPlan,
} from "../../src/sync/types";
import { Rng, T0 } from "./fakes";

// ---------------------------------------------------------------------------
// State builders
// ---------------------------------------------------------------------------

const BT = T0 - 100_000; // time of the base sync
const L_MTIME = BT + 50_000; // local edit
const R_CLIENT = BT + 60_000; // remote client mtime of the changed/new remote version
const R_LM = BT + 61_000; // remote server last-modified of that version

const ROWS: DecisionRow[] = ["N1", "N2", "N3", "N4", "B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "B10"];

type SideSpec = "absent" | "new" | "same" | "chg" | "del";

const ROW_SPEC: Record<DecisionRow, { base: boolean; l: SideSpec; r: SideSpec; eq?: boolean }> = {
  N1: { base: false, l: "new", r: "absent" },
  N2: { base: false, l: "absent", r: "new" },
  N3: { base: false, l: "new", r: "new", eq: true },
  N4: { base: false, l: "new", r: "new", eq: false },
  B1: { base: true, l: "same", r: "same" },
  B2: { base: true, l: "chg", r: "same" },
  B3: { base: true, l: "same", r: "chg" },
  B4: { base: true, l: "chg", r: "chg", eq: true },
  B5: { base: true, l: "chg", r: "chg", eq: false },
  B6: { base: true, l: "del", r: "same" },
  B7: { base: true, l: "del", r: "chg" },
  B8: { base: true, l: "same", r: "del" },
  B9: { base: true, l: "chg", r: "del" },
  B10: { base: true, l: "del", r: "del" },
};

const IDH = "a".repeat(64);

function baseRecord(key: string): BaseRecord {
  return {
    key,
    identityHash: IDH,
    local: { size: 10, mtimeMs: BT },
    remote: { token: '"b"', storedSize: 10, plainSize: 10, clientMtimeMs: BT },
    syncedAtMs: BT,
    via: "upload",
  };
}

const STATE_NAME: Record<SideSpec, KeyState["localState"]> = {
  absent: "absent",
  new: "new",
  same: "unchanged",
  chg: "changed",
  del: "deleted",
};

interface RowOpts {
  /** For N4/B5 in bidirectional normal mode: make the local side the newer one. */
  localNewer?: boolean;
  /** Remote plain size unknown: the RemoteFile has no plainSize. */
  plainUnknown?: boolean;
}

/** One key in the state of a decision-table row, plus the probe answer the planner needs. */
function rowState(
  row: DecisionRow,
  key: string,
  mode: SyncMode,
  o: RowOpts = {}
): { ks: KeyState; probe?: ProbeResult } {
  const spec = ROW_SPEC[row];
  const base = spec.base ? baseRecord(key) : undefined;
  let remote: RemoteFile | undefined;
  if (spec.r === "same") {
    remote = { key, token: '"b"', storedSize: 10, plainSize: 10, lastModifiedMs: BT };
  } else if (spec.r === "chg" || spec.r === "new") {
    const size = spec.r === "chg" ? 13 : 14;
    remote = {
      key,
      token: spec.r === "chg" ? '"c"' : '"n"',
      storedSize: size,
      plainSize: size,
      lastModifiedMs: R_LM,
    };
  }
  if (remote && o.plainUnknown) delete remote.plainSize;
  let local: LocalFile | undefined;
  if (spec.l === "same") local = { key, size: 10, mtimeMs: BT, ctimeMs: BT };
  else if (spec.l === "chg") local = { key, size: 12, mtimeMs: L_MTIME, ctimeMs: BT };
  else if (spec.l === "new") local = { key, size: 11, mtimeMs: L_MTIME, ctimeMs: L_MTIME };
  if (local && o.localNewer && (spec.l === "new" || spec.l === "chg")) local.mtimeMs = R_CLIENT + 30_000;
  // Equal contents have equal sizes.
  if (spec.eq === true && local && remote) local.size = remote.storedSize;

  let probe: ProbeResult | undefined;
  const bothPresent = local !== undefined && remote !== undefined;
  if (spec.eq !== undefined && bothPresent && remote) {
    // The client mtime is known after the probe's HEAD. It is given both in the probe result
    // and on the key state, so the test does not depend on where the planner reads it.
    remote.clientMtimeMs = R_CLIENT;
    probe = { key, equal: spec.eq, clientMtimeMs: R_CLIENT };
    if (spec.eq) probe.equalBy = "bytes";
  }
  if (mode === "bidirectional") {
    // A8: B rows always use normal behaviour, so B6/B8 always get an absence confirmation.
    if (row === "B6") probe = { key, localPresent: false };
    if (row === "B8") probe = { key, remotePresent: false };
  }
  return {
    ks: { key, local, remote, base, localState: STATE_NAME[spec.l], remoteState: STATE_NAME[spec.r] },
    probe,
  };
}

const FILLER = "zzz/filler.md";

function fillerState(): KeyState {
  return {
    key: FILLER,
    local: { key: FILLER, size: 10, mtimeMs: BT, ctimeMs: BT },
    remote: { key: FILLER, token: '"b"', storedSize: 10, plainSize: 10, lastModifiedMs: BT },
    base: baseRecord(FILLER),
    localState: "unchanged",
    remoteState: "unchanged",
  };
}

interface InputOpts {
  mode?: SyncMode;
  conflictAction?: ConflictAction;
  protectModifyPercentage?: number;
  allowGuardOverride?: boolean;
  approvedMissing?: { remote?: number; local?: number };
  skipped?: SkippedEntry[];
  baseRecordCount?: number;
}

function plannerInput(keys: KeyState[], probes: Record<string, ProbeResult>, o: InputOpts = {}): PlannerInput {
  // A8 drops the global first-sync flag. `firstSync: false` is passed only for type
  // compatibility while PlannerInput still declares it; behaviour must not depend on it.
  return {
    mode: o.mode ?? "bidirectional",
    firstSync: false,
    conflictAction: o.conflictAction ?? "keep_newer",
    protectModifyPercentage: o.protectModifyPercentage ?? 10,
    allowGuardOverride: o.allowGuardOverride ?? false,
    approvedMissing: o.approvedMissing,
    skipped: o.skipped ?? [],
    baseRecordCount: o.baseRecordCount ?? keys.filter((k) => k.base).length,
    keys,
    probes,
  } as PlannerInput;
}

/** A9: ETags are compared after stripping W/ and quotes, lower-cased. */
function normEtag(t: string | undefined): string | undefined {
  if (t === undefined) return undefined;
  let x = t.trim();
  if (x.startsWith("W/")) x = x.slice(2);
  if (x.length >= 2 && x.startsWith('"') && x.endsWith('"')) x = x.slice(1, -1);
  return x.toLowerCase();
}

function itemOf(p: SyncPlan, key: string): PlanItem {
  const it = p.items.find((i) => i.key === key);
  assert.ok(it, `plan has an item for ${key}: ${JSON.stringify(p.items.map((i) => i.key))}`);
  return it;
}

const GROUP: Record<PlanAction, ExecGroup | undefined> = {
  noop: undefined,
  skip: undefined,
  adopt: "G0",
  prune_base: "G0",
  upload_create: "G1",
  upload_overwrite: "G1",
  download_create: "G2",
  download_overwrite: "G2",
  delete_remote: "G3",
  delete_local: "G4",
};

const COUNTED = new Set<PlanAction>(["upload_overwrite", "download_overwrite", "delete_remote", "delete_local"]);

// ---------------------------------------------------------------------------
// Decision tables (transcription of DESIGN.md 6.2 to 6.4, amended by A6 and A8)
// ---------------------------------------------------------------------------

interface Exp {
  action: PlanAction;
  counted: boolean;
  trash?: boolean;
  skip?: PlanSkipReason;
  /** A6: a skipped target-side deletion that prunes the base. */
  prunesBase?: boolean;
  conflict?: { winner: "local" | "remote"; rule?: ConflictInfo["rule"] };
}

const NOOP: Exp = { action: "noop", counted: false };
const ADOPT: Exp = { action: "adopt", counted: false };
const PRUNE: Exp = { action: "prune_base", counted: false };
const UP_C: Exp = { action: "upload_create", counted: false };
const UP_O: Exp = { action: "upload_overwrite", counted: true };
const DN_C: Exp = { action: "download_create", counted: false };
const DN_O: Exp = { action: "download_overwrite", counted: true };
const RM_R: Exp = { action: "delete_remote", counted: true };
const RM_L: Exp = { action: "delete_local", counted: true };
const skip = (reason: PlanSkipReason): Exp => ({ action: "skip", counted: false, skip: reason });
const SKIP_TARGET_DELETE_PRUNE: Exp = {
  action: "skip",
  counted: false,
  skip: "target_delete_not_propagated",
  prunesBase: true,
};
// A8: bidirectional N4 always lets the remote win, the local loser goes to the trash.
// SPEC-AMBIGUITY: the ConflictInfo rule name for this case after A8 ("first_sync_remote" in
// DESIGN.md 7) is not restated by the amendment; only the winner is asserted.
const DN_O_TRASH_NO_BASE: Exp = {
  action: "download_overwrite",
  counted: true,
  trash: true,
  conflict: { winner: "remote" },
};
const DN_O_TRASH_SOURCE: Exp = {
  action: "download_overwrite",
  counted: true,
  trash: true,
  conflict: { winner: "remote", rule: "source_wins" },
};
const RESOLVE_LOCAL: Exp = {
  action: "upload_overwrite",
  counted: true,
  trash: false,
  conflict: { winner: "local", rule: "newer" },
};
const RESOLVE_REMOTE: Exp = {
  action: "download_overwrite",
  counted: true,
  trash: true,
  conflict: { winner: "remote", rule: "newer" },
};
const RESOLVE = "resolve" as const;

type TableEntry = Exp | typeof RESOLVE;

const BIDIRECTIONAL: Record<DecisionRow, TableEntry> = {
  N1: UP_C,
  N2: DN_C,
  N3: ADOPT,
  N4: DN_O_TRASH_NO_BASE,
  B1: NOOP,
  B2: UP_O,
  B3: DN_O,
  B4: ADOPT,
  B5: RESOLVE,
  B6: RM_R,
  B7: DN_C,
  B8: RM_L,
  B9: UP_C,
  B10: PRUNE,
};

const PULL: Record<DecisionRow, TableEntry> = {
  N1: skip("local_only_in_pull"),
  N2: DN_C,
  N3: ADOPT,
  N4: DN_O_TRASH_SOURCE,
  B1: NOOP,
  B2: skip("local_change_not_pushed"),
  B3: DN_O,
  B4: ADOPT,
  B5: DN_O_TRASH_SOURCE,
  B6: SKIP_TARGET_DELETE_PRUNE,
  B7: DN_C,
  B8: skip("source_delete_not_propagated"),
  B9: skip("source_delete_not_propagated"),
  B10: PRUNE,
};

const PUSH: Record<DecisionRow, TableEntry> = {
  N1: UP_C,
  N2: skip("remote_only_in_push"),
  N3: ADOPT,
  N4: skip("conflict_never_synced"),
  B1: NOOP,
  B2: UP_O,
  B3: skip("remote_change_not_pulled"),
  B4: ADOPT,
  B5: { action: "upload_overwrite", counted: true, conflict: { winner: "local", rule: "source_wins" } },
  B6: skip("source_delete_not_propagated"),
  B7: skip("source_delete_not_propagated"),
  B8: SKIP_TARGET_DELETE_PRUNE,
  B9: UP_C,
  B10: PRUNE,
};

const TABLES: Record<SyncMode, Record<DecisionRow, TableEntry>> = {
  bidirectional: BIDIRECTIONAL,
  pull: PULL,
  push: PUSH,
};

function checkItem(it: PlanItem, ks: KeyState, exp: Exp, label: string): void {
  if (exp.prunesBase) {
    // SPEC-AMBIGUITY: A6 says the skipped target-side deletion "prunes that key's base record",
    // but not whether the plan item is a skip (executor prunes) or a prune_base item. Both are
    // accepted here; the scenario tests check that the base is really gone after the run.
    assert.ok(
      it.action === "prune_base" || (it.action === "skip" && it.skipReason === exp.skip),
      `${label}: A6 prune of a skipped target deletion, got ${it.action}/${it.skipReason}`
    );
    assert.equal(it.guardCounted, false, `${label}: guardCounted`);
    assert.equal(it.trashLocalFirst, false, `${label}: trashLocalFirst`);
    assert.equal(it.group, GROUP[it.action], `${label}: execution group`);
    return;
  }
  assert.equal(it.action, exp.action, `${label}: action`);
  assert.equal(it.guardCounted, exp.counted, `${label}: guardCounted`);
  assert.equal(it.guardCounted, COUNTED.has(it.action), `${label}: counted flag matches the counted set`);
  assert.equal(it.trashLocalFirst, exp.trash ?? false, `${label}: trashLocalFirst`);
  // T-PL-03: trashLocalFirst iff dn! and the local state is new or changed.
  const shouldTrash =
    it.action === "download_overwrite" && (ks.localState === "new" || ks.localState === "changed");
  assert.equal(it.trashLocalFirst, shouldTrash, `${label}: trashLocalFirst rule (T-PL-03)`);
  if (exp.skip) assert.equal(it.skipReason, exp.skip, `${label}: skip reason`);
  if (it.action !== "skip") assert.equal(it.skipReason, undefined, `${label}: no skip reason on a non-skip`);
  assert.equal(it.group, GROUP[it.action], `${label}: execution group`);
  if (exp.conflict) {
    assert.ok(it.conflict, `${label}: conflict reported (C5)`);
    assert.equal(it.conflict.winner, exp.conflict.winner, `${label}: conflict winner`);
    if (exp.conflict.rule) assert.equal(it.conflict.rule, exp.conflict.rule, `${label}: conflict rule`);
    assert.equal(it.conflict.key, ks.key, `${label}: conflict key`);
  }
  if (it.action !== "noop" && it.action !== "skip") {
    if (ks.local) {
      assert.ok(it.expectLocal, `${label}: expectLocal carries the listed local snapshot`);
      assert.equal(it.expectLocal.size, ks.local.size, `${label}: expectLocal.size`);
      assert.equal(it.expectLocal.mtimeMs, ks.local.mtimeMs, `${label}: expectLocal.mtimeMs`);
    } else {
      assert.equal(it.expectLocal, null, `${label}: expectLocal null when the local side is absent`);
    }
    if (ks.remote) {
      assert.ok(it.expectRemote, `${label}: expectRemote carries the listed remote snapshot`);
      assert.equal(normEtag(it.expectRemote.token), normEtag(ks.remote.token), `${label}: expectRemote.token`);
    } else {
      assert.equal(it.expectRemote, null, `${label}: expectRemote null when the remote side is absent`);
    }
  }
}

describe("sync/planner: decision tables (T-PL-01, T-PL-03, A6, A8)", () => {
  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    describe(mode, () => {
      for (const row of ROWS) {
        const exp = TABLES[mode][row];
        const variants: { name: string; opts: RowOpts; exp: Exp }[] =
          exp === RESOLVE
            ? [
                { name: "local newer wins", opts: { localNewer: true }, exp: RESOLVE_LOCAL },
                { name: "remote newer wins", opts: {}, exp: RESOLVE_REMOTE },
              ]
            : [
                { name: "", opts: {}, exp },
                // The outcome of non-resolver rows must not depend on which side is newer.
                ...(ROW_SPEC[row].l === "new" || ROW_SPEC[row].l === "chg"
                  ? [{ name: "local newer", opts: { localNewer: true }, exp }]
                  : []),
              ];
        for (const v of variants) {
          const label = `${row}${v.name ? ` (${v.name})` : ""} gives ${v.exp.action}${v.exp.skip ? `:${v.exp.skip}` : ""}`;
          it(label, () => {
            const key = `row/${row}.md`;
            const { ks, probe } = rowState(row, key, mode, v.opts);
            const probes: Record<string, ProbeResult> = {};
            if (probe) probes[key] = probe;
            for (const conflictAction of ["keep_newer", "keep_larger"] as ConflictAction[]) {
              if (exp === RESOLVE && conflictAction === "keep_larger") continue;
              const p = plan(plannerInput([fillerState(), ks], probes, { mode, conflictAction }));
              assert.equal(p.abort, undefined, `no abort: ${p.abort}`);
              assert.equal(p.mode, mode);
              assert.equal(p.items.length, 2, "exactly one item per non-skipped key");
              assert.deepEqual(
                p.items.map((i) => i.key),
                [key, FILLER].sort(),
                "items sorted by key"
              );
              const it = itemOf(p, key);
              assert.equal(it.row, row, "row");
              checkItem(it, ks, v.exp, `${mode}/${row}/${conflictAction}`);
              const filler = itemOf(p, FILLER);
              assert.equal(filler.action, "noop");
              assert.equal(filler.row, "B1");
            }
          });
        }
      }
    });
  }

  it("one-way modes ignore conflictAction (M5.3)", () => {
    for (const mode of ["pull", "push"] as SyncMode[]) {
      for (const conflictAction of ["keep_newer", "keep_larger"] as ConflictAction[]) {
        for (const localNewer of [false, true]) {
          const { ks, probe } = rowState("B5", "c.md", mode, { localNewer });
          const p = plan(
            plannerInput([fillerState(), ks], { "c.md": probe as ProbeResult }, { mode, conflictAction })
          );
          const it = itemOf(p, "c.md");
          assert.equal(it.action, mode === "pull" ? "download_overwrite" : "upload_overwrite");
          assert.equal(it.conflict?.rule, "source_wins");
        }
      }
    }
  });

  it("A8: a base record makes the key normal-mode whatever the other keys are", () => {
    // A mix of keys with and without base: B rows behave normally (deletions allowed), N rows
    // follow the no-base rules (remote wins on difference, no deletion possible).
    const keys: KeyState[] = [fillerState()];
    const probes: Record<string, ProbeResult> = {};
    for (const row of ["N1", "N2", "N3", "N4", "B5", "B6", "B8"] as DecisionRow[]) {
      const { ks, probe } = rowState(row, `mix/${row}.md`, "bidirectional", { localNewer: true });
      keys.push(ks);
      if (probe) probes[ks.key] = probe;
    }
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100 }));
    assert.equal(itemOf(p, "mix/N4.md").action, "download_overwrite", "N4: remote wins although local is newer");
    assert.equal(itemOf(p, "mix/N4.md").trashLocalFirst, true);
    assert.equal(itemOf(p, "mix/B5.md").action, "upload_overwrite", "B5: resolver, local newer wins");
    assert.equal(itemOf(p, "mix/B6.md").action, "delete_remote");
    assert.equal(itemOf(p, "mix/B8.md").action, "delete_local");
  });
});

// ---------------------------------------------------------------------------
// Probe outcomes in the planner (T-PR-03, T-PR-04, T-PR-05 at plan level)
// ---------------------------------------------------------------------------

describe("sync/planner: probe outcomes", () => {
  it("a probe error skips the key with probe_failed, not counted", () => {
    for (const row of ["N3", "N4", "B4", "B5"] as DecisionRow[]) {
      const { ks } = rowState(row, "p.md", "bidirectional");
      const p = plan(
        plannerInput([fillerState(), ks], {
          "p.md": { key: "p.md", error: { kind: "network", message: "HEAD timed out" } },
        })
      );
      const it = itemOf(p, "p.md");
      assert.equal(it.action, "skip", row);
      assert.equal(it.skipReason, "probe_failed", row);
      assert.equal(it.guardCounted, false);
    }
  });

  it("a HEAD token mismatch skips the key with remote_changed_during_sync", () => {
    const { ks } = rowState("B5", "p.md", "bidirectional");
    const p = plan(plannerInput([fillerState(), ks], { "p.md": { key: "p.md", remoteChanged: true } }));
    const it = itemOf(p, "p.md");
    assert.equal(it.action, "skip");
    assert.equal(it.skipReason, "remote_changed_during_sync");
  });

  it("an absence contradiction aborts: local_listing_inconsistent (B6)", () => {
    const { ks } = rowState("B6", "gone.md", "bidirectional");
    const p = plan(plannerInput([fillerState(), ks], { "gone.md": { key: "gone.md", localPresent: true } }));
    assert.equal(p.abort, "local_listing_inconsistent");
  });

  it("an absence contradiction aborts: remote_listing_inconsistent (B8)", () => {
    const { ks } = rowState("B8", "gone.md", "bidirectional");
    const p = plan(plannerInput([fillerState(), ks], { "gone.md": { key: "gone.md", remotePresent: true } }));
    assert.equal(p.abort, "remote_listing_inconsistent");
  });

  it("an equal probe adopts and keeps equalBy", () => {
    const { ks } = rowState("N3", "e.md", "bidirectional");
    const p = plan(
      plannerInput([fillerState(), ks], {
        "e.md": { key: "e.md", equal: true, equalBy: "quick_client_mtime", clientMtimeMs: R_CLIENT },
      })
    );
    const it = itemOf(p, "e.md");
    assert.equal(it.action, "adopt");
    assert.equal(it.equalBy, "quick_client_mtime");
  });
});

// ---------------------------------------------------------------------------
// Conflict resolver (T-PL-02)
// ---------------------------------------------------------------------------

describe("sync/planner: conflict resolver (T-PL-02)", () => {
  interface Case {
    name: string;
    action: ConflictAction;
    tL: number;
    /** Client mtime; undefined = metadata missing. */
    tR?: number;
    lm?: number;
    lSize: number;
    rPlain?: number;
    winner: "local" | "remote";
    rule?: ConflictInfo["rule"];
  }
  const t = BT + 70_000;
  const cases: Case[] = [
    { name: "keep_newer: local newer", action: "keep_newer", tL: t + 1, tR: t, lSize: 5, rPlain: 50, winner: "local", rule: "newer" },
    { name: "keep_newer: remote newer", action: "keep_newer", tL: t, tR: t + 1, lSize: 50, rPlain: 5, winner: "remote", rule: "newer" },
    // SPEC-AMBIGUITY: the rule name of a size tie-break under keep_newer ("larger" or "newer")
    // is not fixed by DESIGN.md 7; only the winner is asserted.
    { name: "keep_newer: time tie, local larger", action: "keep_newer", tL: t, tR: t, lSize: 51, rPlain: 50, winner: "local" },
    { name: "keep_newer: time tie, remote larger", action: "keep_newer", tL: t, tR: t, lSize: 49, rPlain: 50, winner: "remote" },
    { name: "keep_newer: double tie goes to remote", action: "keep_newer", tL: t, tR: t, lSize: 50, rPlain: 50, winner: "remote", rule: "tie_remote" },
    { name: "keep_newer: time tie, remote size unknown goes to remote", action: "keep_newer", tL: t, tR: t, lSize: 500, winner: "remote", rule: "tie_remote" },
    { name: "keep_newer: missing client mtime falls back to last-modified (local newer)", action: "keep_newer", tL: t + 5_000, lm: t, lSize: 5, rPlain: 5, winner: "local", rule: "newer" },
    { name: "keep_newer: missing client mtime falls back to last-modified (remote newer)", action: "keep_newer", tL: t - 5_000, lm: t, lSize: 5, rPlain: 5, winner: "remote", rule: "newer" },
    { name: "keep_larger: local larger", action: "keep_larger", tL: t - 9_000, tR: t, lSize: 60, rPlain: 50, winner: "local", rule: "larger" },
    { name: "keep_larger: remote larger", action: "keep_larger", tL: t + 9_000, tR: t, lSize: 40, rPlain: 50, winner: "remote", rule: "larger" },
    // SPEC-AMBIGUITY: rule name of a time tie-break under keep_larger is not fixed; winner only.
    { name: "keep_larger: size tie, local newer", action: "keep_larger", tL: t + 1, tR: t, lSize: 50, rPlain: 50, winner: "local" },
    { name: "keep_larger: size tie, remote newer", action: "keep_larger", tL: t, tR: t + 1, lSize: 50, rPlain: 50, winner: "remote" },
    { name: "keep_larger: double tie goes to remote", action: "keep_larger", tL: t, tR: t, lSize: 50, rPlain: 50, winner: "remote", rule: "tie_remote" },
    { name: "keep_larger: unknown plain size behaves as keep_newer (local newer, smaller stored)", action: "keep_larger", tL: t + 1, tR: t, lSize: 1, winner: "local" },
    { name: "keep_larger: unknown plain size behaves as keep_newer (remote newer)", action: "keep_larger", tL: t, tR: t + 1, lSize: 5000, winner: "remote" },
  ];

  for (const c of cases) {
    // A8: bidirectional N4 no longer goes to the resolver (remote wins); B5 does.
    for (const row of ["B5"] as DecisionRow[]) {
      it(`${row}: ${c.name}`, () => {
        const key = "conflict.md";
        const base = row === "B5" ? baseRecord(key) : undefined;
        const remote: RemoteFile = {
          key,
          token: '"c"',
          storedSize: c.rPlain === undefined ? 1000 : c.rPlain,
          lastModifiedMs: c.lm ?? t - 3_600_000,
        };
        if (c.rPlain !== undefined) remote.plainSize = c.rPlain;
        if (c.tR !== undefined) remote.clientMtimeMs = c.tR;
        const local: LocalFile = { key, size: c.lSize, mtimeMs: c.tL, ctimeMs: c.tL };
        const ks: KeyState = {
          key,
          local,
          remote,
          base,
          localState: base ? "changed" : "new",
          remoteState: base ? "changed" : "new",
        };
        const probe: ProbeResult = { key, equal: false };
        if (c.tR !== undefined) probe.clientMtimeMs = c.tR;
        const p = plan(plannerInput([fillerState(), ks], { [key]: probe }, { conflictAction: c.action }));
        const it = itemOf(p, key);
        assert.ok(it.conflict, "conflict reported");
        assert.equal(it.conflict.winner, c.winner, "winner");
        if (c.rule) assert.equal(it.conflict.rule, c.rule, "rule");
        assert.equal(it.action, c.winner === "local" ? "upload_overwrite" : "download_overwrite");
        assert.equal(it.trashLocalFirst, c.winner === "remote", "local loser goes to the trash");
        assert.equal(it.guardCounted, true);
        assert.equal(it.conflict.localMtimeMs, c.tL);
        assert.equal(it.conflict.remoteMtimeMs, c.tR ?? (c.lm as number));
        assert.equal(it.conflict.localSize, c.lSize);
        if (c.rPlain !== undefined) assert.equal(it.conflict.remoteSize, c.rPlain);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Determinism (T-PL-04) and property test (T-PL-05)
// ---------------------------------------------------------------------------

function randomKeys(rng: Rng, n: number, mode: SyncMode, prefix = "k") {
  const keys: KeyState[] = [fillerState()];
  const probes: Record<string, ProbeResult> = {};
  for (let i = 0; i < n; i++) {
    const row = rng.pick(ROWS);
    const key = `${prefix}${String(i).padStart(5, "0")}/${row}.md`;
    const { ks, probe } = rowState(row, key, mode, {
      localNewer: rng.chance(0.5),
      plainUnknown: rng.chance(0.2),
    });
    // Vary only sides that are not "unchanged", and keep equal contents at equal sizes.
    if (ks.local && (ks.localState === "new" || ks.localState === "changed") && ROW_SPEC[row].eq === undefined) {
      ks.local.mtimeMs += rng.int(0, 5) * 1000;
      ks.local.size += rng.int(0, 3);
    }
    keys.push(ks);
    if (probe) probes[key] = probe;
  }
  return { keys, probes };
}

describe("sync/planner: determinism (T-PL-04)", () => {
  it("the same input in 20 shuffled orders gives a deep-equal plan sorted by key", () => {
    const rng = new Rng(4);
    for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
      for (const conflictAction of ["keep_newer", "keep_larger"] as ConflictAction[]) {
        const { keys, probes } = randomKeys(rng, 60, mode);
        const skipped = [
          { key: ".DS_Store", reason: "junk" as const, sources: ["local" as const], pruneBase: true },
          { key: ".trash/x.md", reason: "hidden" as const, sources: ["remote" as const], pruneBase: true },
          { key: "Folder/", reason: "folder_marker" as const, sources: ["remote_marker" as const], pruneBase: true },
        ];
        const ref = plan(plannerInput(keys, probes, { mode, conflictAction, protectModifyPercentage: 100, skipped }));
        const sortedKeys = ref.items.map((i) => i.key);
        assert.deepEqual(sortedKeys, [...sortedKeys].sort(), "items sorted by key");
        for (let i = 0; i < 20; i++) {
          const shuffledProbes: Record<string, ProbeResult> = {};
          for (const k of rng.shuffle(Object.keys(probes))) shuffledProbes[k] = probes[k];
          const p = plan(
            plannerInput(rng.shuffle(keys), shuffledProbes, {
              mode,
              conflictAction,
              protectModifyPercentage: 100,
              skipped: rng.shuffle(skipped),
            })
          );
          assert.deepStrictEqual(p, ref);
        }
      }
    }
  });
});

describe("sync/planner: property test (T-PL-05)", () => {
  it("10,000 random key states keep S1.1, one-way and first-sync discipline", () => {
    const rng = new Rng(Number(process.env.PL05_SEED ?? 5));
    let total = 0;
    let batch = 0;
    while (total < 10_000) {
      const mode = rng.pick(["bidirectional", "pull", "push"] as SyncMode[]);
      const conflictAction = rng.pick(["keep_newer", "keep_larger"] as ConflictAction[]);
      const { keys, probes } = randomKeys(rng, 50, mode, `b${batch}-`);
      total += 50;
      batch++;
      const p = plan(plannerInput(keys, probes, { mode, conflictAction, protectModifyPercentage: 100 }));
      const label = `batch ${batch} (${mode}, ${conflictAction}, seed ${rng.seed})`;
      // A5 can legitimately trip on random input: check its arithmetic, then skip the batch.
      const withBase = keys.filter((k) => k.base);
      const localShare = withBase.filter((k) => k.local).length / withBase.length;
      const remoteShare = withBase.filter((k) => k.remote).length / withBase.length;
      const big = withBase.length >= 20;
      if (big && remoteShare < 0.5) {
        assert.equal(p.abort, "remote_mostly_missing_with_history", label);
        continue;
      }
      if (big && localShare < 0.5) {
        assert.equal(p.abort, "local_mostly_missing_with_history", label);
        continue;
      }
      assert.equal(p.abort, undefined, label);
      assert.equal(p.items.length, keys.length, `${label}: one item per key`);
      const byKey = new Map(keys.map((k) => [k.key, k]));
      for (const it of p.items) {
        const ks = byKey.get(it.key) as KeyState;
        assert.equal(it.guardCounted, COUNTED.has(it.action), `${label}: counted flag of ${it.key}`);
        if (it.action === "delete_remote") {
          // S1.1: base exists, other side absent, this side unchanged since base.
          assert.ok(ks.base, `${label}: rm-R ${it.key} has a base`);
          assert.equal(ks.local, undefined, `${label}: rm-R ${it.key} local absent`);
          assert.equal(ks.remote?.token, ks.base.remote.token, `${label}: rm-R ${it.key} remote unchanged`);
        }
        if (it.action === "delete_local") {
          assert.ok(ks.base, `${label}: rm-L ${it.key} has a base`);
          assert.equal(ks.remote, undefined, `${label}: rm-L ${it.key} remote absent`);
          assert.equal(ks.local?.size, ks.base.local.size, `${label}: rm-L ${it.key} local size unchanged`);
          assert.equal(ks.local?.mtimeMs, ks.base.local.mtimeMs, `${label}: rm-L ${it.key} local mtime unchanged`);
        }
        if (mode === "pull") {
          assert.ok(!/^upload_|^delete_/.test(it.action), `${label}: pull plans ${it.action} for ${it.key}`);
        }
        if (mode === "push") {
          assert.ok(!/^download_|^delete_/.test(it.action), `${label}: push plans ${it.action} for ${it.key}`);
        }
        if (!ks.base) {
          // A8 / S2.3 per key: a key without base record is never deleted.
          assert.ok(!/^delete_/.test(it.action), `${label}: no-base key ${it.key} planned ${it.action}`);
        }
        if (mode === "bidirectional" && ks.localState === "new" && ks.remoteState === "new") {
          // A8: no base and both present: never upload over the remote.
          assert.notEqual(it.action, "upload_overwrite", `${label}: N3/N4 ${it.key} must not overwrite the remote`);
        }
        const shouldTrash =
          it.action === "download_overwrite" && (ks.localState === "new" || ks.localState === "changed");
        assert.equal(it.trashLocalFirst, shouldTrash, `${label}: trashLocalFirst of ${it.key}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Guard (T-PL-06)
// ---------------------------------------------------------------------------

/** m keys in row B2 (up!, counted) plus (d - m) keys in row B1 (noop). */
function guardInput(m: number, d: number, p: number, allowGuardOverride = false, creations = false): PlannerInput {
  const keys: KeyState[] = [];
  for (let i = 0; i < d; i++) {
    const key = `g/${String(i).padStart(5, "0")}.md`;
    const row: DecisionRow = i < m ? (creations ? "N1" : "B2") : "B1";
    keys.push(rowState(row, key, "bidirectional").ks);
  }
  return plannerInput(keys, {}, { protectModifyPercentage: p, allowGuardOverride });
}

describe("sync/planner: mass-change guard (T-PL-06)", () => {
  it("p = 100 never trips", () => {
    const p = plan(guardInput(50, 50, 100));
    assert.equal(p.guard.tripped, false);
    assert.equal(p.abort, undefined);
    assert.equal(p.guard.m, 50);
    assert.equal(p.guard.d, 50);
    assert.equal(p.guard.p, 100);
    assert.equal(p.guard.percent, 100);
  });

  it("p = 0 trips at M = 1 and not at M = 0", () => {
    const p1 = plan(guardInput(1, 50, 0));
    assert.equal(p1.guard.tripped, true);
    assert.equal(p1.abort, "guard_tripped");
    assert.equal(p1.guard.m, 1);
    const p0 = plan(guardInput(0, 50, 0));
    assert.equal(p0.guard.tripped, false);
    assert.equal(p0.abort, undefined);
  });

  it("small-vault floor: M = 9 with D = 10 does not trip at p = 10", () => {
    const p = plan(guardInput(9, 10, 10));
    assert.equal(p.guard.tripped, false);
    assert.equal(p.abort, undefined);
    assert.equal(p.guard.percent, 90);
  });

  it("D = 5 never trips at p > 0 (M cannot reach 10)", () => {
    const p = plan(guardInput(5, 5, 1));
    assert.equal(p.guard.tripped, false);
  });

  it("boundary 100*M == p*D trips; one more key in D does not", () => {
    const at = plan(guardInput(10, 100, 10));
    assert.equal(at.guard.tripped, true);
    assert.equal(at.abort, "guard_tripped");
    assert.equal(at.guard.percent, 10);
    const below = plan(guardInput(10, 101, 10));
    assert.equal(below.guard.tripped, false);
    assert.equal(below.abort, undefined);
  });

  it("D = 40, p = 10 trips at M = 10 (25%), not at M = 9", () => {
    assert.equal(plan(guardInput(10, 40, 10)).guard.tripped, true);
    assert.equal(plan(guardInput(9, 40, 10)).guard.tripped, false);
  });

  it("D counts each key once across local, remote and base", () => {
    const p = plan(guardInput(0, 100, 10));
    assert.equal(p.guard.d, 100);
    assert.equal(p.stats.unionKeys, 100);
    assert.equal(p.stats.localFiles, 100);
    assert.equal(p.stats.remoteFiles, 100);
    assert.equal(p.stats.baseRecords, 100);
  });

  it("D includes one-side keys and base-only keys once each", () => {
    const keys: KeyState[] = [fillerState()];
    const probes: Record<string, ProbeResult> = {};
    for (const row of ROWS) {
      const { ks, probe } = rowState(row, `u/${row}.md`, "bidirectional");
      keys.push(ks);
      if (probe) probes[ks.key] = probe;
    }
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100 }));
    assert.equal(p.guard.d, keys.length);
  });

  it("creations are not counted", () => {
    const p = plan(guardInput(60, 60, 10, false, true));
    assert.equal(p.guard.m, 0);
    assert.equal(p.guard.tripped, false);
    assert.equal(p.abort, undefined);
  });

  it("every counted action feeds M: up!, dn!, rm-R, rm-L", () => {
    const keys: KeyState[] = [];
    const probes: Record<string, ProbeResult> = {};
    let i = 0;
    for (const row of ["B2", "B3", "B6", "B8"] as DecisionRow[]) {
      for (let j = 0; j < 5; j++) {
        const { ks, probe } = rowState(row, `c/${row}-${i++}.md`, "bidirectional");
        keys.push(ks);
        if (probe) probes[ks.key] = probe;
      }
    }
    for (let j = 0; j < 180; j++) keys.push(rowState("B1", `c/b1-${j}.md`, "bidirectional").ks);
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 10 }));
    assert.equal(p.guard.m, 20);
    assert.equal(p.guard.d, 200);
    assert.equal(p.guard.tripped, true, "100*20 >= 10*200");
    assert.equal(p.abort, "guard_tripped");
  });

  it("the override skips the guard only", () => {
    const p = plan(guardInput(50, 50, 10, true));
    assert.equal(p.abort, undefined);
    assert.equal(p.guard.overridden, true);
    assert.equal(p.guard.m, 50);
    assert.equal(p.items.filter((i) => i.action === "upload_overwrite").length, 50);
  });
});

// ---------------------------------------------------------------------------
// Sanity aborts (T-PL-07, S3.3, A5)
// ---------------------------------------------------------------------------

/** n keys with base records; `present` of them still on the given side, the rest deleted there. */
function mostlyMissing(side: "remote" | "local", n: number, present: number, mode: SyncMode) {
  const keys: KeyState[] = [];
  const probes: Record<string, ProbeResult> = {};
  for (let i = 0; i < n; i++) {
    const row: DecisionRow = i < present ? "B1" : side === "remote" ? "B8" : "B6";
    const { ks, probe } = rowState(row, `m/${String(i).padStart(3, "0")}.md`, mode);
    keys.push(ks);
    if (probe) probes[ks.key] = probe;
  }
  return { keys, probes };
}

describe("sync/planner: sanity aborts (T-PL-07, S3.3, A5)", () => {
  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    it(`${mode}: empty remote with history aborts, override or not`, () => {
      for (const allowGuardOverride of [false, true]) {
        const keys = [
          rowState("B8", "a.md", mode).ks,
          rowState("B9", "b.md", mode).ks,
          rowState("N1", "c.md", mode).ks,
        ];
        const probes = { "a.md": { key: "a.md", remotePresent: false } };
        const p = plan(plannerInput(keys, probes, { mode, allowGuardOverride, protectModifyPercentage: 100 }));
        assert.equal(p.abort, "remote_empty_with_history");
      }
    });

    it(`${mode}: empty local with history aborts, override or not`, () => {
      for (const allowGuardOverride of [false, true]) {
        const keys = [
          rowState("B6", "a.md", mode).ks,
          rowState("B7", "b.md", mode).ks,
          rowState("N2", "c.md", mode).ks,
        ];
        const probes = { "a.md": { key: "a.md", localPresent: false } };
        const p = plan(plannerInput(keys, probes, { mode, allowGuardOverride, protectModifyPercentage: 100 }));
        assert.equal(p.abort, "local_empty_with_history");
      }
    });

    for (const side of ["remote", "local"] as const) {
      it(`${mode}: A5 fewer than 50% of 20+ base keys present on the ${side} side aborts, override or not`, () => {
        for (const allowGuardOverride of [false, true]) {
          const { keys, probes } = mostlyMissing(side, 20, 9, mode);
          const p = plan(plannerInput(keys, probes, { mode, allowGuardOverride, protectModifyPercentage: 100 }));
          assert.equal(p.abort, `${side}_mostly_missing_with_history`, `${side} 9/20`);
        }
      });

      it(`${mode}: A5 exactly 50% present on the ${side} side does not abort`, () => {
        const { keys, probes } = mostlyMissing(side, 20, 10, mode);
        const p = plan(plannerInput(keys, probes, { mode, protectModifyPercentage: 100 }));
        assert.equal(p.abort, undefined, `${side} 10/20`);
      });

      it(`${mode}: A5 applies only from 20 base records (19 records, 1 present: no abort)`, () => {
        const { keys, probes } = mostlyMissing(side, 19, 1, mode);
        const p = plan(plannerInput(keys, probes, { mode, protectModifyPercentage: 100 }));
        assert.equal(p.abort, undefined, `${side} 1/19`);
      });
    }
  }

  for (const side of ["remote", "local"] as const) {
    const other = side === "remote" ? "local" : "remote";
    const approve = (n: number) => ({ remote: 0, local: 0, [side]: n });

    it(`A18 the evaluation says how much is missing and new on the ${side} side`, () => {
      const { keys, probes } = mostlyMissing(side, 30, 10, "bidirectional");
      for (let i = 0; i < 7; i++) keys.push(rowState(side === "remote" ? "N2" : "N1", `new/${i}.md`, "bidirectional").ks);
      const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100 }));
      assert.equal(p.missing.base, 30);
      assert.deepEqual(p.missing[side], { missing: 20, added: 7, mostly: true });
      assert.deepEqual(p.missing[other], { missing: 0, added: 0, mostly: false });
    });

    it(`A18 an approval of the shown number lets the ${side} side pass, a smaller one does not`, () => {
      const { keys, probes } = mostlyMissing(side, 30, 10, "bidirectional");
      const run = (n: number) => plan(plannerInput(keys, probes, { protectModifyPercentage: 100, approvedMissing: approve(n) }));
      assert.equal(run(20).abort, undefined);
      assert.equal(run(25).abort, undefined, "fewer missing than approved");
      assert.equal(run(19).abort, `${side}_mostly_missing_with_history`, "more missing than approved");
      const deletion = side === "remote" ? "delete_local" : "delete_remote";
      assert.equal(run(20).items.filter((x) => x.action === deletion).length, 20);
    });

    it(`A18 an approval for the ${other} side does not cover the ${side} side`, () => {
      const { keys, probes } = mostlyMissing(side, 30, 10, "bidirectional");
      const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100, approvedMissing: { remote: 0, local: 0, [other]: 30 } }));
      assert.equal(p.abort, `${side}_mostly_missing_with_history`);
    });

    it(`A18 the approval does not switch off the mass-change guard (${side})`, () => {
      const { keys, probes } = mostlyMissing(side, 30, 10, "bidirectional");
      const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 10, approvedMissing: approve(20) }));
      assert.equal(p.abort, "guard_tripped");
    });
  }

  it("A18 the approval covers only a side that the dialog showed", () => {
    const side = (missing: number, mostly: boolean) => ({ missing, added: 0, mostly });
    const at = (remote: boolean, local: boolean) => approvalOf({ base: 40, remote: side(25, remote), local: side(20, local) });
    assert.deepEqual(at(true, false), { remote: 25, local: undefined });
    assert.deepEqual(at(false, true), { remote: undefined, local: 20 });
    assert.deepEqual(at(true, true), { remote: 25, local: 20 });
    // The local side had half of its files at the time of the dialog, and one less in the next run.
    const { keys, probes } = mostlyMissing("local", 39, 19, "bidirectional");
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100, approvedMissing: at(true, false) }));
    assert.equal(p.abort, "local_mostly_missing_with_history");
  });

  it("A18 a number that is not a number approves nothing", () => {
    const { keys, probes } = mostlyMissing("remote", 30, 10, "bidirectional");
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100, approvedMissing: { remote: Number.NaN } }));
    assert.equal(p.abort, "remote_mostly_missing_with_history");
  });

  it("A18 an empty side stays a hard stop, whatever was approved", () => {
    for (const side of ["remote", "local"] as const) {
      const { keys, probes } = mostlyMissing(side, 30, 0, "bidirectional");
      const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100, allowGuardOverride: true, approvedMissing: { remote: 30, local: 30 } }));
      assert.equal(p.abort, `${side}_empty_with_history`);
    }
  });

  it("A5 counts only base keys: new keys on the side do not make up for missing base keys", () => {
    const { keys, probes } = mostlyMissing("remote", 30, 14, "bidirectional");
    for (let i = 0; i < 50; i++) keys.push(rowState("N2", `extra/${i}.md`, "bidirectional").ks);
    const p = plan(plannerInput(keys, probes, { protectModifyPercentage: 100 }));
    assert.equal(p.abort, "remote_mostly_missing_with_history");
  });

  it("a stale identity (base empty, every key without base) does not trigger them", () => {
    const keys = [rowState("N1", "a.md", "bidirectional").ks, rowState("N1", "b.md", "bidirectional").ks];
    const p = plan(plannerInput(keys, {}, { baseRecordCount: 0 }));
    assert.equal(p.abort, undefined);
    assert.deepEqual(
      p.items.map((i) => i.action),
      ["upload_create", "upload_create"]
    );
  });

  it("an empty remote without history is a fresh remote, not an abort", () => {
    const keys = [rowState("N1", "a.md", "bidirectional").ks];
    const p = plan(plannerInput(keys, {}, { baseRecordCount: 0 }));
    assert.equal(p.abort, undefined);
  });

  it("history whose every record is skip-filtered still counts (baseRecordCount)", () => {
    // SPEC-AMBIGUITY: PlannerInput.baseRecordCount is "before skip filtering"; S3.3 talks about
    // "the history has at least one record". The planner is given 1 record, no surviving remote.
    const keys = [rowState("N1", "a.md", "bidirectional").ks];
    const p = plan(plannerInput(keys, {}, { baseRecordCount: 1 }));
    assert.equal(p.abort, "remote_empty_with_history");
  });
});

// ---------------------------------------------------------------------------
// Probe selection (T-PR-01)
// ---------------------------------------------------------------------------

describe("sync/probe: selectProbes (T-PR-01, A8)", () => {
  function allRows(mode: SyncMode): KeyState[] {
    const keys = ROWS.map((r) => rowState(r, `r/${r}.md`, mode).ks);
    const unknown = rowState("B5", "r/B5-unknown-size.md", mode, { plainUnknown: true }).ks;
    keys.push(unknown);
    // Strip what only a probe would know.
    for (const k of keys) if (k.remote) delete k.remote.clientMtimeMs;
    return keys;
  }
  const flagged = (
    reqs: ProbeRequest[],
    f: "equality" | "needClientMtime" | "confirmLocalAbsent" | "confirmRemoteAbsent"
  ) => reqs.filter((r) => r[f]).map((r) => r.key).sort();

  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    for (const ca of ["keep_newer", "keep_larger"] as ConflictAction[]) {
      it(`${mode}, ${ca}`, () => {
        const keys = allRows(mode);
        // A8: there is no global first-sync flag any more. `false` is passed only while the
        // signature still declares the parameter.
        const reqs = selectProbes(keys, mode, false, ca);
        const bidi = mode === "bidirectional";
        assert.deepEqual(
          flagged(reqs, "equality"),
          ["r/B4.md", "r/B5-unknown-size.md", "r/B5.md", "r/N3.md", "r/N4.md"],
          "equality probes for N3/N4/B4/B5 exactly"
        );
        assert.deepEqual(flagged(reqs, "confirmLocalAbsent"), bidi ? ["r/B6.md"] : [], "B6 absence confirmation");
        assert.deepEqual(flagged(reqs, "confirmRemoteAbsent"), bidi ? ["r/B8.md"] : [], "B8 absence confirmation");
        const needs = new Set(flagged(reqs, "needClientMtime"));
        if (!bidi) {
          assert.equal(needs.size, 0, "no HEAD for the resolver in one-way modes");
        } else {
          // SPEC-AMBIGUITY: after A8, bidirectional N4 never reaches the resolver, so nothing
          // needs its client mtime for conflict resolution; asserted false ("skipped when nothing
          // needs it", DESIGN.md 4.4). Equal-size keys (N3, B4) are not asserted: the equality
          // steps HEAD them anyway.
          assert.ok(!needs.has("r/N4.md"), "N4 (known, different sizes) needs no client mtime after A8");
          if (ca === "keep_newer") {
            assert.ok(needs.has("r/B5.md"), "keep_newer needs the client mtime for B5 even when sizes differ");
            assert.ok(needs.has("r/B5-unknown-size.md"));
          } else {
            assert.ok(!needs.has("r/B5.md"), "keep_larger with known different sizes needs no HEAD");
            assert.ok(needs.has("r/B5-unknown-size.md"), "keep_larger with unknown plain size behaves as keep_newer");
          }
        }
        for (const r of reqs) {
          if (r.needClientMtime) assert.ok(r.equality, `needClientMtime only on equality keys: ${r.key}`);
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Classification (T-CL-01, T-CL-02)
// ---------------------------------------------------------------------------

describe("sync/classify (T-CL-01, T-CL-02)", () => {
  function filtered(local: LocalFile[], remote: RemoteFile[], base: BaseRecord[]): SkipRuleOutput {
    return { local, remote, base, skipped: [] };
  }
  function byKey(ks: KeyState[]): Map<string, KeyState> {
    return new Map(ks.map((k) => [k.key, k]));
  }
  const lf = (key: string, size: number, mtimeMs: number): LocalFile => ({ key, size, mtimeMs, ctimeMs: BT });
  const rf = (key: string, token: string, size = 10, lastModifiedMs = BT): RemoteFile => ({
    key,
    token,
    storedSize: size,
    plainSize: size,
    lastModifiedMs,
  });

  it("local state matrix (section 4.1), including a 1 ms mtime change", () => {
    const ks = byKey(
      classify(
        filtered(
          [
            lf("new.md", 1, BT),
            lf("same.md", 10, BT),
            lf("mtime1.md", 10, BT + 1),
            lf("size.md", 11, BT),
            lf("mtimeback.md", 10, BT - 1),
          ],
          [],
          [baseRecord("same.md"), baseRecord("mtime1.md"), baseRecord("size.md"), baseRecord("mtimeback.md"), baseRecord("deleted.md")]
        )
      )
    );
    assert.equal(ks.get("new.md")?.localState, "new");
    assert.equal(ks.get("new.md")?.remoteState, "absent");
    assert.equal(ks.get("same.md")?.localState, "unchanged");
    assert.equal(ks.get("mtime1.md")?.localState, "changed");
    assert.equal(ks.get("mtimeback.md")?.localState, "changed");
    assert.equal(ks.get("size.md")?.localState, "changed");
    assert.equal(ks.get("deleted.md")?.localState, "deleted");
    assert.equal(ks.get("deleted.md")?.remoteState, "deleted");
    assert.equal(ks.size, 6, "one key state per key in the union");
    assert.ok(ks.get("same.md")?.base, "the key state carries the base record");
    assert.equal(ks.get("same.md")?.local?.size, 10);
  });

  it("remote state by token only (section 4.2)", () => {
    const ks = byKey(
      classify(
        filtered(
          [],
          [
            rf("same.md", '"b"'),
            rf("same-token-new-lm.md", '"b"', 10, BT + 9_000),
            rf("chg.md", '"x"'),
            rf("chg-same-size.md", '"y"', 10, BT),
            rf("new.md", '"n"'),
          ],
          ["same.md", "same-token-new-lm.md", "chg.md", "chg-same-size.md", "gone.md"].map(baseRecord)
        )
      )
    );
    assert.equal(ks.get("same.md")?.remoteState, "unchanged");
    assert.equal(ks.get("same-token-new-lm.md")?.remoteState, "unchanged");
    assert.equal(ks.get("chg.md")?.remoteState, "changed");
    assert.equal(ks.get("chg-same-size.md")?.remoteState, "changed");
    assert.equal(ks.get("new.md")?.remoteState, "new");
    assert.equal(ks.get("gone.md")?.remoteState, "deleted");
  });

  it("fallback token when the ETag is missing compares like any token", () => {
    const fb = `size:10;lm:${BT}`;
    const base = baseRecord("fb.md");
    base.remote.token = fb;
    const base2 = baseRecord("fb2.md");
    base2.remote.token = fb;
    const ks = byKey(
      classify(filtered([], [rf("fb.md", fb), rf("fb2.md", `size:10;lm:${BT + 1000}`)], [base, base2]))
    );
    assert.equal(ks.get("fb.md")?.remoteState, "unchanged");
    assert.equal(ks.get("fb2.md")?.remoteState, "changed");
  });

  it("A9: ETags compare after stripping W/ and quotes, case-insensitively", () => {
    const mk = (key: string, token: string) => {
      const b = baseRecord(key);
      b.remote.token = token;
      return b;
    };
    const ks = byKey(
      classify(
        filtered(
          [],
          [rf("q.md", "abc"), rf("w.md", 'W/"abc"'), rf("u.md", '"ABC"'), rf("d.md", '"abd"')],
          [mk("q.md", '"abc"'), mk("w.md", '"abc"'), mk("u.md", "abc"), mk("d.md", '"abc"')]
        )
      )
    );
    assert.equal(ks.get("q.md")?.remoteState, "unchanged", "quotes stripped");
    assert.equal(ks.get("w.md")?.remoteState, "unchanged", "W/ stripped");
    assert.equal(ks.get("u.md")?.remoteState, "unchanged", "lower-cased");
    assert.equal(ks.get("d.md")?.remoteState, "changed");
  });

  it("classify is order independent", () => {
    const local = [lf("a.md", 10, BT), lf("b.md", 3, BT), lf("c.md", 10, BT + 1)];
    const remote = [rf("a.md", '"b"'), rf("c.md", '"z"'), rf("d.md", '"d"')];
    const base = ["a.md", "c.md", "e.md"].map(baseRecord);
    const ref = classify(filtered(local, remote, base));
    const sorted = (x: KeyState[]) => [...x].sort((p, q) => (p.key < q.key ? -1 : 1));
    const again = classify(filtered([...local].reverse(), [...remote].reverse(), [...base].reverse()));
    assert.deepStrictEqual(sorted(again), sorted(ref));
  });
});
