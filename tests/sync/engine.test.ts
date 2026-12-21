/**
 * Engine tests through runSync with the fakes (DESIGN.md 16.2: probes T-PR-02 to T-PR-05,
 * executor T-EX-01 to T-EX-13, history T-HI-01 to T-HI-04), amended by AMENDMENTS-1:
 * A2 (remote losers to the local trash), A4 (identity-tagged base), A7 (probe results persist,
 * per-key probe failures), A8 (per-key first sync, repeated-skip warning), A9 (ETag
 * normalisation, PUT without ETag), A13 (millisecond quick check, byte compare), A14 (openssl
 * aborts), A15 (iCloud placeholder).
 */
import { strict as assert } from "assert";
import { canonicalIdentity } from "../../src/sync/identity";
import type { SyncPhase } from "../../src/sync/types";
import { FakePortError, HOUR, MiB, World, normEtag, toBytes } from "./fakes";
import {
  anyMutations,
  assertAbortedClean,
  assertBaseConsistent,
  assertNoSilentLoss,
  assertOk,
  bootstrap,
  callsOf,
  dataMutations,
  describeRun,
  item,
  localWrites,
  nonNoopItems,
  remoteDeletes,
  remoteReads,
  remoteWrites,
  skipReasons,
  sync,
} from "./harness";

const M = Date.UTC(2025, 5, 1, 8, 30, 15, 123); // a millisecond-precision mtime

async function inSync(files: Record<string, string>) {
  const w = new World();
  const A = w.device("A");
  for (const [k, v] of Object.entries(files)) A.local.put(k, v);
  await bootstrap(A);
  return { w, A };
}

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (!done) {
      done = true;
      fn();
    }
  };
}

// ---------------------------------------------------------------------------
// Identity (T-HI-01)
// ---------------------------------------------------------------------------

describe("sync/identity: canonicalIdentity (T-HI-01)", () => {
  const raw = (o: Partial<Parameters<typeof canonicalIdentity>[0]> = {}) =>
    canonicalIdentity({
      endpoint: "https://s3.example.com",
      bucket: "bucket",
      prefix: "vault/",
      password: "pw",
      encryptionMethod: "rclone-base64",
      ...o,
    });

  it("endpoint: scheme added, lower-cased, trimmed, trailing / removed", () => {
    const ref = raw();
    assert.equal(ref.endpoint, "https://s3.example.com");
    assert.equal(ref.kind, "s3");
    for (const e of ["s3.example.com", "https://S3.example.com/", "  https://s3.example.com  ", "HTTPS://S3.EXAMPLE.COM"]) {
      assert.equal(raw({ endpoint: e }).endpoint, ref.endpoint, e);
    }
  });

  it("prefix: vault, /vault/ and vault/ are equal; empty stays empty", () => {
    for (const p of ["vault", "/vault/", "vault/", "/vault"]) assert.equal(raw({ prefix: p }).prefix, "vault/", p);
    assert.equal(raw({ prefix: "" }).prefix, "");
    assert.equal(raw({ prefix: "a/b" }).prefix, "a/b/");
    assert.notEqual(raw({ prefix: "" }).prefix, raw({ prefix: "vault/" }).prefix);
  });

  it("bucket is trimmed", () => {
    assert.equal(raw({ bucket: "  bucket " }).bucket, "bucket");
  });

  it("encryption: empty password gives none; a password gives the method", () => {
    assert.equal(raw({ password: "" }).encryption, "none");
    assert.equal(raw({ password: "" , encryptionMethod: "openssl-base64" }).encryption, "none");
    assert.equal(raw().encryption, "rclone-base64");
    assert.equal(raw({ encryptionMethod: "openssl-base64" }).encryption, "openssl-base64");
  });

  it("the identity carries no secret", () => {
    const id = raw({ password: "super-secret-pw" });
    assert.ok(!JSON.stringify(id).includes("super-secret-pw"));
  });
});

// ---------------------------------------------------------------------------
// Probes (T-PR-02 to T-PR-05, A7, A13, A15)
// ---------------------------------------------------------------------------

describe("sync/engine: equality probe (T-PR-02, T-PR-03, A13)", () => {
  it("same size and identical millisecond client mtime: adopt by quick_client_mtime, no GET", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("a.md", "same content", M);
    w.bucket.seed("a.md", "same content", { clientMtimeMs: M });
    const run = await sync(A);
    assertOk(run);
    assert.equal(item(run, "a.md")?.action, "adopt");
    assert.equal(item(run, "a.md")?.equalBy, "quick_client_mtime");
    assert.deepEqual(remoteReads(run), [], "no GET");
    assert.deepEqual(dataMutations(run), []);
    assert.ok(A.base().has("a.md"));
  });

  it("A13: client mtime equal only to the second: byte compare (GET), adopt by bytes", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("a.md", "same content", M);
    w.bucket.seed("a.md", "same content", { clientMtimeMs: Math.floor(M / 1000) * 1000 });
    const run = await sync(A);
    assertOk(run);
    assert.equal(item(run, "a.md")?.action, "adopt");
    assert.equal(item(run, "a.md")?.equalBy, "bytes");
    assert.deepEqual(remoteReads(run), ["a.md"]);
    assert.deepEqual(dataMutations(run), []);
  });

  it("A13: same size and same server second but different bytes is not equal (remote wins, local to trash)", async () => {
    const w = new World();
    const A = w.device("A");
    const lm = Math.floor(M / 1000) * 1000;
    A.local.put("a.md", "aaaa-local", lm + 400);
    w.bucket.seed("a.md", "bbbb-remot", { clientMtimeMs: null, lastModifiedMs: lm });
    // Client mtime known only to the second (old uploads, rclone): equal second, not equal ms.
    A.local.put("b.md", "cccc-local", lm + 250);
    w.bucket.seed("b.md", "dddd-remot", { clientMtimeMs: lm, lastModifiedMs: lm });
    const run = await sync(A);
    assertOk(run);
    for (const k of ["a.md", "b.md"]) {
      assert.notEqual(item(run, k)?.action, "adopt", `${k} must not be adopted on time alone`);
      assert.equal(item(run, k)?.action, "download_overwrite", k);
      assert.equal(item(run, k)?.trashLocalFirst, true, k);
    }
    assert.equal(A.local.content("a.md"), "bbbb-remot");
    assert.equal(A.local.content("b.md"), "dddd-remot");
    assert.deepEqual(A.local.trashedContents("a.md"), ["aaaa-local"]);
    assert.deepEqual(A.local.trashedContents("b.md"), ["cccc-local"]);
    assertNoSilentLoss(A);
  });

  it("A13: equal bytes with only second-precision server time are adopted by bytes, never by quick_last_modified", async () => {
    const w = new World();
    const A = w.device("A");
    const lm = Math.floor(M / 1000) * 1000;
    A.local.put("a.md", "identical", lm + 999);
    w.bucket.seed("a.md", "identical", { clientMtimeMs: null, lastModifiedMs: lm });
    const run = await sync(A);
    assertOk(run);
    assert.equal(item(run, "a.md")?.action, "adopt");
    assert.equal(item(run, "a.md")?.equalBy, "bytes");
    assert.deepEqual(dataMutations(run), []);
  });

  it("B4: both sides changed to equal bytes: adopt, no transfer", async () => {
    const { w, A } = await inSync({ "k.md": "v1" });
    w.clock.advance(5000);
    A.local.put("k.md", "v2-equal");
    w.clock.advance(7000);
    w.bucket.externalWrite("k.md", "v2-equal");
    const run = await sync(A);
    assertOk(run);
    assert.equal(item(run, "k.md")?.row, "B4");
    assert.equal(item(run, "k.md")?.action, "adopt");
    assert.deepEqual(remoteWrites(run), []);
    assert.deepEqual(localWrites(run), []);
    assertBaseConsistent(A);
  });

  it("a remote change seen by the probe (HEAD or GET token mismatch) skips the key with remote_changed_during_sync", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("k.md", "local");
    w.bucket.seed("k.md", "remote-1");
    const bump = once(() => w.bucket.externalWrite("k.md", "remote-2"));
    A.remote.onBeforeOp = (op, key) => {
      if ((op === "head" || op === "read") && key === "k.md") bump();
    };
    const run = await sync(A);
    assert.ok(skipReasons(run, "k.md").includes("remote_changed_during_sync"), describeRun(run));
    assert.equal(A.local.content("k.md"), "local");
    assert.equal(w.bucket.content("k.md"), "remote-2");
    assert.ok(!A.base().has("k.md"));
    assertNoSilentLoss(A);
  });
});

describe("sync/engine: absence confirmation (T-PR-04, S1.2, A15)", () => {
  const files = { "a.md": "a", "b.md": "b", "x/c.md": "c", "x/d.md": "d" };

  it("a partially loaded vault (local listing misses a file) aborts local_listing_inconsistent", async () => {
    const { w, A } = await inSync(files);
    A.local.hideFromList(["b.md"]);
    const run = await sync(A);
    assertAbortedClean(run, "local_listing_inconsistent");
    assert.equal(w.bucket.content("b.md"), "b");
  });

  it("a remote listing that misses an object HEAD finds aborts remote_listing_inconsistent", async () => {
    const { A } = await inSync(files);
    A.remote.hideFromList(["b.md"]);
    const run = await sync(A);
    assertAbortedClean(run, "remote_listing_inconsistent");
    assert.equal(A.local.content("b.md"), "b");
  });

  it("A15: an iCloud placeholder sibling counts as present: no remote deletion", async () => {
    const { w, A } = await inSync(files);
    A.local.evictToICloud("x/c.md");
    const run = await sync(A);
    // SPEC-AMBIGUITY: A15 says the placeholder "counts as present"; with S1.2 a present file
    // during absence confirmation means an inconsistent listing, so the run aborts.
    assertAbortedClean(run, "local_listing_inconsistent");
    assert.equal(w.bucket.content("x/c.md"), "c");
  });
});

describe("sync/engine: probe failures (T-PR-05, A7)", () => {
  it("a failing probe skips only its key (probe_failed); the run continues", async () => {
    const w = new World();
    const A = w.device("A");
    for (const k of ["p1.md", "p2.md"]) {
      A.local.put(k, `same ${k}`, M);
      w.bucket.seed(k, `same ${k}`, { clientMtimeMs: M });
    }
    // Same size, different client mtime: only a byte compare can decide, and it fails.
    A.local.put("diff.md", "local diff!", M);
    w.bucket.seed("diff.md", "remote diff", { clientMtimeMs: M + 5 });
    A.local.put("new.md", "only local");
    const failing = (k?: string) => k === "p1.md" || k === "diff.md";
    A.remote.failOp("head", failing);
    A.remote.failOp("read", failing);
    const run = await sync(A);
    assert.notEqual(run.result.status, "aborted", describeRun(run));
    assert.notEqual(run.result.status, "ok", "a probe failure counts as a failure (DESIGN.md 4.6)");
    assert.equal(run.result.firstSyncCompleted, false);
    for (const k of ["p1.md", "diff.md"]) {
      assert.ok(skipReasons(run, k).includes("probe_failed"), `${k}: ${skipReasons(run, k)}`);
      assert.ok(!A.base().has(k), `${k}: no base`);
    }
    assert.equal(A.local.content("diff.md"), "local diff!");
    assert.equal(w.bucket.content("diff.md"), "remote diff");
    assert.ok(A.base().has("p2.md"), "the other probe was adopted");
    assert.equal(w.bucket.content("new.md"), "only local", "other work continues");
  });

  it("more than 50 probe failures abort with too_many_failures after adopting what was proved", async () => {
    const w = new World();
    const A = w.device("A");
    for (let i = 0; i < 60; i++) {
      const k = `f/${String(i).padStart(2, "0")}.md`;
      A.local.put(k, `x${i}`, M);
      w.bucket.seed(k, `x${i}`, { clientMtimeMs: M });
    }
    for (let i = 0; i < 10; i++) {
      const k = `ok/${i}.md`;
      A.local.put(k, `y${i}`, M);
      w.bucket.seed(k, `y${i}`, { clientMtimeMs: M });
    }
    const failing = (k?: string) => (k ?? "").startsWith("f/");
    A.remote.failOp("head", failing);
    A.remote.failOp("read", failing);
    const run = await sync(A);
    assert.equal(run.result.abortReason, "too_many_failures", describeRun(run));
    assert.deepEqual(dataMutations(run), []);
    for (let i = 0; i < 10; i++) assert.ok(A.base().has(`ok/${i}.md`), `ok/${i}.md adopted (A7)`);
  });
});

// ---------------------------------------------------------------------------
// Executor (T-EX-01 to T-EX-13)
// ---------------------------------------------------------------------------

describe("sync/engine: execution order and partial failure (T-EX-01, S5.3)", () => {
  async function setup() {
    const { w, A } = await inSync({ "up.md": "u1", "dn.md": "d1", "rmR.md": "r1", "rmL.md": "l1", "keep.md": "k" });
    w.clock.advance(5000);
    A.local.put("up.md", "u2");
    A.local.put("new.md", "n");
    w.bucket.externalWrite("dn.md", "d2");
    A.local.remove("rmR.md");
    w.bucket.externalDelete("rmL.md");
    return { w, A };
  }

  it("uploads, then downloads, then remote deletions, then local deletions", async () => {
    const { w, A } = await setup();
    const run = await sync(A);
    assertOk(run);
    const seqs = (pred: (c: (typeof run.calls)[number]) => boolean) => run.calls.filter((c) => c.ok && pred(c)).map((c) => c.seq);
    const g1 = seqs((c) => c.port === "remote" && c.op === "write");
    const g2 = seqs((c) => c.port === "local" && c.op === "write");
    const g3 = seqs((c) => c.port === "remote" && c.op === "delete");
    const g4 = seqs((c) => c.port === "local" && c.op === "trash" && c.key === "rmL.md");
    assert.equal(g1.length, 2);
    assert.equal(g2.length, 1);
    assert.equal(g3.length, 1);
    assert.equal(g4.length, 1);
    assert.ok(Math.max(...g1) < Math.min(...g2), "G1 before G2");
    assert.ok(Math.max(...g2) < Math.min(...g3), "G2 before G3");
    assert.ok(Math.max(...g3) < Math.min(...g4), "G3 before G4");
    assert.equal(w.bucket.content("up.md"), "u2");
    assert.equal(A.local.content("dn.md"), "d2");
    assert.equal(w.bucket.content("rmR.md"), undefined);
    assert.equal(A.local.content("rmL.md"), undefined);
    assert.deepEqual(A.local.trashedContents("rmL.md"), ["l1"], "S6.2: local deletion goes to the trash");
    assertBaseConsistent(A);
  });

  it("a failed upload blocks every deletion of the run; the next run performs them", async () => {
    const { w, A } = await setup();
    A.remote.failOp("write", (k) => k === "up.md");
    const run = await sync(A);
    assert.equal(run.result.status, "partial", describeRun(run));
    assert.deepEqual(remoteDeletes(run), []);
    assert.equal(A.local.content("rmL.md"), "l1");
    assert.equal(w.bucket.content("rmR.md"), "r1");
    assert.equal(run.result.failures.length, 1);
    assert.equal(run.result.failures[0].key, "up.md");
    assert.equal(run.result.failures[0].kind, "network");
    A.remote.clearFaults();
    const again = await sync(A);
    assertOk(again);
    assert.equal(w.bucket.content("rmR.md"), undefined);
    assert.equal(A.local.content("rmL.md"), undefined);
    assert.equal(w.bucket.content("up.md"), "u2");
  });
});

describe("sync/engine: concurrency and byte budget (T-EX-02)", () => {
  const slow = () => new Promise<void>((r) => setImmediate(() => setImmediate(() => setImmediate(r))));

  it("at most `concurrency` transfers in flight", async () => {
    const w = new World();
    const A = w.device("A", { settings: { concurrency: 3 } });
    for (let i = 0; i < 20; i++) A.local.put(`n/${i}.md`, `content ${i}`);
    A.remote.latency = slow;
    const run = await sync(A);
    assertOk(run);
    assert.ok(w.bucket.maxInFlight <= 3, `max in flight ${w.bucket.maxInFlight}`);
    assert.equal(remoteWrites(run).length, 20);
  });

  it("in-flight bytes stay within 64 MiB; a 100 MiB file runs alone", async () => {
    const w = new World();
    const A = w.device("A", { settings: { concurrency: 5 } });
    for (let i = 0; i < 8; i++) A.local.put(`big/${i}.bin`, new ArrayBuffer(20 * MiB));
    A.local.put("huge.bin", new ArrayBuffer(100 * MiB));
    for (let i = 0; i < 4; i++) A.local.put(`small/${i}.md`, `s${i}`);
    A.remote.latency = slow;
    const run = await sync(A);
    assertOk(run);
    const huge = w.bucket.transfers.find((t) => t.key === "huge.bin");
    assert.ok(huge);
    for (const t of w.bucket.transfers) {
      if (t === huge) continue;
      const overlap = t.startTick < huge.endTick && huge.startTick < t.endTick;
      assert.ok(!overlap, `${t.key} overlaps the 100 MiB transfer`);
    }
    const others = w.bucket.transfers.filter((t) => t !== huge);
    let maxBytes = 0;
    for (const t of others) {
      const concurrent = others.filter((u) => u.startTick <= t.startTick && t.startTick < u.endTick);
      maxBytes = Math.max(maxBytes, concurrent.reduce((s, u) => s + u.bytes, 0));
    }
    assert.ok(maxBytes <= 64 * MiB, `in-flight bytes ${maxBytes / MiB} MiB`);
  });
});

describe("sync/engine: pre-checks (T-EX-03, T-EX-04, S10, A1)", () => {
  it("a local change after listing skips up and dn with local_changed_during_sync", async () => {
    const { w, A } = await inSync({ "up.md": "u1", "dn.md": "d1", "keep.md": "k" });
    w.clock.advance(5000);
    A.local.put("up.md", "u2");
    w.bucket.externalWrite("dn.md", "d2");
    const base = A.base();
    A.local.onAfterList = once(() => {
      w.clock.advance(10);
      A.local.put("up.md", "user-up");
      A.local.put("dn.md", "user-dn-edit");
    });
    const run = await sync(A);
    for (const k of ["up.md", "dn.md"]) {
      assert.ok(skipReasons(run, k).includes("local_changed_during_sync"), `${k}: ${skipReasons(run, k)}`);
      assert.deepEqual(A.base().get(k), base.get(k), `${k}: base untouched`);
    }
    assert.equal(w.bucket.content("up.md"), "u1", "no upload of a stale read");
    assert.equal(A.local.content("dn.md"), "user-dn-edit");
    assertNoSilentLoss(A);
  });

  it("a local change after listing skips rm-L with local_changed_during_sync", async () => {
    const { w, A } = await inSync({ "rmL.md": "l1", "keep.md": "k" });
    w.bucket.externalDelete("rmL.md");
    const base = A.base();
    A.local.onAfterList = once(() => {
      w.clock.advance(10);
      A.local.put("rmL.md", "user-rm-edit");
    });
    const run = await sync(A);
    assert.ok(skipReasons(run, "rmL.md").includes("local_changed_during_sync"), describeRun(run));
    assert.deepEqual(A.base().get("rmL.md"), base.get("rmL.md"));
    assert.equal(A.local.content("rmL.md"), "user-rm-edit");
    assert.deepEqual(A.local.trashedContents("rmL.md"), []);
  });

  it("a remote change after listing skips up+, up! and dn with remote_changed_during_sync", async () => {
    const { w, A } = await inSync({ "u.md": "u1", "d.md": "d1", "keep.md": "k" });
    w.clock.advance(5000);
    A.local.put("n.md", "local-new");
    A.local.put("u.md", "u2");
    w.bucket.externalWrite("d.md", "d2");
    const base = A.base();
    A.remote.onAfterList = once(() => {
      w.bucket.externalWrite("n.md", "C-n");
      w.bucket.externalWrite("u.md", "C-u");
      w.bucket.externalWrite("d.md", "C-d3");
    });
    const run = await sync(A);
    for (const k of ["n.md", "u.md", "d.md"]) {
      assert.ok(skipReasons(run, k).includes("remote_changed_during_sync"), `${k}: ${skipReasons(run, k)}`);
      assert.deepEqual(A.base().get(k), base.get(k), `${k}: base untouched`);
    }
    assert.equal(w.bucket.content("n.md"), "C-n");
    assert.equal(w.bucket.content("u.md"), "C-u");
    assert.equal(A.local.content("d.md"), "d1");
    assert.equal(A.local.content("u.md"), "u2");
    assertNoSilentLoss(A);
  });

  it("a remote change after listing skips rm-R with remote_changed_during_sync", async () => {
    const { w, A } = await inSync({ "r.md": "r1", "keep.md": "k" });
    A.local.remove("r.md");
    const base = A.base();
    A.remote.onAfterList = once(() => {
      w.bucket.externalWrite("r.md", "C-r");
    });
    const run = await sync(A);
    assert.ok(skipReasons(run, "r.md").includes("remote_changed_during_sync"), describeRun(run));
    assert.deepEqual(A.base().get("r.md"), base.get("r.md"));
    assert.equal(w.bucket.content("r.md"), "C-r");
    assertNoSilentLoss(A);
  });

  it("S5.3: a runtime skip of a transfer blocks the run's deletions", async () => {
    const { w, A } = await inSync({ "up.md": "u1", "rmL.md": "l1", "rmR.md": "r1", "keep.md": "k" });
    w.clock.advance(5000);
    A.local.put("up.md", "u2");
    w.bucket.externalDelete("rmL.md");
    A.local.remove("rmR.md");
    A.local.onAfterList = once(() => {
      w.clock.advance(10);
      A.local.put("up.md", "u3");
    });
    const run = await sync(A);
    assert.ok(skipReasons(run, "up.md").includes("local_changed_during_sync"));
    assert.deepEqual(remoteDeletes(run), []);
    assert.equal(A.local.content("rmL.md"), "l1");
    assert.equal(w.bucket.content("rmR.md"), "r1");
  });
});

describe("sync/engine: trash and write avoidance (T-EX-05, T-EX-06, S6)", () => {
  it("remote wins a conflict: remote read first, the local loser is in the trash", async () => {
    const { w, A } = await inSync({ "k.md": "v1" });
    w.clock.advance(5000);
    A.local.put("k.md", "local-2");
    w.clock.advance(5000);
    w.bucket.externalWrite("k.md", "remote-2");
    const run = await sync(A);
    assertOk(run);
    assert.equal(item(run, "k.md")?.action, "download_overwrite");
    assert.equal(A.local.content("k.md"), "remote-2");
    assert.deepEqual(A.local.trashedContents("k.md"), ["local-2"]);
    const readSeq = Math.min(...callsOf(run, "remote", "read", true).filter((c) => c.key === "k.md").map((c) => c.seq));
    const writeSeq = callsOf(run, "local", "write", true).find((c) => c.key === "k.md")?.seq as number;
    assert.ok(readSeq < writeSeq, "content downloaded before the local file is touched");
    assert.equal(run.result.conflicts.length, 1);
    assert.equal(run.result.conflicts[0].winner, "remote");
    assertNoSilentLoss(A);
  });

  it("dn! with identical bytes writes nothing and updates the base", async () => {
    const { w, A } = await inSync({ "k.md": "same" });
    w.clock.advance(5000);
    const obj = w.bucket.externalWrite("k.md", "same");
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(localWrites(run), []);
    assert.deepEqual(callsOf(run, "local", "trash"), []);
    assert.equal(normEtag(A.base().get("k.md")?.remote.token as string), obj.etag);
  });
});

describe("sync/engine: base records only after success (T-EX-07, S5.1, M6)", () => {
  it("one failed upload of six: the five others update their base, the failed one keeps its own", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 6; i++) files[`u${i}.md`] = `v1-${i}`;
    const { w, A } = await inSync(files);
    w.clock.advance(5000);
    for (let i = 1; i <= 6; i++) A.local.put(`u${i}.md`, `v2-${i}`);
    const before = A.base();
    A.remote.failOp("write", 3);
    const run = await sync(A);
    const failed = callsOf(run, "remote", "write", false).map((c) => c.key);
    assert.equal(failed.length, 1);
    const after = A.base();
    let changed = 0;
    for (let i = 1; i <= 6; i++) {
      const k = `u${i}.md`;
      if (k === failed[0]) assert.deepEqual(after.get(k), before.get(k), "failed key keeps its base");
      else {
        assert.notDeepEqual(after.get(k), before.get(k), `${k} base updated`);
        changed++;
      }
    }
    assert.equal(changed, 5);
  });

  it("a one-way skip never touches the base", async () => {
    const { w, A } = await inSync({ "k.md": "v1" });
    w.clock.advance(5000);
    A.local.put("k.md", "v2");
    const before = A.base().get("k.md");
    const run = await sync(A, { mode: "pull" });
    assertOk(run);
    assert.ok(skipReasons(run, "k.md").includes("local_change_not_pushed"));
    assert.deepEqual(A.base().get("k.md"), before);
  });
});

describe("sync/engine: circuit breaker, cancellation, run lock (T-EX-08, S12)", () => {
  it("stops starting operations after 10 consecutive failures", async () => {
    const w = new World();
    const A = w.device("A", { settings: { concurrency: 1 } });
    for (let i = 0; i < 15; i++) A.local.put(`n/${String(i).padStart(2, "0")}.md`, `c${i}`);
    A.remote.failOp("write", () => true);
    const run = await sync(A);
    assert.equal(run.result.status, "partial", describeRun(run));
    assert.equal(callsOf(run, "remote", "write").length, 10);
  });

  it("an aborted signal starts no operation", async () => {
    const w = new World();
    const A = w.device("A");
    for (let i = 0; i < 5; i++) A.local.put(`n/${i}.md`, `c${i}`);
    const ctl = new AbortController();
    ctl.abort();
    const run = await sync(A, { signal: ctl.signal });
    assert.notEqual(run.result.status, "ok");
    assert.deepEqual(dataMutations(run), []);
  });

  it("a second concurrent run on the same vault is rejected without side effects", async () => {
    const w = new World();
    const A = w.device("A");
    for (let i = 0; i < 5; i++) A.local.put(`n/${i}.md`, `c${i}`);
    // SPEC-AMBIGUITY: DESIGN.md 9.6 puts the lock in the plugin; T-EX-08 asks it of runSync.
    const [r1, r2] = await Promise.all([sync(A), sync(A)]);
    assert.deepEqual([r1.result.status, r2.result.status].sort(), ["ok", "rejected_already_running"]);
    assert.equal(w.bucket.objects.size, 5);
  });
});

describe("sync/engine: folder clean-up (T-EX-09)", () => {
  it("folders emptied by rm-L are removed upwards; others, the root and configDir stay", async () => {
    const { w, A } = await inSync({ "x/y/z.md": "z", "p/q/r.md": "r", "p/other.md": "o", "solo.md": "s" });
    A.local.mkdir(".obsidian");
    A.local.mkdir("empty-by-user");
    w.bucket.externalDelete("x/y/z.md");
    w.bucket.externalDelete("p/q/r.md");
    const run = await sync(A);
    assertOk(run);
    for (const f of ["x/y/", "x/", "p/q/"]) assert.ok(!A.local.folders.has(f), `${f} removed`);
    for (const f of ["p/", ".obsidian/", "empty-by-user/"]) assert.ok(A.local.folders.has(f), `${f} kept`);
  });
});

describe("sync/engine: first-sync flags (T-EX-10, A8)", () => {
  it("firstSync is set on the first run only; firstSyncCompleted needs an ok run", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("a.md", "a");
    const r1 = await sync(A);
    assertOk(r1);
    assert.equal(r1.result.firstSync, true);
    assert.equal(r1.result.firstSyncCompleted, true);
    const r2 = await sync(A);
    assert.equal(r2.result.firstSync, false);
    assert.equal(r2.result.firstSyncCompleted, false);

    const B = w.device("B");
    B.local.put("b.md", "b");
    B.remote.failOp("write", () => true);
    const r3 = await sync(B);
    assert.equal(r3.result.firstSync, true);
    assert.equal(r3.result.firstSyncCompleted, false);
  });
});

describe("sync/engine: dry run (T-EX-11, S9.2, K8, O3)", () => {
  async function state() {
    const { w, A } = await inSync({ "b2.md": "1", "b3.md": "1", "b6.md": "1", "b8.md": "1", "b1.md": "1" });
    w.clock.advance(5000);
    A.local.put("b2.md", "2");
    w.bucket.externalWrite("b3.md", "2");
    A.local.remove("b6.md");
    w.bucket.externalDelete("b8.md");
    A.local.put("n1.md", "new");
    w.bucket.seed("n2.md", "remote new");
    A.local.put("n4.md", "local n4");
    w.bucket.seed("n4.md", "remote n4");
    A.local.put(".DS_Store", "junk");
    w.bucket.seed(".obsidian/plugins/remotely-save/data.json", "{}");
    w.bucket.folderMarkers.push("Folder/");
    return { w, A };
  }

  it("makes no change, and its plan equals the real run's plan", async () => {
    const { w, A } = await state();
    const histBefore = A.history.snapshot();
    const bucketBefore = w.bucket.liveKeys().map((k) => `${k}=${w.bucket.etagOf(k)}`);
    const dry = await sync(A, { dryRun: true });
    assert.equal(dry.result.status, "dry_run", describeRun(dry));
    assert.deepEqual(anyMutations(dry).map((c) => `${c.port}.${c.op}:${c.key}`), []);
    assert.equal(A.history.snapshot(), histBefore, "history byte-identical");
    assert.deepEqual(w.bucket.liveKeys().map((k) => `${k}=${w.bucket.etagOf(k)}`), bucketBefore);
    assert.ok(dry.result.plan, "dry run returns the plan");
    assert.deepEqual(JSON.parse(JSON.stringify(dry.result.plan)), dry.result.plan, "plan is JSON-serialisable");
    const real = await sync(A);
    assertOk(real);
    assert.deepEqual(real.result.plan, dry.result.plan);
  });

  it("lists every listed key that is not planned, with reason and sides (K8)", async () => {
    const { A } = await state();
    const dry = await sync(A, { dryRun: true });
    const skipped = dry.result.plan?.skipped ?? [];
    const find = (k: string) => skipped.find((s) => s.key === k);
    assert.equal(find(".DS_Store")?.reason, "junk");
    assert.deepEqual(find(".DS_Store")?.sources, ["local"]);
    assert.ok(find(".obsidian/plugins/remotely-save/data.json"), "own data.json on the remote is reported");
    assert.deepEqual(find(".obsidian/plugins/remotely-save/data.json")?.sources, ["remote"]);
    assert.equal(find("Folder/")?.reason, "folder_marker");
    assert.ok(dry.warnings.some((x) => x.code === "plugin_data_on_remote"), "plugin data warning");
  });
});

describe("sync/engine: callbacks and result (T-EX-12, O1, O2, C5)", () => {
  it("phases in order, progress up to total, conflicts and failures reported", async () => {
    const { w, A } = await inSync({ "c.md": "v1", "f.md": "f1", "a.md": "a" });
    w.clock.advance(5000);
    A.local.put("c.md", "local");
    A.local.put("f.md", "f2");
    A.local.put("n.md", "n");
    w.clock.advance(5000);
    w.bucket.externalWrite("c.md", "remote newer");
    A.remote.failOp("write", (k) => k === "f.md");
    const run = await sync(A);
    const order: SyncPhase[] = ["preflight", "listing", "planning", "probing", "executing", "finalizing", "done"];
    assert.equal(run.phases[0], "preflight");
    assert.equal(run.phases[run.phases.length - 1], "done");
    for (const p of ["listing", "planning", "executing"] as SyncPhase[]) assert.ok(run.phases.includes(p), p);
    const idx = run.phases.map((p) => order.indexOf(p));
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `phase order ${run.phases}`);
    const total = (run.result.plan?.items ?? []).filter((i) => i.action !== "noop" && i.action !== "skip").length;
    assert.ok(run.progress.length > 0);
    for (let i = 1; i < run.progress.length; i++) assert.ok(run.progress[i].done >= run.progress[i - 1].done);
    for (const p of run.progress) assert.equal(p.total, total);
    assert.equal(run.progress[run.progress.length - 1].done, total);
    assert.equal(run.result.conflicts.length, 1);
    assert.equal(run.result.conflicts[0].key, "c.md");
    assert.deepEqual(run.result.failures.map((f) => [f.key, f.action, f.kind]), [["f.md", "upload_overwrite", "network"]]);
    assert.equal(run.result.countsByAction.upload_create, 1);
    assert.ok(run.result.durationMs >= 0);
    assert.equal(run.result.mode, "bidirectional");
  });
});

describe("sync/engine: download mtimes (T-EX-13)", () => {
  it("a download gets the remote client mtime, else the last-modified time", async () => {
    const w = new World();
    const A = w.device("A");
    w.bucket.seed("with.md", "w", { clientMtimeMs: M });
    const lm = Math.floor((M + 50_000) / 1000) * 1000;
    w.bucket.seed("without.md", "wo", { clientMtimeMs: null, lastModifiedMs: lm });
    assertOk(await sync(A));
    assert.equal(A.local.entry("with.md")?.mtimeMs, M);
    assert.equal(A.local.entry("without.md")?.mtimeMs, lm);
  });

  it("a platform that ignores the mtime causes no re-transfer; the run after is all noop", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.ignoreMtimeOnWrite = true;
    for (let i = 0; i < 5; i++) w.bucket.seed(`d/${i}.md`, `c${i}`, { clientMtimeMs: M });
    assertOk(await sync(A));
    w.clock.advance(1000);
    // SPEC-AMBIGUITY: T-EX-13 records the base from the actual stat; A1 step 5 may instead leave
    // no base when the mtime differs, so the next run re-probes and adopts. Both are accepted:
    // what matters is no transfer and a quiet state afterwards.
    const again = await sync(A);
    assertOk(again);
    assert.deepEqual(dataMutations(again), []);
    const third = await sync(A);
    assertOk(third);
    assert.deepEqual(nonNoopItems(third), []);
    assertBaseConsistent(A);
  });
});

// ---------------------------------------------------------------------------
// History (T-HI-02 to T-HI-04, A4)
// ---------------------------------------------------------------------------

describe("sync/engine: history binding (T-HI-02 to T-HI-04, A4)", () => {
  it("T-HI-02 two vault ids in one store are isolated", async () => {
    const w = new World();
    const A = w.device("A");
    const B = w.device("B", { history: A.history });
    A.local.put("a.md", "a");
    await bootstrap(A);
    assert.equal(B.meta(), undefined);
    assert.equal(B.base().size, 0);
    B.local.put("b.md", "b");
    await bootstrap(B);
    assert.ok(A.base().has("a.md") && !A.base().has("b.md"));
    assert.ok(B.base().has("a.md") && B.base().has("b.md"));
  });

  it("T-HI-03 after a reset, a local deletion is not propagated: the file comes back", async () => {
    const { w, A } = await inSync({ "a.md": "a", "b.md": "b" });
    A.local.remove("a.md");
    await A.history.reset(A.vaultId);
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(remoteDeletes(run), []);
    assert.equal(w.bucket.content("a.md"), "a");
    assert.equal(A.local.content("a.md"), "a");
  });

  it("T-HI-04 a stale identity: the real run drops the old base; a dry run leaves the store byte-identical", async () => {
    const { w, A } = await inSync({ "a.md": "a" });
    const oldHash = A.meta()?.identityHash;
    A.useBucket(w.newBucket({ prefix: "vault2/" }));
    const snap = A.history.snapshot();
    const dry = await sync(A, { dryRun: true });
    assert.equal(A.history.snapshot(), snap);
    assert.deepEqual(anyMutations(dry), []);
    const real = await sync(A);
    assertOk(real);
    const meta = A.meta();
    assert.ok(meta);
    assert.notEqual(meta.identityHash, oldHash);
    assert.match(meta.identityHash, /^[0-9a-f]{64}$/);
    for (const r of A.rawBase().values()) assert.equal(r.identityHash, meta.identityHash, `record ${r.key} tagged`);
  });

  it("A4: records tagged with another identity are never used as deletion evidence", async () => {
    const { w, A } = await inSync({ "a.md": "a", "b.md": "b" });
    const ghostRemote = w.bucket.seed("ghost-remote.md", "gr");
    A.local.put("ghost-local.md", "gl");
    const gl = A.local.entry("ghost-local.md");
    assert.ok(gl);
    const stale = "f".repeat(64);
    A.history.putBase(A.vaultId, [
      {
        key: "ghost-remote.md",
        identityHash: stale,
        local: { size: 2, mtimeMs: w.clock.now() },
        remote: { token: `"${ghostRemote.etag}"`, storedSize: 2, plainSize: 2 },
        syncedAtMs: w.clock.now(),
        via: "upload",
      },
      {
        key: "ghost-local.md",
        identityHash: stale,
        local: { size: gl.bytes.byteLength, mtimeMs: gl.mtimeMs },
        remote: { token: '"gone"', storedSize: 2, plainSize: 2 },
        syncedAtMs: w.clock.now(),
        via: "upload",
      },
    ]);
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(remoteDeletes(run), []);
    assert.equal(w.bucket.content("ghost-remote.md"), "gr", "not deleted remotely");
    assert.equal(A.local.content("ghost-remote.md"), "gr", "downloaded as new");
    assert.equal(A.local.content("ghost-local.md"), "gl", "not deleted locally");
    assert.equal(w.bucket.content("ghost-local.md"), "gl", "uploaded as new");
  });
});

// ---------------------------------------------------------------------------
// Amendments A2, A8, A9, A14 and steady state (P4)
// ---------------------------------------------------------------------------

describe("sync/engine: remote conflict losers go to the local trash (A2)", () => {
  for (const mode of ["bidirectional", "push"] as const) {
    it(`${mode}: local wins over a remote version this device never synced`, async () => {
      const { w, A } = await inSync({ "notes/k.md": "v1" });
      w.clock.advance(5000);
      w.bucket.externalWrite("notes/k.md", "remote-v2");
      w.clock.advance(5000);
      A.local.put("notes/k.md", "local-v2 newer");
      const run = await sync(A, { mode });
      assertOk(run);
      assert.equal(w.bucket.content("notes/k.md"), "local-v2 newer");
      const saved = A.local.trashBin.filter((t) => t.fromRemote);
      assert.equal(saved.length, 1, "one remote loser saved");
      assert.equal(new TextDecoder().decode(saved[0].bytes), "remote-v2");
      assert.ok(saved[0].key.includes("k"), `trash name ${saved[0].key} says where it came from`);
      const trashSeq = callsOf(run, "local", "trashBytes", true)[0].seq;
      const putSeq = callsOf(run, "remote", "write", true).find((c) => c.key === "notes/k.md")?.seq as number;
      assert.ok(trashSeq < putSeq, "the copy is saved before the overwrite");
      assertNoSilentLoss(A);
    });
  }

  it("B2 (remote equal to the base) saves no copy", async () => {
    const { w, A } = await inSync({ "k.md": "v1" });
    w.clock.advance(5000);
    A.local.put("k.md", "v2");
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(callsOf(run, "local", "trashBytes"), []);
  });

  it("if the remote bytes cannot be fetched, the upload is skipped this run", async () => {
    const { w, A } = await inSync({ "k.md": "v1" });
    w.clock.advance(5000);
    w.bucket.externalWrite("k.md", "remote-v2");
    w.clock.advance(5000);
    A.local.put("k.md", "local-v2 newer");
    A.remote.failOp("read", (k) => k === "k.md");
    const run = await sync(A);
    assert.ok(!remoteWrites(run).includes("k.md"));
    assert.equal(w.bucket.content("k.md"), "remote-v2");
    assert.equal(A.local.content("k.md"), "local-v2 newer");
    assertNoSilentLoss(A);
  });
});

describe("sync/engine: ETags (A9) and steady state (P4)", () => {
  it("a second run with no change issues no HEAD and no GET, and plans only noop", async () => {
    const { A } = await inSync({ "a.md": "a", "b/c.md": "c" });
    const run = await sync(A);
    assertOk(run);
    assert.deepEqual(nonNoopItems(run), []);
    assert.deepEqual(callsOf(run, "remote", "head"), []);
    assert.deepEqual(callsOf(run, "remote", "read"), []);
    assert.deepEqual(dataMutations(run), []);
    assert.deepEqual(callsOf(run, "remote", "writeMarker"), [], "marker present: not rewritten");
  });

  it("ETags in different spellings (quotes, W/, case) compare equal", async () => {
    const w = new World();
    w.bucket.etagStyle = "mixed";
    const A = w.device("A");
    A.local.put("a.md", "a");
    A.local.put("b.md", "b");
    await bootstrap(A);
    w.clock.advance(5000);
    A.local.put("b.md", "b2");
    const r1 = await sync(A);
    assertOk(r1);
    assert.deepEqual(r1.result.runtimeSkips, []);
    const r2 = await sync(A);
    assertOk(r2);
    assert.deepEqual(nonNoopItems(r2), [], describeRun(r2));
    for (const b of A.base().values()) assert.equal(b.remote.token, normEtag(b.remote.token), "stored normalised");
  });

  it("a PUT without ETag writes no base; the next run adopts without a transfer", async () => {
    const w = new World();
    const A = w.device("A");
    A.local.put("n.md", "new");
    A.local.put("o.md", "other");
    A.remote.putWithoutEtag = (k) => k === "n.md";
    const r1 = await sync(A);
    assert.ok(!A.base().has("n.md"), "no base without an ETag");
    assert.ok(A.base().has("o.md"));
    assert.deepEqual(callsOf(r1, "remote", "head").filter((c) => c.key === "n.md" && c.seq > (callsOf(r1, "remote", "write").find((x) => x.key === "n.md")?.seq ?? 0)), [], "no HEAD after the PUT to fetch the ETag");
    A.remote.clearFaults();
    const r2 = await sync(A);
    assertOk(r2);
    assert.equal(item(r2, "n.md")?.action, "adopt");
    assert.deepEqual(dataMutations(r2), []);
  });
});

describe("sync/engine: repeated skips warn (A8)", () => {
  it("a key that fails in 5 consecutive runs is reported", async () => {
    const { w, A } = await inSync({ "k.md": "v1", "o.md": "o" });
    w.clock.advance(5000);
    A.local.put("k.md", "v2");
    A.remote.failOp("write", (k) => k === "k.md");
    // SPEC-AMBIGUITY: "skipped for 5 consecutive runs" read as: the warning comes in run 5.
    for (let i = 1; i <= 5; i++) {
      const run = await sync(A, { trigger: "auto" });
      const warned = run.warnings.some((x) => x.code === "key_skipped_repeatedly" && (x.keys ?? []).includes("k.md"));
      assert.equal(warned, i >= 5, `run ${i}: warning ${warned}`);
      w.clock.advance(60_000);
    }
  });
});

describe("sync/engine: unsupported encryption (A14)", () => {
  it("openssl-base64 aborts with config_invalid", async () => {
    const w = new World({ encryption: "openssl-base64", password: "pw" });
    const A = w.device("A");
    A.local.put("a.md", "a");
    w.bucket.seed("b.md", "b");
    const run = await sync(A);
    assertAbortedClean(run, "config_invalid");
  });
});

describe("sync/engine: stale temp files (A1)", () => {
  it("leftover temp files older than one hour are removed by a real run, never synced", async () => {
    const { w, A } = await inSync({ "a.md": "a" });
    A.local.put("notes/.x.md.rs-tmp-old", "leftover", w.clock.now(), w.clock.now());
    w.clock.advance(2 * HOUR);
    A.local.put("notes/.y.md.rs-tmp-fresh", "fresh", w.clock.now(), w.clock.now());
    const dry = await sync(A, { dryRun: true });
    assert.deepEqual(callsOf(dry, "local", "removeStaleTempFiles"), [], "dry run leaves them");
    const run = await sync(A);
    assertOk(run);
    assert.ok(!A.local.has("notes/.x.md.rs-tmp-old"), "old leftover removed");
    assert.ok(A.local.has("notes/.y.md.rs-tmp-fresh"), "fresh temp kept");
    assert.ok(!w.bucket.liveKeys().some((k) => k.includes(".rs-tmp-")), "never uploaded");
  });
});

// Keep the imports used even if a block above is trimmed.
void FakePortError;
void toBytes;
