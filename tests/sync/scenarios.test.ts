/**
 * Scenario tests through runSync with the fakes (DESIGN.md 16.3, T-SC-01 to T-SC-13), amended by
 * AMENDMENTS-1: A1 (torn write, save after write), A2, A3 (encryption marker, wrong password,
 * legacy remote), A5 (mostly-missing abort), A6 (one-way modes prune the base on a skipped
 * target-side deletion), A8 (per-key first sync), A12 (own plugin folder), A14.
 */
import { strict as assert } from "assert";
import type { DecisionRow, SyncMode } from "../../src/sync/types";
import { type Device, type LocalOp, OWN_PLUGIN_DIR, World, checkFor, fromBytes } from "./fakes";
import {
  type Run,
  assertAbortedClean,
  assertBaseConsistent,
  assertNoSilentLoss,
  assertOk,
  bootstrap,
  callsOf,
  dataMutations,
  describeRun,
  item,
  localDeletions,
  remoteDeletes,
  remoteWrites,
  skipReasons,
  sync,
} from "./harness";

const M0 = Date.UTC(2025, 2, 3, 4, 5, 6, 789);

async function twoDevices(files: Record<string, string>) {
  const w = new World();
  const A = w.device("A");
  const B = w.device("B");
  for (const [k, v] of Object.entries(files)) A.local.put(k, v);
  await bootstrap(A);
  await bootstrap(B);
  return { w, A, B };
}

function once<T extends unknown[]>(fn: (...a: T) => void): (...a: T) => void {
  let done = false;
  return (...a: T) => {
    if (!done) {
      done = true;
      fn(...a);
    }
  };
}

function assertOneWay(run: Run): void {
  const mode = run.result.mode;
  if (mode === "pull") {
    assert.deepEqual(callsOf(run, "remote", "write", true), [], "I5: pull writes no remote object");
    assert.deepEqual(callsOf(run, "remote", "delete", true), [], "I5: pull deletes no remote object");
    assert.deepEqual(localDeletions(run).filter((k) => !run.device.local.has(k)), [], "I5: pull deletes no local file");
  }
  if (mode === "push") {
    assert.deepEqual(callsOf(run, "local", "write", true), [], "I5: push writes no local file");
    assert.deepEqual(callsOf(run, "local", "trash", true), [], "I5: push trashes no local file");
    assert.deepEqual(callsOf(run, "remote", "delete", true), [], "I5: push deletes no remote object");
  }
}

// ---------------------------------------------------------------------------
// Upgrade (T-SC-01, T-SC-02, U3, A3 legacy path)
// ---------------------------------------------------------------------------

describe("sync/scenario: upgrade of an in-sync device (T-SC-01, T-SC-02)", function () {
  this.timeout(120_000);

  it("T-SC-01 metadata path: 3,625 files, legacy encrypted remote without marker: no transfer, marker written", async () => {
    const w = new World({ encryption: "rclone-base64", password: "pw", marker: false });
    const A = w.device("A");
    for (let i = 0; i < 3625; i++) {
      const k = `n/${String(i % 40).padStart(2, "0")}/f${i}.md`;
      const t = M0 + i * 1013;
      A.local.put(k, `content ${i}`, t);
      w.bucket.seed(k, `content ${i}`, { clientMtimeMs: t });
    }
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(dataMutations(run), [], "U3: zero writes, deletes and trash moves");
    assert.equal(A.base().size, 3625);
    assert.equal(callsOf(run, "remote", "writeMarker", true).length, 1, "A3: marker written after a clean legacy run");
    assert.deepEqual(w.bucket.marker, { format: 1, encryption: "rclone-base64", check: checkFor("rclone-base64", "pw") });
    assert.equal(w.bucket.lastListPages, 4, "4 listing pages");
    const again = await sync(A);
    assertOk(again);
    assert.deepEqual(callsOf(again, "remote", "head"), [], "second run: no HEAD");
    assert.deepEqual(callsOf(again, "remote", "read"), [], "second run: no GET");
    assert.deepEqual(callsOf(again, "remote", "writeMarker"), []);
  });

  it("T-SC-02 bytes path: local mtimes differ from the metadata: GET compares, zero writes", async () => {
    const w = new World({ encryption: "rclone-base64", password: "pw", marker: false });
    const A = w.device("A");
    for (let i = 0; i < 400; i++) {
      const k = `b/f${i}.md`;
      A.local.put(k, `content ${i}`, M0 + i * 1000 + 7);
      w.bucket.seed(k, `content ${i}`, { clientMtimeMs: M0 + i * 1000 });
    }
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(dataMutations(run), []);
    assert.equal(callsOf(run, "remote", "read").length, 400);
    assert.equal(A.base().size, 400);
    assertBaseConsistent(A);
  });
});

// ---------------------------------------------------------------------------
// Fresh devices (T-SC-03, T-SC-04, T-SC-13)
// ---------------------------------------------------------------------------

describe("sync/scenario: fresh devices (T-SC-03, T-SC-04, T-SC-13, M7, A8)", () => {
  it("T-SC-03 pull bootstrap: everything downloaded, differing defaults replaced and trashed, remote untouched", async () => {
    const w = new World();
    const A = w.device("A", { settings: { syncConfigDir: true } });
    w.bucket.seed("Notes/a.md", "a");
    w.bucket.seed("Notes/sub/b.md", "b");
    w.bucket.seed(".obsidian/app.json", '{"remote":true}');
    w.bucket.seed(".obsidian/appearance.json", '{"theme":"dark"}', { clientMtimeMs: M0 });
    A.local.put(".obsidian/app.json", "{}");
    A.local.put(".obsidian/appearance.json", '{"theme":"dark"}', M0);
    const run = await sync(A, { mode: "pull" });
    assertOk(run);
    assertOneWay(run);
    for (const k of w.bucket.liveKeys()) assert.equal(A.local.content(k), w.bucket.content(k), k);
    assert.deepEqual(A.local.trashedContents(".obsidian/app.json"), ["{}"]);
    assert.deepEqual(A.local.trashedContents(".obsidian/appearance.json"), [], "equal default not trashed");
    assertNoSilentLoss(A);
  });

  it("T-SC-04 bidirectional first sync: no deletion, remote wins on difference, local-only uploaded", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("local-only.md", "lo");
    w.bucket.seed("remote-only.md", "ro");
    w.bucket.seed("deleted-elsewhere-before-upgrade.md", "resurrected");
    A.local.put("diff.md", "local version, newer");
    w.bucket.seed("diff.md", "remote version", { clientMtimeMs: w.clock.now() - 60_000 });
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(remoteDeletes(run), []);
    assert.deepEqual(localDeletions(run), []);
    assert.equal(w.bucket.content("local-only.md"), "lo");
    assert.equal(A.local.content("remote-only.md"), "ro");
    assert.equal(A.local.content("deleted-elsewhere-before-upgrade.md"), "resurrected");
    assert.equal(A.local.content("diff.md"), "remote version", "no base: remote wins even when local is newer");
    assert.equal(w.bucket.content("diff.md"), "remote version");
    assert.deepEqual(A.local.trashedContents("diff.md"), ["local version, newer"]);
    assertNoSilentLoss(A);
  });

  it("A8: a key without base differing on both sides lets the remote win even on a device with history", async () => {
    const { w, A } = await twoDevices({ "a.md": "a" });
    w.clock.advance(5000);
    w.bucket.seed("both.md", "remote");
    w.clock.advance(5000);
    A.local.put("both.md", "local newer");
    const run = await sync(A);
    assertOk(run);
    assert.equal(A.local.content("both.md"), "remote");
    assert.deepEqual(A.local.trashedContents("both.md"), ["local newer"]);
  });

  it("T-SC-13 push first with a differing default: this device wins (A21), the version of the bucket goes to the trash", async () => {
    const w = new World();
    const B = w.device("B", { settings: { syncConfigDir: true } });
    w.bucket.seed(".obsidian/app.json", '{"from":"A"}');
    w.bucket.seed("Notes/a.md", "a");
    B.local.put(".obsidian/app.json", "{}");
    B.local.put("Notes/new.md", "new");
    const push = await sync(B, { mode: "push" });
    assertOk(push);
    assertOneWay(push);
    assert.equal(w.bucket.content(".obsidian/app.json"), "{}");
    assert.equal(w.bucket.content("Notes/new.md"), "new");
    assert.equal(w.bucket.content("Notes/a.md"), "a", "a file that only the bucket has stays");
    assert.deepEqual(
      B.local.trashBin.filter((t) => t.fromRemote).map((t) => fromBytes(t.bytes)),
      ['{"from":"A"}']
    );
    const bidi = await sync(B);
    assertOk(bidi);
    assert.equal(B.local.content(".obsidian/app.json"), "{}");
    assert.equal(w.bucket.content(".obsidian/app.json"), "{}");
    assert.equal(B.local.content("Notes/a.md"), "a");
  });
});

// ---------------------------------------------------------------------------
// Identity changes (T-SC-05, T-SC-06, T-SC-07, A3, A14)
// ---------------------------------------------------------------------------

describe("sync/scenario: prefix switch incident (T-SC-05, S2)", () => {
  it("switching to an empty prefix deletes nothing; switching back adopts everything", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`notes/f${i}.md`] = `content ${i}`;
    const { w, A } = await twoDevices(files);
    const vault = w.bucket;
    const vault2 = w.newBucket({ prefix: "vault2/", marker: false });
    A.useBucket(vault2);
    const r1 = await sync(A);
    assertOk(r1);
    assert.deepEqual(localDeletions(r1), [], "zero local deletions");
    assert.equal(A.local.trashBin.length, 0, "zero trash");
    assert.equal(vault2.liveKeys().length, 30, "everything uploaded to vault2/");
    assert.ok(vault2.marker, "A3: the marker of an empty prefix is written");
    assert.equal(vault.liveKeys().length, 30, "vault/ untouched");
    assert.equal(vault.versions.length, 0);

    A.local.remove("notes/f0.md");
    A.useBucket(vault);
    const r2 = await sync(A);
    assertOk(r2);
    assert.deepEqual(remoteDeletes(r2), [], "no deletion after switching back");
    assert.equal(vault.content("notes/f0.md"), "content 0");
    assert.equal(A.local.content("notes/f0.md"), "content 0", "a deletion made under another identity comes back");
    assert.deepEqual(
      dataMutations(r2).map((c) => `${c.port}.${c.op}:${c.key}`),
      ["local.write:notes/f0.md"],
      "everything else adopted without transfer"
    );
    assertNoSilentLoss(A);
  });
});

describe("sync/scenario: remote emptied (T-SC-06, S3.3)", () => {
  it("aborts, the override does not bypass it; after a reset everything is uploaded", async () => {
    const { w, A } = await twoDevices({ "a.md": "a", "b.md": "b", "c/d.md": "d" });
    for (const k of w.bucket.liveKeys()) w.bucket.externalDelete(k);
    assertAbortedClean(await sync(A), "remote_empty_with_history");
    assertAbortedClean(await sync(A, { allowGuardOverride: true }), "remote_empty_with_history");
    await A.history.reset(A.vaultId);
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(w.bucket.liveKeys(), ["a.md", "b.md", "c/d.md"]);
  });
});

describe("sync/scenario: mostly-missing side (A5)", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) files[`f/${String(i).padStart(2, "0")}.md`] = `c${i}`;

  it("fewer than half the base keys on the remote: abort, not bypassable", async () => {
    const { w, A } = await twoDevices(files);
    for (let i = 0; i < 25; i++) w.bucket.externalDelete(`f/${String(i).padStart(2, "0")}.md`);
    assertAbortedClean(await sync(A), "remote_mostly_missing_with_history");
    assertAbortedClean(
      await sync(A, { allowGuardOverride: true, settings: { protectModifyPercentage: 100 } }),
      "remote_mostly_missing_with_history"
    );
  });

  it("fewer than half the base keys locally: abort, not bypassable", async () => {
    const { w, A } = await twoDevices(files);
    for (let i = 0; i < 25; i++) A.local.remove(`f/${String(i).padStart(2, "0")}.md`);
    assertAbortedClean(await sync(A, { allowGuardOverride: true, settings: { protectModifyPercentage: 100 } }), "local_mostly_missing_with_history");
    assert.equal(w.bucket.liveKeys().length, 40);
  });
});

describe("sync/scenario: encryption settings (T-SC-07, A3, A14)", () => {
  function encWorld(marker: boolean) {
    const w = new World({ encryption: "rclone-base64", password: "right", marker });
    w.bucket.seed("a.md", "a");
    w.bucket.seed("b/c.md", "c");
    return w;
  }

  it("marker present, wrong password: config_invalid, zero mutations", async () => {
    const w = encWorld(true);
    const A = w.device("A", { remote: { password: "wrong" } });
    A.local.put("local.md", "l");
    const run = await sync(A);
    assertAbortedClean(run, "config_invalid");
  });

  it("marker present, unencrypted configuration on an encrypted remote: config_invalid", async () => {
    const w = encWorld(true);
    const A = w.device("A", { remote: { encryption: "none", password: "" } });
    const run = await sync(A);
    assertAbortedClean(run, "config_invalid");
    assert.equal(A.local.files.size, 0);
  });

  it("marker present and matching: no marker rewrite", async () => {
    const w = encWorld(true);
    const A = w.device("A");
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(callsOf(run, "remote", "writeMarker"), []);
    assert.equal(A.local.content("b/c.md"), "c");
  });

  it("legacy remote without marker, wrong password (names do not decrypt): abort, no marker", async () => {
    const w = encWorld(false);
    const A = w.device("A", { remote: { password: "wrong" } });
    const run = await sync(A);
    // SPEC-AMBIGUITY: S3.2 names decrypt_failed for a name that cannot be decrypted, A3 names
    // config_invalid for the legacy path; either is accepted.
    assertAbortedClean(run, ["config_invalid", "decrypt_failed"]);
    assert.equal(w.bucket.marker, null);
  });

  it("legacy remote without marker, wrong password (names decrypt to junk): config_invalid", async () => {
    const w = encWorld(false);
    const A = w.device("A", { remote: { password: "wrong" } });
    A.remote.wrongCipherListing = "garbage";
    const run = await sync(A);
    assertAbortedClean(run, ["config_invalid", "decrypt_failed"]);
    assert.equal(w.bucket.marker, null);
    assert.equal(A.local.files.size, 0);
  });

  it("legacy remote without marker, no encryption configured on an encrypted remote: config_invalid", async () => {
    const w = encWorld(false);
    const A = w.device("A", { remote: { encryption: "none", password: "" } });
    A.local.put("mine.md", "m");
    const run = await sync(A);
    assertAbortedClean(run, "config_invalid");
    assert.equal(w.bucket.marker, null);
    assert.deepEqual(A.local.liveKeys(), ["mine.md"]);
  });

  it("legacy unencrypted remote without marker: config_invalid (A3: legacy needs an encrypting method)", async () => {
    // SPEC-AMBIGUITY: A3 lets a non-empty remote without marker continue only with an encrypting
    // method, so a legacy unencrypted remote aborts until a marker exists.
    const w = new World({ marker: false });
    w.bucket.seed("a.md", "a");
    const A = w.device("A");
    assertAbortedClean(await sync(A), "config_invalid");
  });

  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    it(`a password is set, but the remote is not in the RClone Crypt format, ${mode}: abort, nothing changes`, async () => {
      const w = new World({ marker: false });
      w.bucket.seed("a.md", "theirs");
      const A = w.device("A", { remote: { encryption: "rclone-base64", password: "pw" } });
      A.local.put("a.md", "mine");
      A.local.put("only-here.md", "l");
      assertAbortedClean(await sync(A, { mode }), "decrypt_failed");
      assert.equal(w.bucket.marker, null);
      assert.deepEqual(w.bucket.liveKeys(), ["a.md"]);
      assert.equal(w.bucket.content("a.md"), "theirs");
      assert.equal(A.local.content("a.md"), "mine");
    });
  }

  it("empty remote without marker: the marker is written, then the sync runs", async () => {
    const w = new World({ encryption: "rclone-base64", password: "pw", marker: false });
    const A = w.device("A");
    A.local.put("a.md", "a");
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(w.bucket.marker, { format: 1, encryption: "rclone-base64", check: checkFor("rclone-base64", "pw") });
    assert.equal(w.bucket.content("a.md"), "a");
  });

  it("legacy remote, right password, but a failed operation: the marker is not written", async () => {
    const w = encWorld(false);
    const A = w.device("A");
    A.local.put("up.md", "u");
    A.remote.failOp("write", () => true);
    const run = await sync(A);
    assert.notEqual(run.result.status, "ok");
    assert.equal(w.bucket.marker, null);
    A.remote.clearFaults();
    assertOk(await sync(A));
    assert.ok(w.bucket.marker);
  });

});

// ---------------------------------------------------------------------------
// Two devices (T-SC-08 to T-SC-10)
// ---------------------------------------------------------------------------

describe("sync/scenario: two devices (T-SC-08 to T-SC-10)", () => {
  it("T-SC-08 rename on A propagates as delete plus create", async () => {
    const { w, A, B } = await twoDevices({ "a.md": "text", "keep.md": "k" });
    w.clock.advance(5000);
    A.local.rename("a.md", "b.md");
    assertOk(await sync(A));
    assertOk(await sync(B));
    assert.equal(B.local.content("b.md"), "text");
    assert.equal(B.local.content("a.md"), undefined);
    assert.deepEqual(B.local.trashedContents("a.md"), ["text"]);
    assert.deepEqual(w.bucket.liveKeys(), ["b.md", "keep.md"]);
    assert.equal(w.bucket.versions.filter((v) => v.key === "a.md").length, 1);
  });

  for (const first of ["deleter", "editor"] as const) {
    it(`T-SC-09 edit against delete, ${first} syncs first: the edit survives everywhere`, async () => {
      const { w, A, B } = await twoDevices({ "x.md": "v1", "keep.md": "k" });
      w.clock.advance(5000);
      A.local.put("x.md", "edited on A");
      B.local.remove("x.md");
      const order: Device[] = first === "deleter" ? [B, A, B] : [A, B];
      for (const d of order) assertOk(await sync(d), d.name);
      assert.equal(A.local.content("x.md"), "edited on A");
      assert.equal(B.local.content("x.md"), "edited on A");
      assert.equal(w.bucket.content("x.md"), "edited on A");
      assertNoSilentLoss(A);
    });
  }

  it("T-SC-10 the user edits a file while it is being downloaded: the edit is kept, then uploaded", async () => {
    const { w, A } = await twoDevices({ "k.md": "v1", "other.md": "o" });
    w.clock.advance(5000);
    w.bucket.externalWrite("k.md", "remote v2");
    w.clock.advance(5000);
    A.local.onBeforeOp = once((op, key) => {
      if (op === "write" && key === "k.md") {
        w.clock.advance(3);
        A.local.put("k.md", "user edit during sync");
      }
    });
    const hook = A.local.onBeforeOp;
    A.local.onBeforeOp = (op, key) => {
      if (op === "write" && key === "k.md") hook(op, key);
    };
    const r1 = await sync(A);
    assert.equal(A.local.content("k.md"), "user edit during sync");
    assert.ok(skipReasons(r1, "k.md").includes("local_changed_during_sync"), describeRun(r1));
    assertNoSilentLoss(A, "after the run");
    A.local.clearFaults();
    w.clock.advance(1000);
    const r2 = await sync(A);
    assertOk(r2);
    assert.equal(w.bucket.content("k.md"), "user edit during sync");
    assertNoSilentLoss(A, "after the next run");
  });
});

// ---------------------------------------------------------------------------
// One-way end to end (T-SC-11, M5, A6)
// ---------------------------------------------------------------------------

type Side = "absent" | "new" | "same" | "chg" | "del";
interface OneWayCase {
  row: DecisionRow;
  L: Side;
  R: Side;
  eq?: boolean;
  /** After the one-way run. null = absent. */
  local: string | null;
  remote: string | null;
  trash?: string[];
  remoteLoserSaved?: string;
  base: "kept" | "pruned" | "set" | "none";
  skip?: string;
  /** After a following bidirectional run. */
  bidi: { local: string | null; remote: string | null; trash?: string[] };
}

const PULL_CASES: OneWayCase[] = [
  { row: "N1", L: "new", R: "absent", local: "L", remote: null, base: "none", skip: "local_only_in_pull", bidi: { local: "L", remote: "L" } },
  { row: "N2", L: "absent", R: "new", local: "R", remote: "R", base: "set", bidi: { local: "R", remote: "R" } },
  { row: "N3", L: "new", R: "new", eq: true, local: "EQ", remote: "EQ", base: "set", bidi: { local: "EQ", remote: "EQ" } },
  { row: "N4", L: "new", R: "new", local: "R", remote: "R", trash: ["L"], base: "set", bidi: { local: "R", remote: "R" } },
  { row: "B2", L: "chg", R: "same", local: "v1", remote: "v1", trash: ["L2"], base: "set", bidi: { local: "v1", remote: "v1" } },
  { row: "B3", L: "same", R: "chg", local: "R2", remote: "R2", base: "set", bidi: { local: "R2", remote: "R2" } },
  { row: "B5", L: "chg", R: "chg", local: "R2", remote: "R2", trash: ["L2"], base: "set", bidi: { local: "R2", remote: "R2" } },
  { row: "B6", L: "del", R: "same", local: "v1", remote: "v1", base: "set", bidi: { local: "v1", remote: "v1" } },
  { row: "B7", L: "del", R: "chg", local: "R2", remote: "R2", base: "set", bidi: { local: "R2", remote: "R2" } },
  { row: "B8", L: "same", R: "del", local: "v1", remote: null, base: "kept", skip: "source_delete_not_propagated", bidi: { local: null, remote: null, trash: ["v1"] } },
  { row: "B9", L: "chg", R: "del", local: "L2", remote: null, base: "kept", skip: "source_delete_not_propagated", bidi: { local: "L2", remote: "L2" } },
  { row: "B10", L: "del", R: "del", local: null, remote: null, base: "pruned", bidi: { local: null, remote: null } },
];

const PUSH_CASES: OneWayCase[] = [
  { row: "N1", L: "new", R: "absent", local: "L", remote: "L", base: "set", bidi: { local: "L", remote: "L" } },
  { row: "N2", L: "absent", R: "new", local: null, remote: "R", base: "none", skip: "remote_only_in_push", bidi: { local: "R", remote: "R" } },
  { row: "N3", L: "new", R: "new", eq: true, local: "EQ", remote: "EQ", base: "set", bidi: { local: "EQ", remote: "EQ" } },
  { row: "N4", L: "new", R: "new", local: "L", remote: "L", remoteLoserSaved: "R", base: "set", bidi: { local: "L", remote: "L" } },
  { row: "B2", L: "chg", R: "same", local: "L2", remote: "L2", base: "set", bidi: { local: "L2", remote: "L2" } },
  { row: "B3", L: "same", R: "chg", local: "v1", remote: "v1", remoteLoserSaved: "R2", base: "set", bidi: { local: "v1", remote: "v1" } },
  { row: "B5", L: "chg", R: "chg", local: "L2", remote: "L2", remoteLoserSaved: "R2", base: "set", bidi: { local: "L2", remote: "L2" } },
  { row: "B6", L: "del", R: "same", local: null, remote: "v1", base: "kept", skip: "source_delete_not_propagated", bidi: { local: null, remote: null } },
  { row: "B7", L: "del", R: "chg", local: null, remote: "R2", base: "kept", skip: "source_delete_not_propagated", bidi: { local: "R2", remote: "R2" } },
  { row: "B8", L: "same", R: "del", local: "v1", remote: "v1", base: "set", bidi: { local: "v1", remote: "v1" } },
  { row: "B9", L: "chg", R: "del", local: "L2", remote: "L2", base: "set", bidi: { local: "L2", remote: "L2" } },
  { row: "B10", L: "del", R: "del", local: null, remote: null, base: "pruned", bidi: { local: null, remote: null } },
];

async function buildRow(c: OneWayCase) {
  const w = new World();
  const A = w.device("A");
  const filler = { "f1.md": "1", "f2.md": "2", "f3.md": "3" };
  for (const [k, v] of Object.entries(filler)) A.local.put(k, v);
  const K = "row/k.md";
  if (c.row.startsWith("B")) A.local.put(K, "v1");
  await bootstrap(A);
  w.clock.advance(5000);
  if (c.row.startsWith("N")) {
    if (c.eq) {
      const t = w.clock.now();
      A.local.put(K, "EQ", t);
      w.bucket.seed(K, "EQ", { clientMtimeMs: t });
    } else {
      if (c.R === "new") w.bucket.seed(K, "R");
      w.clock.advance(1000);
      if (c.L === "new") A.local.put(K, "L");
    }
  } else {
    if (c.R === "chg") w.bucket.externalWrite(K, "R2");
    if (c.R === "del") w.bucket.externalDelete(K);
    w.clock.advance(1000);
    if (c.L === "chg") A.local.put(K, "L2");
    if (c.L === "del") A.local.remove(K);
  }
  return { w, A, K };
}

for (const [mode, cases] of [
  ["pull", PULL_CASES],
  ["push", PUSH_CASES],
] as [SyncMode, OneWayCase[]][]) {
  describe(`sync/scenario: ${mode} end to end, then bidirectional (T-SC-11, A21)`, () => {
    for (const c of cases) {
      it(`${c.row}`, async () => {
        const { w, A, K } = await buildRow(c);
        const before = A.base().get(K);
        const run = await sync(A, { mode });
        assertOk(run, `${mode} ${c.row}`);
        assertOneWay(run);
        assert.equal(item(run, K)?.row, c.row, "row");
        assert.equal(A.local.content(K) ?? null, c.local, "local after the one-way run");
        assert.equal(w.bucket.content(K) ?? null, c.remote, "remote after the one-way run");
        assert.deepEqual(A.local.trashedContents(K), c.trash ?? [], "trash after the one-way run");
        if (c.remoteLoserSaved) {
          assert.deepEqual(
            A.local.trashBin.filter((t) => t.fromRemote).map((t) => fromBytes(t.bytes)),
            [c.remoteLoserSaved],
            "A2: remote loser saved locally"
          );
        }
        if (c.skip) {
          assert.ok(skipReasons(run, K).includes(c.skip), `skip reason: ${skipReasons(run, K)}`);
        }
        const after = A.base().get(K);
        if (c.base === "kept") assert.deepEqual(after, before, "base kept");
        if (c.base === "pruned" || c.base === "none") assert.equal(after, undefined, "no base");
        if (c.base === "set") assert.ok(after, "base set");
        assertNoSilentLoss(A);

        w.clock.advance(5000);
        const bidi = await sync(A);
        assertOk(bidi, "bidirectional after");
        assert.equal(A.local.content(K) ?? null, c.bidi.local, "local after bidirectional");
        assert.equal(w.bucket.content(K) ?? null, c.bidi.remote, "remote after bidirectional");
        if (c.bidi.trash) {
          for (const t of c.bidi.trash) assert.ok(A.local.trashedContents(K).includes(t), `trash has ${t}`);
        }
        assertBaseConsistent(A);
        assertNoSilentLoss(A);
      });
    }
  });
}

describe("sync/scenario: an interrupted pull is not taken for a deletion (T-SC-11, A21)", () => {
  const K = "row/k.md";
  const PROGRAM = ".obsidian/plugins/notes/main.js";
  const updatedElsewhere = [PROGRAM];

  /** The local file was edited, the bucket was not. A pull is stopped while it replaces the file. */
  const stoppedPull = async (op: LocalOp) => {
    const { w, A } = await buildRow({ row: "B2", L: "chg", R: "same" } as OneWayCase);
    A.local.failOp(op, (key) => key === K);
    const run = await sync(A, { mode: "pull" });
    assert.equal(run.result.status, "partial", describeRun(run));
    A.local.clearFaults();
    w.clock.advance(5000);
    return { w, A };
  };

  it("stopped between moving the old file and renaming the new one: the file comes back", async () => {
    const { w, A } = await stoppedPull("write_after_trash");
    assert.equal(A.local.content(K), undefined);
    const next = await sync(A);
    assertOk(next);
    assert.deepEqual(remoteDeletes(next), []);
    assert.equal(w.bucket.content(K), "v1");
    assert.equal(A.local.content(K), "v1");
    assertBaseConsistent(A);
    assertNoSilentLoss(A);

    // and a deletion after that is one again
    w.clock.advance(5000);
    A.local.remove(K);
    assert.deepEqual(remoteDeletes(await sync(A)), [K]);
  });

  for (const op of ["write_rename", "write_replace"] as const) {
    it(`stopped before the old file is moved (${op}): the edit is still one`, async () => {
      const { w, A } = await stoppedPull(op);
      assert.equal(A.local.content(K), "L2");
      const next = await sync(A);
      assertOk(next);
      assert.equal(item(next, K)?.row, "B2");
      assert.equal(w.bucket.content(K), "L2");
      assertBaseConsistent(A);
    });
  }

  it("an edit after a pull stays, also where a written file does not keep its date", async () => {
    const { w, A } = await buildRow({ row: "B2", L: "chg", R: "same" } as OneWayCase);
    A.local.ignoreMtimeOnWrite = true;
    assertOk(await sync(A, { mode: "pull" }));
    assert.equal(A.local.content(K), "v1");
    w.clock.advance(5000);
    A.local.put(K, "edited after the pull");
    assertOk(await sync(A));
    assert.equal(w.bucket.content(K), "edited after the pull");
    assertNoSilentLoss(A);
  });

  it("a program file that BRAT updates stays in the bucket", async () => {
    const w = new World();
    const A = w.device("A");
    for (const k of ["f1.md", "f2.md", "f3.md"]) A.local.put(k, k);
    A.local.put(PROGRAM, "version 1");
    A.settings.syncConfigDir = true;
    await bootstrap(A);
    w.clock.advance(5000);
    w.bucket.externalWrite(PROGRAM, "version 2");
    A.local.failOp("write_after_trash", (key) => key === PROGRAM);
    const run = await sync(A, { mode: "pull", updatedElsewhere });
    assert.equal(run.result.status, "partial", describeRun(run));
    A.local.clearFaults();
    w.clock.advance(5000);
    const next = await sync(A, { updatedElsewhere });
    assertOk(next);
    assert.deepEqual(remoteDeletes(next), []);
    assert.equal(A.local.content(PROGRAM), "version 2");
  });
});

// ---------------------------------------------------------------------------
// Guard (T-SC-12)
// ---------------------------------------------------------------------------

describe("sync/scenario: mass-change guard (T-SC-12, S4)", function () {
  this.timeout(120_000);

  it("400 of 3,625 local deletions at p = 10: abort; automatic override refused; manual override runs", async () => {
    const w = new World();
    const A = w.device("A");
    for (let i = 0; i < 3625; i++) A.local.put(`v/${String(i % 50)}/n${i}.md`, `c${i}`);
    await bootstrap(A);
    const victims = A.local.liveKeys().slice(0, 400);
    for (const k of victims) A.local.remove(k);
    const r1 = await sync(A);
    assertAbortedClean(r1, "guard_tripped");
    assert.equal(r1.result.guard?.m, 400);
    assert.equal(r1.result.guard?.d, 3625);
    assert.equal(r1.result.guard?.p, 10);
    assert.equal(r1.result.guard?.tripped, true);
    assert.ok(Math.abs((r1.result.guard?.percent ?? 0) - (100 * 400) / 3625) < 0.01);
    const r2 = await sync(A, { trigger: "auto", allowGuardOverride: true });
    assertAbortedClean(r2, "guard_tripped", "automatic run with override");
    const r3 = await sync(A, { trigger: "manual", allowGuardOverride: true });
    assertOk(r3, "manual override");
    assert.equal(remoteDeletes(r3).length, 400);
    assert.equal(r3.result.guard?.overridden, true);
    const r4 = await sync(A);
    assertOk(r4, "the override is not persisted, and nothing is left to trip it");
  });
});

// ---------------------------------------------------------------------------
// Own plugin folder (S7, A12)
// ---------------------------------------------------------------------------

describe("sync/scenario: the plugin's own folder is never transferred (S7, T-SK-05, A12)", () => {
  for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
    it(`${mode}: no port call names a key under the own plugin folder`, async () => {
      const w = new World();
      const A = w.device("A", { settings: { syncConfigDir: true } });
      A.local.put(`${OWN_PLUGIN_DIR}data.json`, '{"secret":"local"}');
      A.local.put(`${OWN_PLUGIN_DIR}main.js`, "code");
      A.local.put(`${OWN_PLUGIN_DIR}device-id`, "id-1");
      A.local.put(".obsidian/app.json", "{}");
      w.bucket.seed(`${OWN_PLUGIN_DIR}data.json`, '{"secret":"old plugin"}');
      w.bucket.seed(`${OWN_PLUGIN_DIR}manifest.json`, "{}");
      const r1 = await sync(A, { mode });
      assertOk(r1);
      w.clock.advance(5000);
      A.local.put(`${OWN_PLUGIN_DIR}data.json`, '{"secret":"changed"}');
      const r2 = await sync(A, { mode });
      for (const r of [r1, r2]) {
        const touching = r.calls.filter((c) => (c.key ?? "").startsWith(OWN_PLUGIN_DIR));
        assert.deepEqual(touching.map((c) => `${c.port}.${c.op}:${c.key}`), []);
      }
      assert.equal(w.bucket.content(`${OWN_PLUGIN_DIR}data.json`), '{"secret":"old plugin"}');
      assert.equal(A.local.content(`${OWN_PLUGIN_DIR}data.json`), '{"secret":"changed"}');
      assert.equal(A.local.content(`${OWN_PLUGIN_DIR}manifest.json`), undefined);
    });
  }
});

// ---------------------------------------------------------------------------
// Atomic local writes (A1)
// ---------------------------------------------------------------------------

describe("sync/scenario: atomic local writes (A1)", () => {
  it("a torn write leaves the target intact and the temp file unsynced; the next run completes", async () => {
    const { w, A } = await twoDevices({ "k.md": "v1", "o.md": "o" });
    w.clock.advance(5000);
    w.bucket.externalWrite("k.md", "v2");
    A.local.failOp("write_rename", (k) => k === "k.md");
    const r1 = await sync(A);
    assert.notEqual(r1.result.status, "ok");
    assert.equal(A.local.content("k.md"), "v1", "target untouched");
    assert.equal(A.local.tempFiles().length, 1, "the temp file is left behind");
    A.local.clearFaults();
    w.clock.advance(1000);
    const r2 = await sync(A);
    assertOk(r2);
    assert.equal(A.local.content("k.md"), "v2");
    assert.ok(!w.bucket.liveKeys().some((k) => k.includes(".rs-tmp-")), "temp file never uploaded");
    assertNoSilentLoss(A);
  });

  for (const sameSize of [false, true]) {
    it(`a save right after the engine's write (${sameSize ? "same size" : "other size"}) is not recorded as synced`, async () => {
      const { w, A } = await twoDevices({ "k.md": "v1", "o.md": "o" });
      w.clock.advance(5000);
      w.bucket.externalWrite("k.md", "remote-2");
      w.clock.advance(5000);
      const userText = sameSize ? "remote-X" : "the user typed more text";
      A.local.onAfterWrite = once((key: string) => {
        if (key !== "k.md") return;
        w.clock.advance(7);
        A.local.put("k.md", userText);
      });
      const hook = A.local.onAfterWrite;
      A.local.onAfterWrite = (key: string) => {
        if (key === "k.md") hook(key);
      };
      await sync(A);
      assert.equal(A.local.content("k.md"), userText);
      A.local.clearFaults();
      w.clock.advance(1000);
      const r2 = await sync(A);
      assertOk(r2);
      assert.equal(w.bucket.content("k.md"), userText, "the user's save reaches the remote");
      assertNoSilentLoss(A);
      assertBaseConsistent(A);
    });
  }
});
