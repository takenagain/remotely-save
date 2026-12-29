/// <reference lib="es2021.weakref" />
import { strict as assert } from "assert";
import { runSync } from "../../src/sync/engine";
import { approvalOf } from "../../src/sync/plan";
import type {
  SyncPhase,
  SyncProgress,
  SyncRunOptions,
  SyncStep,
} from "../../src/sync/types";
import { collectGarbage } from "../memory";
import {
  ctx,
  dec,
  defaultSettings,
  FakeClock,
  MemRemote,
  makeDevice,
} from "./fakes";

const sync = (
  d: ReturnType<typeof makeDevice>,
  mode: "bidirectional" | "pull" | "push" = "bidirectional",
  extra: Partial<SyncRunOptions> = {}
) =>
  runSync(d.ports, defaultSettings({ syncDirection: mode }), ctx(), {
    dryRun: false,
    ...extra,
  });

/** The watchdog looks every millisecond, and each look is 10 seconds later on the clock. */
const withFastWatchdog = async (clock: FakeClock, run: () => Promise<void>) => {
  const real = globalThis.setInterval;
  // biome-ignore lint/suspicious/noExplicitAny: replaces the timer
  (globalThis as any).setInterval = (fn: () => void) =>
    real(() => {
      clock.advance(10_000);
      fn();
    }, 1);
  try {
    await run();
  } finally {
    globalThis.setInterval = real;
  }
};

describe("Engine impl: runSync end to end", () => {
  it("bidirectional: two devices converge, deletions propagate to the trash", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    A.local.put("a.md", "alpha");
    A.local.put("dir/b.md", "beta");
    A.local.put(".obsidian/app.json", "{}");

    const r1 = await sync(A);
    assert.equal(r1.status, "ok");
    assert.equal(r1.firstSync, true);
    assert.equal(r1.firstSyncCompleted, true);
    assert.equal(remote.text("dir/b.md"), "beta");
    // A3: an empty remote gets its marker.
    assert.deepEqual(remote.marker, await remote.expectedMarker());

    clock.advance(5000);
    const r2 = await sync(B);
    assert.equal(r2.status, "ok");
    assert.equal(B.local.text("a.md"), "alpha");
    assert.equal(
      B.local.files.get("a.md")!.mtimeMs,
      A.local.files.get("a.md")!.mtimeMs
    );

    // A edits a.md and deletes dir/b.md; B syncs and gets both.
    clock.advance(5000);
    A.local.put("a.md", "alpha 2");
    A.local.files.delete("dir/b.md");
    const r3 = await sync(A);
    assert.equal(r3.status, "ok");
    assert.equal(r3.countsByAction.upload_overwrite, 1);
    assert.equal(r3.countsByAction.delete_remote, 1);
    assert.equal(remote.objects.has("dir/b.md"), false);

    const r4 = await sync(B);
    assert.equal(r4.status, "ok");
    assert.equal(B.local.text("a.md"), "alpha 2");
    assert.equal(B.local.files.has("dir/b.md"), false);
    assert.deepEqual(
      B.local.trashed.map((t) => [t.key, dec(t.bytes)]),
      [["dir/b.md", "beta"]]
    );
    assert.equal(B.local.calls.removeFolderIfEmpty, 1);

    // Idempotence: nothing left to do on either device.
    for (const d of [A, B]) {
      const r = await sync(d, "bidirectional", { includePlanInResult: true });
      assert.ok(r.plan!.items.every((x) => x.action === "noop"));
    }
  });

  it("upgrade of an in-sync device is a no-op, and a second run issues no HEAD", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock).withMarker();
    const A = makeDevice(clock, remote);
    for (let i = 0; i < 20; i++) {
      const t = clock.now() - 1_000_000 + i * 1234;
      A.local.put(`n${i}.md`, `note ${i}`, t);
      remote.put(`n${i}.md`, `note ${i}`, t);
    }
    // one key only equal by bytes (mtimes differ; A13: byte compare up to 1 MiB)
    A.local.put("x.md", "same", clock.now() - 777_777);
    remote.put("x.md", "same", clock.now() - 1);
    const r = await sync(A);
    assert.ok(r.conflicts.length === 0);
    assert.equal(r.status, "ok");
    assert.equal(r.firstSyncCompleted, true);
    assert.equal(r.countsByAction.adopt, 21);
    assert.equal(A.local.mutations() + remote.mutations(), 0);
    assert.equal(A.history.base().size, 21);

    const heads = remote.calls.head ?? 0;
    const r2 = await sync(A);
    assert.equal(r2.status, "ok");
    assert.equal(r2.firstSync, false);
    assert.equal(remote.calls.head ?? 0, heads);
  });

  it("pull: a fresh device bootstraps, differing defaults go to the trash", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock).withMarker();
    remote.put(".obsidian/app.json", '{"remote":true}', clock.now() - 10_000);
    remote.put("Notes/a.md", "a", clock.now() - 10_000);
    const B = makeDevice(clock, remote);
    B.local.put(".obsidian/app.json", "{}");
    B.local.put("local-only.md", "mine");
    const r = await sync(B, "pull");
    assert.equal(r.status, "ok");
    assert.equal(remote.mutations(), 0);
    assert.equal(B.local.text(".obsidian/app.json"), '{"remote":true}');
    assert.equal(B.local.text("Notes/a.md"), "a");
    assert.deepEqual(
      B.local.trashed.map((t) => [t.key, dec(t.bytes)]),
      [[".obsidian/app.json", "{}"]]
    );
    assert.equal(B.local.text("local-only.md"), "mine");
    assert.equal(r.countsBySkipReason.local_only_in_pull, 1);
    assert.equal(r.firstSyncCompleted, true);
  });

  it("pull: the bucket wins over settings files that Obsidian wrote again after the first pull", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock).withMarker();
    const conf = (name: string) => `.obsidian/${name}.json`;
    remote.put(conf("app"), '{"fontSize":16}', clock.now() - 10_000);
    remote.put(conf("appearance"), '{"theme":"x"}', clock.now() - 10_000);
    remote.put(conf("hotkeys"), "{}", clock.now() - 10_000);
    remote.put("Notes/a.md", "a", clock.now() - 10_000);
    const B = makeDevice(clock, remote);
    B.local.put(conf("app"), "{}");
    assert.equal((await sync(B, "pull")).status, "ok");
    clock.advance(60_000);

    // Obsidian starts again: one file only gets a new time, one gets old settings, one is lost
    B.local.put(conf("appearance"), '{"theme":"x"}');
    B.local.put(conf("app"), '{"fontSize":21}');
    B.local.files.delete(conf("hotkeys"));
    const r = await sync(B, "pull");
    assert.equal(r.status, "ok");
    assert.deepEqual(r.countsByAction, {
      noop: 1,
      adopt: 1,
      download_overwrite: 1,
      download_create: 1,
    });
    assert.equal(B.local.text(conf("app")), '{"fontSize":16}');
    assert.equal(B.local.text(conf("hotkeys")), "{}");
    assert.equal(dec(B.local.trashed.slice(-1)[0].bytes), '{"fontSize":21}');

    // and the mode that follows has nothing to send
    const writes = remote.mutations();
    const bidirectional = await sync(B);
    assert.deepEqual(bidirectional.countsByAction, { noop: 4 });
    assert.equal(remote.mutations(), writes);
  });

  it("a one-way mode brings back what its target lost, however much that is", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    for (let i = 0; i < 30; i++) {
      A.local.put(`n${i}.md`, `c${i}`);
    }
    assert.equal((await sync(A)).status, "ok");
    for (const left of [5, 0]) {
      for (let i = left; i < 30; i++) {
        A.local.files.delete(`n${i}.md`);
      }
      const r = await sync(A, "pull");
      assert.equal(r.abortReason, undefined);
      assert.equal(r.countsByAction.download_create, 30 - left);
      for (let i = left; i < 30; i++) {
        remote.objects.delete(`n${i}.md`);
      }
      const p = await sync(A, "push");
      assert.equal(p.abortReason, undefined);
      assert.equal(p.countsByAction.upload_create, 30 - left);
    }
    // an empty source is still a reason to stop
    remote.objects.clear();
    const none = await sync(A, "pull");
    assert.equal(none.abortReason, "remote_empty_with_history");
    assert.equal(A.local.files.size, 30);
  });

  it("push: this device is the master, also for a file that it never synced", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock).withMarker();
    remote.put(".obsidian/app.json", '{"remote":true}');
    remote.put("remote-only.md", "r");
    const B = makeDevice(clock, remote);
    B.local.put(".obsidian/app.json", "{}");
    B.local.put("mine.md", "m");
    const r = await sync(B, "push");
    assert.equal(r.status, "ok");
    assert.equal(B.local.text(".obsidian/app.json"), "{}");
    assert.equal(remote.text(".obsidian/app.json"), "{}");
    assert.equal(remote.text("mine.md"), "m");
    assert.equal(remote.text("remote-only.md"), "r");
    assert.equal(remote.calls.delete ?? 0, 0);
    assert.equal(r.countsBySkipReason.remote_only_in_push, 1);
    assert.equal(r.firstSyncCompleted, true);

    // A2: what the bucket had is in the trash of this device
    assert.deepEqual(
      B.local.trashedCopies.map((t) => dec(t.bytes)),
      ['{"remote":true}']
    );
    const r2 = await sync(B);
    assert.equal(r2.firstSync, false);
    assert.equal(B.local.text(".obsidian/app.json"), "{}");
    assert.equal(B.local.text("remote-only.md"), "r");
    assert.deepEqual(r2.conflicts, []);
  });

  it("an identity change puts the device in first-sync mode: no deletions", async () => {
    const clock = new FakeClock();
    const remote1 = new MemRemote(clock);
    const A = makeDevice(clock, remote1);
    A.local.put("a.md", "a");
    A.local.put("b.md", "b");
    assert.equal((await sync(A)).status, "ok");
    assert.equal(A.history.base().size, 2);

    // Switch to an empty prefix: same history store, other identity.
    const remote2 = new MemRemote(clock, {
      ...remote1.identity,
      prefix: "vault2/",
    });
    A.ports.remote = remote2;
    const r = await sync(A);
    assert.equal(r.firstSync, true);
    assert.equal(r.status, "ok");
    assert.equal(A.local.calls.trash ?? 0, 0);
    assert.equal(remote2.text("a.md"), "a");
    assert.equal(A.history.metas.get("v1")!.identity.prefix, "vault2/");

    // And back: first-sync again, everything adopted.
    A.ports.remote = remote1;
    const r2 = await sync(A);
    assert.equal(r2.firstSync, true);
    assert.equal(r2.countsByAction.adopt, 2);
    assert.equal(remote1.mutations(), 2);
  });

  it("a dry run plans like a real run and changes nothing", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    A.local.put("b.md", "b");
    await sync(A);
    A.local.put("a.md", "a2", clock.now() + 1000);
    A.local.files.delete("b.md");
    remote.put("c.md", "c");
    const before = A.history.snapshot();
    const calls = A.local.mutations() + remote.mutations();
    const dry = await sync(A, "bidirectional", { dryRun: true });
    assert.equal(dry.status, "dry_run");
    assert.equal(A.history.snapshot(), before);
    assert.equal(A.local.mutations() + remote.mutations(), calls);
    JSON.parse(JSON.stringify(dry.plan));
    const real = await sync(A, "bidirectional", { includePlanInResult: true });
    assert.deepEqual(real.plan, dry.plan);
    assert.equal(real.status, "ok");
  });

  it("the guard aborts; a manual override runs; an automatic override is refused", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    // 40 files, 12 deleted: 70 % of the base survives, so A5 does not abort.
    for (let i = 0; i < 40; i++) {
      A.local.put(`n${i}.md`, `n${i}`);
    }
    await sync(A);
    for (let i = 0; i < 12; i++) {
      A.local.files.delete(`n${i}.md`);
    }
    const settings = defaultSettings({ protectModifyPercentage: 10 });
    const auto = await runSync(A.ports, settings, ctx({ trigger: "auto" }), {
      dryRun: false,
      allowGuardOverride: true,
    });
    assert.equal(auto.status, "aborted");
    assert.equal(auto.abortReason, "guard_tripped");
    assert.deepEqual([auto.guard!.m, auto.guard!.d], [12, 40]);
    assert.equal(remote.calls.delete ?? 0, 0);
    assert.ok(auto.warnings.some((w) => w.code === "guard_override_ignored"));
    const manual = await runSync(A.ports, settings, ctx(), {
      dryRun: false,
      allowGuardOverride: true,
    });
    assert.equal(manual.status, "ok");
    assert.equal(remote.objects.size, 28);

    // A5: losing most files locally aborts even with the override.
    for (let i = 12; i < 30; i++) {
      A.local.files.delete(`n${i}.md`);
    }
    const lost = await runSync(A.ports, settings, ctx(), {
      dryRun: false,
      allowGuardOverride: true,
    });
    assert.equal(lost.abortReason, "local_mostly_missing_with_history");
    assert.equal(remote.objects.size, 28);
  });

  it("A18: the approval of a move does not cover what happened after the dialog opened", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    for (let i = 0; i < 100; i++) {
      A.local.put(`n${i}.md`, `c${i}`);
    }
    await sync(A);
    for (let i = 0; i < 60; i++) {
      A.local.files.delete(`n${i}.md`);
      A.local.put(`attachments/n${i}.md`, `c${i}`);
    }
    const run = (opts: Partial<SyncRunOptions>) =>
      runSync(
        A.ports,
        defaultSettings({ protectModifyPercentage: 10 }),
        ctx({ trigger: "manual" }),
        {
          dryRun: false,
          ...opts,
        }
      );
    const shown = await run({});
    assert.equal(shown.abortReason, "local_mostly_missing_with_history");
    const click = {
      allowGuardOverride: true,
      approvedMissing: approvalOf(shown.missing!),
      approvedChanges: shown.guard!.m,
    };

    // While the dialog is open, 30 other files disappear from the bucket.
    for (let i = 60; i < 90; i++) {
      remote.objects.delete(`n${i}.md`);
    }
    const stopped = await run(click);
    assert.equal(stopped.abortReason, "guard_tripped");
    assert.equal(stopped.guard!.m, 90);
    assert.equal(A.local.files.size, 100);
    assert.equal(remote.objects.size, 70);

    const seen = { ...click, approvedChanges: stopped.guard!.m };
    assert.equal((await run(seen)).status, "ok");
    assert.equal(A.local.files.size, 70);
    assert.equal(remote.objects.size, 70);
  });

  it("A18: files moved to another folder sync after the approval, and a second device follows", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    for (let i = 0; i < 40; i++) {
      A.local.put(`n${i}.md`, `c${i}`);
    }
    await sync(A);
    await sync(B);
    for (let i = 0; i < 30; i++) {
      A.local.files.delete(`n${i}.md`);
      A.local.put(`attachments/n${i}.md`, `c${i}`);
    }
    const run = (
      d: typeof A,
      trigger: "manual" | "auto",
      approvedMissing?: { remote: number; local: number }
    ) =>
      runSync(d.ports, defaultSettings(), ctx({ trigger }), {
        dryRun: false,
        allowGuardOverride: true,
        approvedMissing,
      });

    const stopped = await run(A, "manual");
    assert.equal(stopped.abortReason, "local_mostly_missing_with_history");
    assert.deepEqual(stopped.missing!.local, {
      missing: 30,
      added: 30,
      mostly: true,
    });
    assert.equal(remote.objects.has("attachments/n0.md"), false);

    const auto = await run(A, "auto", { remote: 0, local: 30 });
    assert.equal(auto.abortReason, "local_mostly_missing_with_history");
    assert.ok(auto.warnings.some((w) => w.code === "guard_override_ignored"));

    assert.equal(
      (await run(A, "manual", { remote: 0, local: 30 })).status,
      "ok"
    );
    assert.equal(remote.objects.size, 40);
    assert.equal(remote.objects.has("n0.md"), false);

    const there = await run(B, "manual");
    assert.equal(there.abortReason, "remote_mostly_missing_with_history");
    assert.deepEqual(there.missing!.remote, {
      missing: 30,
      added: 30,
      mostly: true,
    });
    assert.equal(
      (await run(B, "manual", { remote: 30, local: 0 })).status,
      "ok"
    );
    assert.deepEqual(
      [...B.local.files.keys()].sort(),
      [...A.local.files.keys()].sort()
    );
    const again = await sync(B);
    assert.equal(again.status, "ok");
    assert.equal(again.countsByAction.noop, 40);
  });

  it("a failed upload blocks deletions; the next run converges", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("old.md", "o");
    await sync(A);
    A.local.files.delete("old.md");
    A.local.put("new.md", "n");
    remote.failOps.add("write:new.md");
    const r = await sync(A);
    assert.equal(r.status, "partial");
    assert.equal(r.failures[0].key, "new.md");
    assert.equal(remote.objects.has("old.md"), true);
    remote.failOps.clear();
    const r2 = await sync(A);
    assert.equal(r2.status, "ok");
    assert.equal(remote.objects.has("old.md"), false);
    assert.equal(remote.text("new.md"), "n");
  });

  it("a local edit during a download is preserved and uploaded next run", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "v1");
    await sync(A);
    remote.put("a.md", "remote v2");
    // the user edits a.md after the listing, before the executor checks it
    const realRead = remote.read.bind(remote);
    remote.read = async (key, opts) => {
      const res = await realRead(key, opts);
      A.local.put("a.md", "user edit, longer", clock.now() + 99);
      return res;
    };
    const r = await sync(A);
    assert.equal(r.runtimeSkips[0].reason, "local_changed_during_sync");
    assert.equal(A.local.text("a.md"), "user edit, longer");
    remote.read = realRead;
    // next run: both changed since base, local newer: local wins
    const r2 = await sync(A);
    assert.equal(r2.status, "ok");
    assert.equal(remote.text("a.md"), "user edit, longer");
    // A2: the remote version this device never synced is kept in the local trash.
    assert.equal(A.local.trashedCopies.length, 1);
    assert.match(A.local.trashedCopies[0].name, /^a\.remote-\d{8}T\d{6}Z\.md$/);
    assert.equal(dec(A.local.trashedCopies[0].bytes), "remote v2");
  });

  it("A1: a target that changes just before the rename is kept", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "v1");
    await sync(A);
    remote.put("a.md", "remote v2");
    A.local.onBeforeRename = (key) => {
      A.local.put(key, "saved at the last moment", clock.now() + 50);
    };
    const r = await sync(A);
    assert.equal(r.runtimeSkips[0].reason, "local_changed_during_sync");
    assert.equal(A.local.text("a.md"), "saved at the last moment");
    assert.equal(A.history.base().get("a.md")!.local.size, 2);
  });

  it("asks for the state of a local file only when the write itself does not tell", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    A.local.put("a.md", "v1");
    A.local.put("b.md", "v1");
    await sync(A);
    await sync(B);
    assert.equal(B.local.files.size, 2);
    assert.equal(B.local.calls.stat ?? 0, 0, "new files: write() checks");
    clock.advance(5000);
    A.local.put("a.md", "v2 longer");
    await sync(A);
    await sync(B);
    assert.equal(B.local.text("a.md"), "v2 longer");
    assert.equal(B.local.calls.stat, 1, "one check before the comparison");
  });

  it("listing errors abort before any change; concurrent runs are rejected", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    remote.failList = true;
    const r = await sync(A);
    assert.equal(r.status, "aborted");
    assert.equal(r.abortReason, "listing_failed");
    assert.equal(A.history.calls.saveMeta ?? 0, 0);
    remote.failList = false;

    const [x, y] = await Promise.all([sync(A), sync(A)]);
    assert.deepEqual([x.status, y.status].sort(), [
      "ok",
      "rejected_already_running",
    ]);
  });

  it("reports phases and progress; no versioning warning (A2)", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    remote.versioning = "unknown";
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    A.local.put("b.md", "b");
    const phases: SyncPhase[] = [];
    const progress: SyncProgress[] = [];
    const r = await runSync(
      A.ports,
      defaultSettings(),
      ctx(),
      { dryRun: false },
      {
        onPhase: (p) => phases.push(p),
        onProgress: (p) => progress.push(p),
      }
    );
    assert.deepEqual(phases, [
      "preflight",
      "listing",
      "planning",
      "probing",
      "executing",
      "finalizing",
      "done",
    ]);
    assert.deepEqual(
      progress.map((p) => [p.done, p.total]),
      [
        [1, 2],
        [2, 2],
      ]
    );
    assert.equal(r.warnings.length, 0);
  });

  it("an invalid ignorePaths regex aborts before any port call", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const r = await runSync(
      A.ports,
      defaultSettings({ ignorePaths: ["(unclosed"] }),
      ctx(),
      { dryRun: false }
    );
    assert.equal(r.abortReason, "config_invalid");
    assert.equal(
      Object.keys(remote.calls).length + Object.keys(A.local.calls).length,
      0
    );
    assert.equal(Object.keys(A.history.calls).length, 0);
  });

  it("A3: a marker that does not match the configuration aborts before listing", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    remote.put("a.md", "a");
    remote.marker = {
      format: 1,
      encryption: "none",
      check: "made by another password",
    };
    const A = makeDevice(clock, remote);
    const r = await sync(A);
    assert.equal(r.status, "aborted");
    assert.equal(r.abortReason, "config_invalid");
    assert.equal(remote.calls.list ?? 0, 0);
    assert.equal(A.local.calls.list ?? 0, 0);
  });

  it("A3: an unencrypted remote with files and no marker is refused", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    remote.put("a.md", "a");
    const r = await sync(makeDevice(clock, remote));
    assert.equal(r.abortReason, "config_invalid");
    assert.equal(remote.marker, null);
  });

  it("A3: a legacy rclone remote syncs, and gets its marker after a clean run", async () => {
    const clock = new FakeClock();
    const encrypted = (c: FakeClock) =>
      new MemRemote(c, {
        kind: "s3",
        endpoint: "https://s3.example.invalid",
        bucket: "bucket",
        prefix: "vault/",
        encryption: "rclone-base64",
      });
    const remote = encrypted(clock);
    remote.put("a.md", "a");
    remote.put("b.md", "b");
    const A = makeDevice(clock, remote);
    A.local.put("c.md", "c");
    remote.failOps.add("write:c.md");
    const r1 = await sync(A);
    assert.equal(r1.status, "partial");
    assert.equal(remote.marker, null, "no marker after a run with failures");
    remote.failOps.clear();
    const r2 = await sync(A);
    assert.equal(r2.status, "ok");
    assert.deepEqual(remote.marker, await remote.expectedMarker());

    // A name that decrypts to an unsafe path means a wrong key: refused.
    const bad = encrypted(clock);
    bad.put("x\u0001.md", "garbage");
    const r3 = await sync(makeDevice(clock, bad));
    assert.equal(r3.abortReason, "config_invalid");
  });

  it("A3: a dry run on an empty remote writes no marker", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    const r = await sync(A, "bidirectional", { dryRun: true });
    assert.equal(r.status, "dry_run");
    assert.equal(remote.marker, null);
    assert.equal(remote.calls.writeMarker ?? 0, 0);
  });

  it("A4: base records of another identity are never used", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    await sync(A);
    // A stale record (left by a crash mid-reset) must not turn a missing file into a deletion.
    A.history.base().get("a.md")!.identityHash = "another identity";
    A.local.files.delete("a.md");
    const r = await sync(A);
    assert.equal(r.status, "ok");
    assert.equal(remote.text("a.md"), "a");
    assert.equal(A.local.text("a.md"), "a");
    assert.equal(r.countsByAction.download_create, 1);
  });

  it("A7: keys proven equal are adopted even when the run then aborts", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock).withMarker();
    remote.put("same.md", "same", clock.now() - 1);
    remote.put("differs.md", "remote");
    const A = makeDevice(clock, remote);
    A.local.put("same.md", "same", clock.now() - 999_999);
    A.local.put("differs.md", "local");
    const r = await runSync(
      A.ports,
      defaultSettings({ protectModifyPercentage: 0 }),
      ctx(),
      {
        dryRun: false,
      }
    );
    assert.equal(r.abortReason, "guard_tripped");
    assert.deepEqual([...A.history.base().keys()], ["same.md"]);
    assert.equal(A.history.base().get("same.md")!.via, "adopt");
    assert.equal(A.local.mutations() + remote.mutations(), 0);
  });

  it("A9: no ETag from the PUT means no base; the next run adopts by probing", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    remote.noEtagOnWrite = true;
    const r = await sync(A);
    assert.equal(r.status, "ok");
    assert.equal(A.history.base().has("a.md"), false);
    remote.noEtagOnWrite = false;
    const r2 = await sync(A);
    assert.equal(r2.countsByAction.adopt, 1);
    assert.equal(remote.calls.write, 1);
  });

  it("A8: a key that fails five runs in a row is reported", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("ok.md", "fine");
    A.local.put("stuck.md", "s");
    remote.failOps.add("write:stuck.md");
    for (let run = 1; run <= 5; run++) {
      const r = await sync(A);
      assert.equal(r.status, "partial");
      const warned = r.warnings.some(
        (w) => w.code === "key_skipped_repeatedly"
      );
      assert.equal(warned, run === 5, `run ${run}`);
    }
    assert.equal(remote.text("ok.md"), "fine");
    remote.failOps.clear();
    const r = await sync(A);
    assert.equal(r.status, "ok");
    assert.deepEqual(A.history.metas.get("v1")!.skipStreaks, {});
  });

  describe("files over 8 MiB", () => {
    const big = (letter: string) => letter.repeat(20 * 1024 * 1024);
    const twoDevices = async () => {
      const clock = new FakeClock();
      const remote = new MemRemote(clock);
      const A = makeDevice(clock, remote);
      const B = makeDevice(clock, remote);
      A.local.put("big.pdf", big("a"));
      A.local.put("a.md", "small");
      await sync(A);
      await sync(B);
      clock.advance(5000);
      return { clock, remote, A, B };
    };

    it("are downloaded in parts", async () => {
      const { remote, A, B } = await twoDevices();
      assert.equal(B.local.text("big.pdf"), big("a"));
      assert.equal(remote.calls.readParts, 1);
      assert.equal(remote.calls.read, 1, "the small file");
      assert.equal(B.history.base().get("big.pdf")!.local.size, 20 << 20);
      A.local.put("big.pdf", big("b"));
      await sync(A);
      const r = await sync(B);
      assert.equal(r.countsByAction.download_overwrite, 1);
      assert.equal(B.local.text("big.pdf"), big("b"));
      const again = await sync(B, "bidirectional", {
        includePlanInResult: true,
      });
      assert.ok(again.plan!.items.every((x) => x.action === "noop"));
    });

    it("that change between two parts are left for the next run", async () => {
      const { remote, A, B } = await twoDevices();
      A.local.put("big.pdf", big("b"));
      await sync(A);
      remote.onBeforePart = () => {
        remote.onBeforePart = undefined;
        remote.put("big.pdf", big("c"));
      };
      const r = await sync(B);
      assert.deepEqual(
        r.runtimeSkips.map((x) => x.reason),
        ["remote_changed_during_sync"]
      );
      assert.equal(B.local.text("big.pdf"), big("a"));
      await sync(B);
      assert.equal(B.local.text("big.pdf"), big("c"));
    });

    it("are compared in parts when only the times differ", async () => {
      const { clock, remote, B } = await twoDevices();
      const C = makeDevice(clock, remote);
      C.local.put("big.pdf", big("a"), clock.now() + 60_000);
      const D = makeDevice(clock, remote);
      D.local.put("big.pdf", `${big("a").slice(1)}b`, clock.now() + 60_000);
      const reads = remote.calls.read;
      const same = await sync(C);
      assert.equal(same.countsByAction.adopt, 1);
      const other = await sync(D);
      assert.equal(other.countsByAction.download_overwrite, 1);
      assert.equal(D.local.text("big.pdf"), big("a"));
      assert.equal(remote.calls.read, reads! + 2, "the small file, twice");
      assert.equal(B.local.files.size, 2);
    });

    it("are not compared to the end after a stop", async () => {
      const { clock, remote } = await twoDevices();
      const C = makeDevice(clock, remote);
      C.local.put("big.pdf", big("a"), clock.now() + 60_000);
      const stop = new AbortController();
      let parts = 0;
      remote.onBeforePart = () => {
        parts++;
        stop.abort();
      };
      const r = await sync(C, "bidirectional", { signal: stop.signal });
      assert.equal(r.abortReason, "cancelled");
      assert.equal(parts, 1);
      assert.equal(C.history.base().has("big.pdf"), false);
    });

    it("go to the trash in parts when the local version wins", async () => {
      const { clock, remote, A, B } = await twoDevices();
      A.local.put("big.pdf", big("b"));
      await sync(A);
      clock.advance(5000);
      B.local.put("big.pdf", big("c"));
      const reads = remote.calls.read;
      await sync(B);
      assert.equal(remote.text("big.pdf"), big("c"));
      assert.equal(dec(B.local.trashedCopies[0].bytes), big("b"));
      assert.equal(remote.calls.read, reads);
    });

    it("come at once from a server without ETags, which cannot tell two versions apart", async () => {
      const clock = new FakeClock();
      const remote = new MemRemote(clock);
      let versions = 0;
      (remote as any).nextToken = () => `size:${++versions}`;
      const [A, B] = [makeDevice(clock, remote), makeDevice(clock, remote)];
      A.local.put("big.pdf", big("a"));
      await sync(A);
      await sync(B);
      assert.equal(B.local.text("big.pdf"), big("a"));
      assert.equal(remote.calls.readParts ?? 0, 0);
    });

    for (const [what, appends, budget, most] of [
      ["the usual budget", true, undefined, 5],
      ["a budget of two parts", true, 16 << 20, 2],
      ["a budget of two parts, without appending,", false, 17 << 20, 1],
    ] as const) {
      it(`are downloaded at the same time as far as ${what} allows`, async () => {
        const clock = new FakeClock();
        const remote = new MemRemote(clock);
        const A = makeDevice(clock, remote);
        for (const n of [1, 2, 3, 4, 5]) {
          A.local.put(`${n}.pdf`, "x".repeat(9 << 20));
        }
        await sync(A);
        let open = 0;
        let highest = 0;
        const readParts = remote.readParts.bind(remote);
        remote.readParts = async (key, opts) => {
          const { meta, parts } = await readParts(key, opts);
          const counted = async function* () {
            highest = Math.max(highest, ++open);
            await new Promise((r) => setTimeout(r, 5));
            yield* parts;
            open--;
          };
          return { meta, parts: counted() };
        };
        const B = makeDevice(clock, remote);
        B.local.appends = appends;
        await sync(B, "bidirectional", { transferByteBudget: budget });
        assert.equal(B.local.files.size, 5);
        assert.equal(highest, most);
      });
    }

    for (const [what, action] of [
      ["download", "download_overwrite"],
      ["comparison", "adopt"],
    ] as const) {
      it(`A11: every part of a ${what} counts as progress`, async () => {
        const { clock, remote, A, B } = await twoDevices();
        let device = B;
        if (action === "adopt") {
          device = makeDevice(clock, remote);
          device.local.put("big.pdf", big("a"), clock.now() + 60_000);
        } else {
          A.local.put("big.pdf", big("b"));
          await sync(A);
        }
        const realSetInterval = globalThis.setInterval;
        (globalThis as any).setInterval = (fn: () => void) =>
          realSetInterval(fn, 1);
        // Three parts, each four minutes after the other: longer than the limit in total.
        const slow = remote.readParts.bind(remote);
        remote.readParts = async (key, opts) => {
          const { meta, parts } = await slow(key, opts);
          const delayed = async function* () {
            for await (const p of parts) {
              clock.advance(240_000);
              await new Promise((r) => setTimeout(r, 10));
              yield p;
            }
          };
          return { meta, parts: delayed() };
        };
        try {
          const r = await sync(device);
          assert.equal(r.status, "ok", r.abortReason);
          assert.equal(r.countsByAction[action], 1);
        } finally {
          globalThis.setInterval = realSetInterval;
        }
      });
    }
  });

  for (const what of ["transfer", "comparison"]) {
    it(`a ${what} that waits for free memory does not start after a stop`, async () => {
      const clock = new FakeClock();
      const remote = new MemRemote(clock);
      const [A, B] = [makeDevice(clock, remote), makeDevice(clock, remote)];
      for (const n of [1, 2, 3, 4, 5]) {
        A.local.put(`${n}.md`, "0123456789");
        if (what === "comparison") {
          B.local.put(`${n}.md`, "0123456789", clock.now() + 60_000);
        }
      }
      await sync(A);
      const stop = new AbortController();
      const read = remote.read.bind(remote);
      remote.read = async (key, opts) => {
        stop.abort();
        return await read(key, opts);
      };
      const r = await sync(B, "bidirectional", {
        transferByteBudget: 10, // one file
        signal: stop.signal,
      });
      assert.equal(r.abortReason, "cancelled");
      assert.equal(remote.calls.read, 1, "only the running one was finished");
    });
  }

  it("what a comparison has read does not stay in memory", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const [A, B] = [makeDevice(clock, remote), makeDevice(clock, remote)];
    for (let i = 0; i < 20; i++) {
      B.local.put(`${i}.md`, "b".repeat(50_000));
      A.local.put(`${i}.md`, "a".repeat(50_000), clock.now() + 60_000);
    }
    await sync(A);
    const results: WeakRef<ArrayBuffer>[] = [];
    const read = remote.read.bind(remote);
    remote.read = async (key, opts) => {
      const r = await read(key, opts);
      results.push(new WeakRef(r.bytes));
      return r;
    };
    let alive: number | undefined;
    const write = B.local.write.bind(B.local);
    B.local.write = async (key, content, opts) => {
      if (alive === undefined) {
        alive = 0;
        const compared = results.slice(0, 20);
        await collectGarbage();
        alive = compared.filter((r) => r.deref() !== undefined).length;
      }
      return await write(key, content, opts);
    };
    const r = await sync(B);
    assert.equal(r.countsByAction.download_overwrite, 20);
    assert.ok(alive! <= 1, `${alive} of 20 compared files are still in memory`);
  });

  it("A11: a large upload may take as long as its request, without a sign of progress", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("big.pdf", "a".repeat(40 << 20));
    const write = remote.write.bind(remote);
    remote.write = async (key, bytes, opts) => {
      const until = clock.now() + 600_000;
      while (clock.now() < until) {
        await new Promise((r) => setTimeout(r, 1));
      }
      return await write(key, bytes, opts);
    };
    await withFastWatchdog(clock, async () => {
      const r = await sync(A);
      assert.equal(r.status, "ok", r.abortReason);
    });
  });

  it("A11: a run without progress for 5 minutes is stopped and the lock released", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    const realList = remote.list.bind(remote);
    remote.list = () => new Promise(() => {}); // hangs forever
    const t0 = clock.now();
    await withFastWatchdog(clock, async () => {
      const r = await sync(A);
      assert.equal(r.status, "aborted");
      assert.equal(r.abortReason, "stalled");
      assert.match(r.abortDetail!, /listing/);
      assert.ok(r.phaseMs!.listing! >= 300_000);
    });
    assert.ok(clock.now() - t0 < 330_000);
    remote.list = realList;
    const r2 = await sync(A);
    assert.equal(r2.status, "ok");
  });

  it("A11: listing counts as progress with every page and folder", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    const realList = remote.list.bind(remote);
    remote.list = async (signal, onProgress) => {
      for (let page = 1; page <= 4; page++) {
        const until = clock.now() + 200_000;
        while (clock.now() < until) {
          await new Promise((r) => setTimeout(r, 1));
        }
        onProgress?.(page * 1000);
      }
      return await realList();
    };
    await withFastWatchdog(clock, async () => {
      const r = await sync(A);
      assert.equal(r.status, "ok", r.abortDetail);
    });
  });

  it("A11: a clock that is set back does not hide that a run hangs", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    let back = 0;
    remote.list = () => {
      clock.advance(-3_600_000);
      back = clock.now();
      return new Promise(() => {});
    };
    await withFastWatchdog(clock, async () => {
      const r = await sync(A);
      assert.equal(r.abortReason, "stalled");
    });
    assert.ok(clock.now() - back < 330_000);
  });

  it("A19: time that the device slept is not time without progress", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    A.local.put("a.md", "a");
    const realList = remote.list.bind(remote);
    remote.list = async () => {
      clock.advance(3_600_000); // the tablet was locked for an hour
      await new Promise((r) => setTimeout(r, 20));
      return await realList();
    };
    await withFastWatchdog(clock, async () => {
      const r = await sync(A);
      assert.equal(r.status, "ok", r.abortReason);
    });
  });
});

describe("Engine impl: a sync that the user can follow and stop (A19)", () => {
  /** B synced 300 files; A then moved them all to another folder. */
  const moved = async (n = 300) => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    A.local.put("stays.md", "s");
    for (let i = 0; i < n; i++) {
      A.local.put(`n${i}.md`, `c${i}`);
    }
    await sync(A);
    await sync(B);
    for (let i = 0; i < n; i++) {
      A.local.files.delete(`n${i}.md`);
      A.local.put(`attachments/n${i}.md`, `c${i}`);
    }
    const r = await sync(A, "bidirectional", {
      approvedMissing: { local: n },
    });
    assert.equal(r.status, "ok");
    remote.calls = {};
    B.local.calls = {};
    const approve = { approvedMissing: { remote: n } };
    return { clock, remote, B, approve };
  };

  it("asks about a large move before it checks a single file", async () => {
    const { remote, B } = await moved();
    for (const trigger of ["auto", "manual"] as const) {
      remote.calls = {};
      const r = await runSync(B.ports, defaultSettings(), ctx({ trigger }), {
        dryRun: false,
        includePlanInResult: true,
      });
      assert.equal(r.abortReason, "remote_mostly_missing_with_history");
      assert.equal(r.missing!.remote.missing, 300);
      assert.deepEqual(remote.calls, { readMarker: 1, list: 1 });
      // the dialog still shows what the sync would do
      const count = (action: string) =>
        r.plan!.items.filter((x) => x.action === action).length;
      assert.deepEqual(
        [count("download_create"), count("delete_local"), count("skip")],
        [300, 300, 0]
      );
    }
  });

  it("does not look up missing local files either before it asks", async () => {
    const { B } = await moved(0);
    for (let i = 0; i < 100; i++) {
      B.local.put(`k${i}.md`, "k");
    }
    await sync(B);
    for (let i = 0; i < 100; i++) {
      B.local.files.delete(`k${i}.md`);
    }
    B.local.calls = {};
    const r = await sync(B);
    assert.equal(r.abortReason, "local_mostly_missing_with_history");
    assert.equal(B.local.calls.stat ?? 0, 0);
  });

  it("confirms many missing files with one more listing and a few single requests", async () => {
    const { remote, B, approve } = await moved();
    const r = await sync(B, "bidirectional", approve);
    assert.equal(r.status, "ok");
    assert.equal(remote.calls.findExisting, 1);
    assert.ok(remote.calls.head! <= 16, `${remote.calls.head} requests`);
    assert.ok(remote.calls.head! >= 10, `${remote.calls.head} requests`);
    assert.equal(B.local.files.has("n0.md"), false);
    assert.equal(B.local.text("attachments/n299.md"), "c299");
  });

  it("asks for each of a few missing files, and for each without that listing", async () => {
    const few = await moved(50);
    assert.equal(
      (await sync(few.B, "bidirectional", few.approve)).status,
      "ok"
    );
    assert.equal(few.remote.calls.findExisting, undefined);
    assert.equal(few.remote.calls.head, 50);

    const old = await moved();
    (old.remote as { findExisting?: unknown }).findExisting = undefined;
    assert.equal(
      (await sync(old.B, "bidirectional", old.approve)).status,
      "ok"
    );
    assert.equal(old.remote.calls.head, 300);
  });

  it("deletes nothing when the second listing still has one of the files", async () => {
    const { remote, B, approve } = await moved();
    const real = remote.findExisting.bind(remote);
    remote.findExisting = async (keys, opts) => {
      remote.put("n7.md", "c7");
      return await real(keys, opts);
    };
    const r = await sync(B, "bidirectional", approve);
    assert.equal(r.abortReason, "remote_listing_inconsistent");
    assert.equal(B.local.mutations(), 0);
  });

  it("deletes nothing when both listings are wrong in the same way", async () => {
    const { remote, B, approve } = await moved();
    const realHead = remote.head.bind(remote);
    remote.head = async (key) => {
      const there = await realHead(key);
      return there ?? { key, token: "x", storedSize: 2, lastModifiedMs: 1 };
    };
    const r = await sync(B, "bidirectional", approve);
    assert.equal(r.abortReason, "remote_listing_inconsistent");
    assert.equal(B.local.mutations(), 0);
  });

  it("stops before any change when the second listing fails", async () => {
    const { remote, B, approve } = await moved();
    remote.failOps.add("findExisting");
    const r = await sync(B, "bidirectional", approve);
    assert.equal(r.abortReason, "listing_failed");
    assert.equal(r.failures.length, 0);
    assert.equal(B.local.mutations(), 0);
  });

  it("tells how far each phase is", async () => {
    const { B, approve } = await moved();
    const steps: SyncStep[] = [];
    await runSync(
      B.ports,
      defaultSettings(),
      ctx(),
      { dryRun: false, ...approve },
      { onStep: (x) => steps.push(x) }
    );
    const last = (phase: SyncStep["phase"]) =>
      steps.filter((x) => x.phase === phase).pop();
    assert.deepEqual(last("listing"), {
      phase: "listing",
      local: 301,
      remote: 301,
    });
    assert.deepEqual(last("probing"), {
      phase: "probing",
      done: 300,
      total: 300,
    });
    // the second listing shows as well
    assert.ok(
      steps.some((x) => x.phase === "probing" && x.total === 301 && x.done > 0)
    );
  });

  it("looks once whether a folder is empty, not once per deleted file", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const [A, B] = [makeDevice(clock, remote), makeDevice(clock, remote)];
    for (let i = 0; i < 40; i++) {
      A.local.put(`all/deep/${i}.md`, "x");
      A.local.put(`some/${i}.md`, "x");
      A.local.put(`stay/${i}.md`, "x");
    }
    await sync(A);
    await sync(B);
    for (let i = 0; i < 40; i++) {
      A.local.files.delete(`all/deep/${i}.md`);
      A.local.files.delete(`some/${i}.md`);
    }
    A.local.put("some/new.md", "x");
    const approve = { allowGuardOverride: true };
    await sync(A, "bidirectional", {
      ...approve,
      approvedMissing: { local: 80 },
    });
    B.local.calls = {};
    const r = await sync(B, "bidirectional", {
      ...approve,
      approvedMissing: { remote: 80 },
    });
    assert.equal(r.countsByAction.delete_local, 80);
    assert.equal(B.local.calls.removeFolderIfEmpty, 3); // all/deep/, all/, some/
  });

  it("tells how long each phase took", async () => {
    const { clock, remote, B, approve } = await moved();
    const real = remote.list.bind(remote);
    remote.list = async () => {
      clock.advance(7000);
      return await real();
    };
    const r = await sync(B, "bidirectional", approve);
    assert.equal(r.phaseMs!.listing, 7000);
    assert.equal(r.phaseMs!.executing, 0);
  });

  it("a stop ends the run after the files in progress, and the next run goes on", async () => {
    const { B, approve } = await moved();
    const stop = new AbortController();
    let done = 0;
    const r = await runSync(
      B.ports,
      defaultSettings(),
      ctx(),
      { dryRun: false, signal: stop.signal, ...approve },
      {
        onProgress: () => {
          if (++done === 20) {
            stop.abort();
          }
        },
      }
    );
    assert.deepEqual([r.status, r.abortReason], ["partial", "cancelled"]);
    assert.ok(done >= 20 && done < 30, `${done} files`);
    const r2 = await sync(B, "bidirectional", approve);
    assert.equal(r2.status, "ok");
    assert.equal(r2.countsByAction.download_create, 300 - done);
  });

  it("a stop ends a large download between two parts", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const [A, B] = [makeDevice(clock, remote), makeDevice(clock, remote)];
    A.local.put("big.pdf", "a".repeat(40 << 20));
    await sync(A);
    const stop = new AbortController();
    const readParts = remote.readParts.bind(remote);
    let given = 0;
    remote.readParts = async (key, opts) => {
      const { meta, parts } = await readParts(key, opts);
      const counted = async function* () {
        for await (const part of parts) {
          given++;
          stop.abort();
          yield part;
        }
      };
      return { meta, parts: counted() };
    };
    const r = await sync(B, "bidirectional", { signal: stop.signal });
    assert.deepEqual([r.status, r.abortReason], ["partial", "cancelled"]);
    assert.equal(given, 1);
    assert.deepEqual(r.failures, []);
    assert.deepEqual([...B.local.files.keys()], []);
  });

  it("a stop does not wait for a request that never ends", async () => {
    const { remote, B } = await moved();
    const realList = remote.list.bind(remote);
    remote.list = () => new Promise(() => {});
    const stop = new AbortController();
    const realSetTimeout = globalThis.setTimeout;
    const waits: number[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: the timer runs at once
    (globalThis as any).setTimeout = (fn: () => void, ms: number) => {
      waits.push(ms);
      return realSetTimeout(fn, 1);
    };
    try {
      const run = runSync(B.ports, defaultSettings(), ctx(), {
        dryRun: false,
        signal: stop.signal,
      });
      await new Promise((r) => realSetTimeout(r, 5));
      stop.abort();
      const r = await run;
      assert.deepEqual([r.status, r.abortReason], ["aborted", "cancelled"]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.deepEqual(waits, [10_000]);
    remote.list = realList;
    assert.notEqual((await sync(B)).status, "rejected_already_running");
  });
});
