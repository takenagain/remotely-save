import { strict as assert } from "assert";
import { classify } from "../../src/sync/classify";
import { evaluateGuard, plan, resolveConflict } from "../../src/sync/plan";
import { applySkipRules } from "../../src/sync/skip";
import type {
  BaseRecord,
  KeyState,
  LocalFile,
  PlanAction,
  PlanSkipReason,
  PlannerInput,
  ProbeResult,
  RemoteFile,
  SyncMode,
} from "../../src/sync/types";

const K = "Notes/a.md";
const baseRec: BaseRecord = {
  key: K,
  identityHash: "h",
  local: { size: 10, mtimeMs: 1_000_000 },
  remote: { token: '"t0"', storedSize: 10, plainSize: 10 },
  syncedAtMs: 1,
  via: "upload",
};
const localSame: LocalFile = { key: K, size: 10, mtimeMs: 1_000_000 };
const localChg: LocalFile = { key: K, size: 12, mtimeMs: 5_000_000 };
const remoteSame: RemoteFile = {
  key: K,
  token: '"t0"',
  storedSize: 10,
  plainSize: 10,
  lastModifiedMs: 1_000_000,
};
const remoteChg: RemoteFile = {
  key: K,
  token: '"t1"',
  storedSize: 14,
  plainSize: 14,
  lastModifiedMs: 2_000_000,
};

type Side = "new" | "absent" | "same" | "chg" | "del";

/** Builds the key state of one decision-table row. */
const stateOf = (L: Side, R: Side): KeyState => {
  const withBase = !(L === "new" || L === "absent");
  const local =
    L === "new" || L === "chg"
      ? localChg
      : L === "same"
        ? localSame
        : undefined;
  const remote =
    R === "new" || R === "chg"
      ? remoteChg
      : R === "same"
        ? remoteSame
        : undefined;
  const states = classify({
    local: local ? [local] : [],
    remote: remote ? [remote] : [],
    base: withBase ? [baseRec] : [],
    skipped: [],
  });
  assert.equal(states.length, 1);
  return states[0];
};

const ROWS: Record<string, [Side, Side, boolean | undefined]> = {
  N1: ["new", "absent", undefined],
  N2: ["absent", "new", undefined],
  N3: ["new", "new", true],
  N4: ["new", "new", false],
  B1: ["same", "same", undefined],
  B2: ["chg", "same", undefined],
  B3: ["same", "chg", undefined],
  B4: ["chg", "chg", true],
  B5: ["chg", "chg", false],
  B6: ["del", "same", undefined],
  B7: ["del", "chg", undefined],
  B8: ["same", "del", undefined],
  B9: ["chg", "del", undefined],
  B10: ["del", "del", undefined],
};

type Expect = [PlanAction, PlanSkipReason?, boolean?];
const up1: Expect = ["upload_create"];
const upX: Expect = ["upload_overwrite"];
const dn1: Expect = ["download_create"];
const dnX: Expect = ["download_overwrite"];
const dnT: Expect = ["download_overwrite", undefined, true];
const sk = (r: PlanSkipReason): Expect => ["skip", r];

// Transcription of DESIGN.md 6.2 to 6.4 with AMENDMENTS-1 A8 and A21: [flag false, flag true].
// A8: the global first-sync flag no longer changes any decision, so both columns are equal.
// N1 to N4 are the per-key first-sync rows; N4 in bidirectional mode always lets the remote win
// with the local loser in the trash. For B5 the local side is newer (resolver: local wins).
const TABLE: Record<SyncMode, Record<string, [Expect, Expect]>> = {
  bidirectional: {
    N1: [up1, up1],
    N2: [dn1, dn1],
    N3: [["adopt"], ["adopt"]],
    N4: [dnT, dnT],
    B1: [["noop"], ["noop"]],
    B2: [upX, upX],
    B3: [dnX, dnX],
    B4: [["adopt"], ["adopt"]],
    B5: [upX, upX],
    B6: [["delete_remote"], ["delete_remote"]],
    B7: [dn1, dn1],
    B8: [["delete_local"], ["delete_local"]],
    B9: [up1, up1],
    B10: [["prune_base"], ["prune_base"]],
  },
  pull: {
    N1: [sk("local_only_in_pull"), sk("local_only_in_pull")],
    N2: [dn1, dn1],
    N3: [["adopt"], ["adopt"]],
    N4: [dnT, dnT],
    B1: [["noop"], ["noop"]],
    B2: [dnT, dnT],
    B3: [dnX, dnX],
    B4: [["adopt"], ["adopt"]],
    B5: [dnT, dnT],
    B6: [dn1, dn1],
    B7: [dn1, dn1],
    B8: [
      sk("source_delete_not_propagated"),
      sk("source_delete_not_propagated"),
    ],
    B9: [
      sk("source_delete_not_propagated"),
      sk("source_delete_not_propagated"),
    ],
    B10: [["prune_base"], ["prune_base"]],
  },
  push: {
    N1: [up1, up1],
    N2: [sk("remote_only_in_push"), sk("remote_only_in_push")],
    N3: [["adopt"], ["adopt"]],
    N4: [upX, upX],
    B1: [["noop"], ["noop"]],
    B2: [upX, upX],
    B3: [upX, upX],
    B4: [["adopt"], ["adopt"]],
    B5: [upX, upX],
    B6: [
      sk("source_delete_not_propagated"),
      sk("source_delete_not_propagated"),
    ],
    B7: [
      sk("source_delete_not_propagated"),
      sk("source_delete_not_propagated"),
    ],
    B8: [up1, up1],
    B9: [up1, up1],
    B10: [["prune_base"], ["prune_base"]],
  },
};

const COUNTED = new Set<PlanAction>([
  "upload_overwrite",
  "download_overwrite",
  "delete_remote",
  "delete_local",
]);

const inputFor = (
  s: KeyState,
  mode: SyncMode,
  firstSync: boolean,
  probe?: ProbeResult
): PlannerInput => ({
  mode,
  firstSync,
  conflictAction: "keep_newer",
  protectModifyPercentage: 100,
  allowGuardOverride: false,
  keys: [s],
  probes: probe ? { [s.key]: probe } : {},
  skipped: [],
  baseRecordCount: 0, // sanity aborts are tested separately
});

describe("Engine impl: plan decision tables", () => {
  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    for (const firstSync of [false, true]) {
      for (const [row, [L, R, eq]] of Object.entries(ROWS)) {
        const [action, skipReason, trash] = TABLE[mode][row][firstSync ? 1 : 0];
        it(`${mode} ${firstSync ? "first-sync" : "normal"} ${row}: ${action}${
          skipReason ? `:${skipReason}` : ""
        }`, () => {
          const s = stateOf(L, R);
          // A21: a one-way mode also compares the files that only its target side changed
          const compares =
            eq ??
            ((mode === "pull" && row === "B2") ||
            (mode === "push" && row === "B3")
              ? false
              : undefined);
          const probe: ProbeResult | undefined =
            compares === undefined
              ? { key: K }
              : { key: K, equal: compares, clientMtimeMs: 1_000 };
          const p = plan(inputFor(s, mode, firstSync, probe));
          assert.equal(p.items.length, 1);
          const item = p.items[0];
          assert.equal(item.row, row);
          assert.equal(item.action, action);
          assert.equal(item.skipReason, skipReason);
          assert.equal(item.guardCounted, COUNTED.has(action));
          assert.equal(item.trashLocalFirst, trash === true);
          assert.equal(p.abort, undefined);
        });
      }
    }
  }

  it("bidirectional N4/B5: the remote wins when it is newer, with trash", () => {
    for (const [L, R] of [
      ["new", "new"],
      ["chg", "chg"],
    ] as [Side, Side][]) {
      const s = stateOf(L, R);
      const p = plan(
        inputFor(s, "bidirectional", false, {
          key: K,
          equal: false,
          clientMtimeMs: 9_000_000,
        })
      );
      assert.equal(p.items[0].action, "download_overwrite");
      assert.equal(p.items[0].trashLocalFirst, true);
      assert.equal(p.items[0].conflict?.winner, "remote");
      // A8: N4 always lets the remote win; B5 asks the resolver.
      assert.equal(
        p.items[0].conflict?.rule,
        L === "new" ? "first_sync_remote" : "newer"
      );
    }
  });

  it("a probe error or a remote change skips the key", () => {
    const s = stateOf("chg", "chg");
    const p1 = plan(
      inputFor(s, "bidirectional", false, {
        key: K,
        error: { kind: "network", message: "x" },
      })
    );
    assert.equal(p1.items[0].skipReason, "probe_failed");
    const p2 = plan(
      inputFor(s, "bidirectional", false, { key: K, remoteChanged: true })
    );
    assert.equal(p2.items[0].skipReason, "remote_changed_during_sync");
  });

  it("an absence confirmation that finds the file aborts", () => {
    const p1 = plan(
      inputFor(stateOf("del", "same"), "bidirectional", false, {
        key: K,
        localPresent: true,
      })
    );
    assert.equal(p1.abort, "local_listing_inconsistent");
    const p2 = plan(
      inputFor(stateOf("same", "del"), "bidirectional", false, {
        key: K,
        remotePresent: true,
      })
    );
    assert.equal(p2.abort, "remote_listing_inconsistent");
  });

  it("sorts items by key whatever the input order", () => {
    const keys = ["b.md", "a.md", "c/d.md", "B.md"].map(
      (key) =>
        classify({
          local: [{ key, size: 1, mtimeMs: 5 }],
          remote: [],
          base: [],
          skipped: [],
        })[0]
    );
    const a = plan({ ...inputFor(keys[0], "bidirectional", false), keys });
    const b = plan({
      ...inputFor(keys[0], "bidirectional", false),
      keys: [...keys].reverse(),
    });
    assert.deepEqual(a, b);
    assert.deepEqual(
      a.items.map((x) => x.key),
      ["B.md", "a.md", "b.md", "c/d.md"]
    );
  });
});

describe("Engine impl: conflict resolver", () => {
  const s = (
    lSize: number,
    lTime: number,
    rSize: number | undefined,
    rTime: number
  ) =>
    classify({
      local: [{ key: K, size: lSize, mtimeMs: lTime }],
      remote: [
        {
          key: K,
          token: '"x"',
          storedSize: rSize ?? 99,
          plainSize: rSize,
          lastModifiedMs: rTime,
        },
      ],
      base: [],
      skipped: [],
    })[0];

  it("keep_newer: time, then size, then remote", () => {
    assert.equal(
      resolveConflict(s(1, 2000, 1, 1000), undefined, "keep_newer").winner,
      "local"
    );
    assert.equal(
      resolveConflict(s(1, 1000, 1, 2000), undefined, "keep_newer").winner,
      "remote"
    );
    const bySize = resolveConflict(
      s(5, 1000, 3, 1000),
      undefined,
      "keep_newer"
    );
    assert.deepEqual([bySize.winner, bySize.rule], ["local", "larger"]);
    const tie = resolveConflict(s(3, 1000, 3, 1000), undefined, "keep_newer");
    assert.deepEqual([tie.winner, tie.rule], ["remote", "tie_remote"]);
    const unknown = resolveConflict(
      s(3, 1000, undefined, 1000),
      undefined,
      "keep_newer"
    );
    assert.deepEqual([unknown.winner, unknown.rule], ["remote", "tie_remote"]);
  });

  it("keep_newer uses the client mtime from the probe before last-modified", () => {
    const st = s(1, 2000, 1, 1000);
    const r = resolveConflict(
      st,
      { key: K, clientMtimeMs: 3000 },
      "keep_newer"
    );
    assert.equal(r.winner, "remote");
    assert.equal(r.remoteMtimeMs, 3000);
  });

  it("keep_larger: size, then time, then remote; unknown size falls back to keep_newer", () => {
    assert.equal(
      resolveConflict(s(9, 1000, 1, 2000), undefined, "keep_larger").winner,
      "local"
    );
    const byTime = resolveConflict(
      s(3, 2000, 3, 1000),
      undefined,
      "keep_larger"
    );
    assert.deepEqual([byTime.winner, byTime.rule], ["local", "newer"]);
    const tie = resolveConflict(s(3, 1000, 3, 1000), undefined, "keep_larger");
    assert.deepEqual([tie.winner, tie.rule], ["remote", "tie_remote"]);
    const unknown = resolveConflict(
      s(9, 1000, undefined, 2000),
      undefined,
      "keep_larger"
    );
    assert.deepEqual([unknown.winner, unknown.rule], ["remote", "newer"]);
  });
});

describe("Engine impl: guard arithmetic", () => {
  it("p = 100 never trips", () => {
    assert.equal(evaluateGuard(100, 1000, 1000, false).tripped, false);
  });
  it("p = 0 trips at M = 1", () => {
    assert.equal(evaluateGuard(0, 0, 10, false).tripped, false);
    assert.equal(evaluateGuard(0, 1, 10, false).tripped, true);
  });
  it("floor of 10 counted operations", () => {
    assert.equal(evaluateGuard(10, 9, 10, false).tripped, false);
    assert.equal(evaluateGuard(10, 10, 40, false).tripped, true);
    assert.equal(evaluateGuard(50, 9, 9, false).tripped, false);
  });
  it("the boundary 100*M == p*D trips", () => {
    assert.equal(evaluateGuard(10, 363, 3630, false).tripped, true);
    assert.equal(evaluateGuard(10, 362, 3625, false).tripped, false);
    assert.equal(evaluateGuard(10, 363, 3625, false).tripped, true);
  });
  it("an override covers the changes the user saw; what comes on top is judged as usual", () => {
    const overridden = (m: number, approved?: number, p = 10) =>
      evaluateGuard(p, m, 40, true, approved).overridden;
    assert.equal(overridden(30), true, "no number: everything");
    assert.equal(overridden(30, 30), true);
    assert.equal(overridden(20, 30), true, "fewer than shown");
    assert.equal(overridden(39, 30), true, "9 more: below the floor");
    assert.equal(overridden(40, 30), false, "10 more: 25% of the files");
    assert.equal(overridden(31, 30, 0), false, "p = 0: one more");
    assert.equal(overridden(30, Number.NaN), false);
    assert.equal(evaluateGuard(10, 30, 40, false, 30).overridden, false);
  });
  it("percent and override", () => {
    const g = evaluateGuard(10, 20, 40, true);
    assert.equal(g.percent, 50);
    assert.equal(g.tripped, true);
    assert.equal(g.overridden, true);
  });
  it("plan: D is the key union, creations are not counted, the guard aborts", () => {
    const keys: KeyState[] = [];
    for (let i = 0; i < 12; i++) {
      const key = `f${String(i).padStart(2, "0")}.md`;
      keys.push(
        classify({
          local: [{ key, size: 12, mtimeMs: 5_000_000 }],
          remote: [
            {
              key,
              token: '"t0"',
              storedSize: 10,
              plainSize: 10,
              lastModifiedMs: 1,
            },
          ],
          base: [{ ...baseRec, key }],
          skipped: [],
        })[0]
      );
    }
    for (let i = 0; i < 20; i++) {
      keys.push(
        classify({
          local: [{ key: `new${i}.md`, size: 1, mtimeMs: 5 }],
          remote: [],
          base: [],
          skipped: [],
        })[0]
      );
    }
    const p = plan({
      mode: "bidirectional",
      firstSync: false,
      conflictAction: "keep_newer",
      protectModifyPercentage: 30,
      allowGuardOverride: false,
      keys,
      probes: {},
      skipped: [],
      baseRecordCount: 12,
    });
    assert.equal(p.guard.d, 32);
    assert.equal(p.guard.m, 12);
    assert.equal(p.guard.tripped, true);
    assert.equal(p.abort, "guard_tripped");
    const p2 = plan({
      mode: "bidirectional",
      firstSync: false,
      conflictAction: "keep_newer",
      protectModifyPercentage: 30,
      allowGuardOverride: true,
      keys,
      probes: {},
      skipped: [],
      baseRecordCount: 12,
    });
    assert.equal(p2.abort, undefined);
  });
  it("sanity aborts: empty side with history; not bypassable", () => {
    const k = classify({
      local: [{ key: "a.md", size: 1, mtimeMs: 5 }],
      remote: [],
      base: [],
      skipped: [],
    });
    const p = plan({
      mode: "bidirectional",
      firstSync: false,
      conflictAction: "keep_newer",
      protectModifyPercentage: 100,
      allowGuardOverride: true,
      keys: k,
      probes: {},
      skipped: [],
      baseRecordCount: 3,
    });
    assert.equal(p.abort, "remote_empty_with_history");
  });
  it("A5: mostly missing on one side aborts from 20 base records; not bypassable", () => {
    const mk = (n: number, remoteHas: (i: number) => boolean) => {
      const keys: KeyState[] = [];
      for (let i = 0; i < n; i++) {
        const key = `m${String(i).padStart(2, "0")}.md`;
        keys.push(
          classify({
            local: [{ key, size: 10, mtimeMs: 1_000_000 }],
            remote: remoteHas(i)
              ? [
                  {
                    key,
                    token: '"t0"',
                    storedSize: 10,
                    plainSize: 10,
                    lastModifiedMs: 1,
                  },
                ]
              : [],
            base: [{ ...baseRec, key }],
            skipped: [],
          })[0]
        );
      }
      return plan({
        mode: "bidirectional",
        firstSync: false,
        conflictAction: "keep_newer",
        protectModifyPercentage: 100,
        allowGuardOverride: true,
        keys,
        probes: {},
        skipped: [],
        baseRecordCount: n,
      });
    };
    // 20 records, 9 present remotely: under 50 % survive.
    assert.equal(
      mk(20, (i) => i < 9).abort,
      "remote_mostly_missing_with_history"
    );
    // Exactly half present: no abort.
    assert.equal(mk(20, (i) => i < 10).abort, undefined);
    // Fewer than 20 records: the extended check does not apply.
    assert.equal(mk(19, (i) => i < 2).abort, undefined);
  });
  it("A16: collision-skipped base keys leave the mostly-missing ratio", () => {
    const run = (plain: number, remoteHas: number, accented: number) => {
      const local: LocalFile[] = [];
      const remote: RemoteFile[] = [];
      const base: BaseRecord[] = [];
      const add = (localKey: string, key: string, onRemote: boolean) => {
        local.push({ key: localKey, size: 10, mtimeMs: 1_000_000 });
        if (onRemote) {
          remote.push({ ...remoteSame, key });
        }
        base.push({ ...baseRec, key });
      };
      for (let i = 0; i < plain; i++) {
        add(
          `p${String(i).padStart(2, "0")}.md`,
          `p${String(i).padStart(2, "0")}.md`,
          i < remoteHas
        );
      }
      // A normalising filesystem lists the NFD spelling of a key the base and remote hold in NFC.
      for (let i = 0; i < accented; i++) {
        const nfc = `caf\u00e9-${i}.md`;
        add(nfc.normalize("NFD"), nfc, true);
      }
      const out = applySkipRules({
        settings: {
          syncConfigDir: true,
          ignorePaths: [],
          skipSizeLargerThan: -1,
        },
        configDir: ".obsidian",
        pluginId: "remotely-save",
        local: { files: local, folders: [] },
        remote: {
          files: remote,
          folderMarkers: [],
          skippedRaw: [],
          duplicates: [],
        },
        base,
      });
      return plan({
        mode: "bidirectional",
        firstSync: false,
        conflictAction: "keep_newer",
        protectModifyPercentage: 100,
        allowGuardOverride: true,
        keys: classify(out),
        probes: {},
        skipped: out.skipped,
        baseRecordCount: base.length,
      });
    };
    // 10 plain keys and 12 collided accented keys: 10 of 22 would trip A5; 10 counted keys do not.
    const many = run(10, 10, 12);
    assert.equal(
      many.skipped.filter((s) => s.reason === "case_conflict").length,
      24
    );
    assert.equal(many.abort, undefined);
    // The ratio still applies to the keys that are counted: 9 of 20 plain keys on the remote.
    assert.equal(run(20, 9, 5).abort, "remote_mostly_missing_with_history");
  });
  it("A21: a one-way mode adopts a target file that only got a new time", () => {
    for (const [mode, L, R] of [
      ["pull", "chg", "same"],
      ["push", "same", "chg"],
    ] as [SyncMode, Side, Side][]) {
      const s = stateOf(L, R);
      const p = plan(
        inputFor(s, mode, false, { key: K, equal: true, equalBy: "bytes" })
      );
      assert.equal(p.items[0].action, "adopt");
      assert.equal(p.items[0].guardCounted, false);
      // without the comparison the key waits for the next run
      const none = plan(inputFor(s, mode, false, { key: K }));
      assert.equal(none.items[0].skipReason, "probe_failed");
    }
  });
});
