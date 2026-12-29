/**
 * Randomised multi-device simulation (DESIGN.md 16.4, T-SIM-01) and fault injection (16.5,
 * T-SIM-02), amended by AMENDMENTS-1: A1 (torn write, save after write), A2 (I1 does not count
 * bucket history), A6, A8 (per-key first sync: I6 becomes "no deletion of a key without base"),
 * A15 (case-insensitive and NFD-normalising file systems in part of the seeds).
 *
 * Environment:
 *   SIM_SEED=<n>          run only this seed (both suites)
 *   SIM_SEEDS=<n>         number of seeds for T-SIM-01 (default 100)
 *   SIM_STEPS=<n>         steps per seed (default 40)
 *   SIM_FAULT_SEEDS=<n>   number of seeds for T-SIM-02 (default: two per fault kind)
 * A failure prints the seed, the file-system mode and the action log. Re-run with SIM_SEED.
 */
import { strict as assert } from "assert";
import type { EncryptionMode, SyncMode } from "../../src/sync/types";
import {
  type Device,
  FakePortError,
  OWN_DATA_JSON,
  OWN_PLUGIN_DIR,
  Rng,
  World,
  fromBytes,
  hashBytes,
  isTempKey,
  normEtag,
  toBytes,
} from "./fakes";
import {
  type Run,
  callsOf,
  dataMutations,
  describeRun,
  item,
  localDeletions,
  nonNoopItems,
  remoteDeletes,
  skipReasons,
  sync,
} from "./harness";

const envInt = (name: string, def: number): number => {
  const v = process.env[name];
  return v === undefined || v === "" ? def : Number.parseInt(v, 10);
};

const ONE_SEED = process.env.SIM_SEED ? envInt("SIM_SEED", 1) : undefined;
const STEPS = envInt("SIM_STEPS", 40);

type FsMode = "exact" | "case_insensitive" | "nfd";

const FOLDERS = ["", "Notes", "Daily", "_templates", "Projects/Alpha", "Projects/Beta", "a/b/c", ".obsidian/snippets", ".obsidian/plugins/dataview"];
const NAMES = ["todo", "idea", "log", "plan", "draft", "_index", "Readme", "Meeting"];
const UNICODE = ["caf\u00e9", "r\u00e9sum\u00e9", "na\u00efve", "\u00c9t\u00e9"];
const SKIP_PATHS = [".DS_Store", "Notes/.DS_Store", ".obsidian/workspace.json", OWN_DATA_JSON, ".trash/old.md"];

function fold(k: string): string {
  return k.normalize("NFC").toLowerCase();
}

export function syncableKey(k: string): boolean {
  if (k.startsWith(OWN_PLUGIN_DIR)) return false;
  const segs = k.split("/");
  const inCfg = segs[0] === ".obsidian";
  if (segs.some((s) => s === ".DS_Store" || s.startsWith("._"))) return false;
  if (!inCfg && segs.some((s) => s.startsWith("."))) return false;
  if (inCfg && segs.slice(1).some((s) => s === "workspace.json" || s === "workspace" || s === "workspace-mobile.json")) return false;
  if (isTempKey(k) || k.endsWith(".icloud")) return false;
  return true;
}

function fsModeFor(seed: number): FsMode {
  return seed % 5 === 3 ? "case_insensitive" : seed % 5 === 4 ? "nfd" : "exact";
}

function encryptionFor(seed: number): EncryptionMode {
  return seed % 2 === 0 ? "rclone-base64" : "none";
}

const ALLOWED_ABORTS = new Set([
  "guard_tripped",
  "remote_mostly_missing_with_history",
  "local_mostly_missing_with_history",
  "remote_empty_with_history",
  "local_empty_with_history",
]);

class Sim {
  readonly w: World;
  readonly A: Device;
  readonly B: Device;
  readonly rng: Rng;
  readonly log: string[] = [];
  initialCount = 0;
  removals = 0;
  faultActive = false;

  constructor(
    readonly seed: number,
    readonly fsMode: FsMode,
    readonly encryption: EncryptionMode,
    readonly repro = `SIM_SEED=${seed}`
  ) {
    this.rng = new Rng(seed);
    this.w = new World({ encryption, password: encryption === "none" ? "" : "pw" });
    const settings = { syncConfigDir: true, protectModifyPercentage: 100 };
    this.A = this.w.device("A", { settings });
    this.B = this.w.device("B", {
      settings,
      caseInsensitive: fsMode === "case_insensitive",
      normalize: fsMode === "nfd" ? "NFD" : "none",
    });
  }

  get devices(): Device[] {
    return [this.A, this.B];
  }

  other(d: Device): Device {
    return d === this.A ? this.B : this.A;
  }

  note(s: string): void {
    this.log.push(`[t=${this.w.clock.now()}] ${s}`);
  }

  content(n: number): string {
    return `${this.rng.text(Math.max(0, n))}`;
  }

  randomPath(): string {
    const folder = this.rng.pick(FOLDERS);
    // SPEC-AMBIGUITY: A5 counts base keys that do not "survive the skip rules" as missing, and
    // on an NFD-normalising device every non-ASCII name is a permanent collision group (DESIGN.md
    // 5.4). A high share of such names would trip A5 legitimately, so the share is kept low.
    const useUnicode = this.fsMode !== "exact" ? this.rng.chance(0.1) : this.rng.chance(0.05);
    const base = useUnicode ? this.rng.pick(UNICODE) : this.rng.pick(NAMES);
    const ext = folder.startsWith(".obsidian") ? (this.rng.chance(0.5) ? ".css" : ".json") : ".md";
    const name = `${base}-${this.rng.int(0, 400)}${ext}`;
    return folder ? `${folder}/${name}` : name;
  }

  caseVariant(k: string): string {
    const segs = k.split("/");
    const i = this.rng.int(0, segs.length - 1);
    if (segs[i].startsWith(".")) return k;
    const s = segs[i];
    segs[i] = s[0] === s[0].toUpperCase() ? s[0].toLowerCase() + s.slice(1) : s[0].toUpperCase() + s.slice(1);
    return segs.join("/");
  }

  userKeys(d: Device): string[] {
    return d.local.liveKeys().filter(syncableKey);
  }

  async setup(): Promise<void> {
    const n = this.rng.int(20, 60);
    const used = new Set<string>();
    while (used.size < n) used.add(this.randomPath());
    for (const k of used) this.A.local.put(k, this.content(this.rng.int(0, 3072)));
    for (const k of SKIP_PATHS) this.A.local.put(k, `skip ${k}`);
    this.B.local.put(".obsidian/workspace.json", "B workspace");
    this.B.local.put(OWN_DATA_JSON, '{"B":true}');
    this.initialCount = n;
    this.note(`setup ${n} files on A`);
    await this.syncDevice(this.A, "bidirectional", 100);
    await this.syncDevice(this.B, "bidirectional", 100);
  }

  tick(): void {
    this.w.clock.advance(this.rng.int(1, 3000));
  }

  async step(i: number): Promise<void> {
    this.tick();
    const d = this.rng.pick(this.devices);
    const action = this.rng.weighted([
      [20, "edit"],
      [10, "create"],
      [10, "delete"],
      [8, "rename"],
      [5, "edit_both"],
      [2, "touch"],
      [1, "edit_skip_path"],
      [30, "sync"],
      [5, "clock"],
    ] as const);
    const keys = this.userKeys(d);
    switch (action) {
      case "edit": {
        if (keys.length === 0) return;
        const k = this.rng.pick(keys);
        d.local.put(k, this.content(this.rng.int(0, 3072)));
        this.note(`${i} ${d.name} edit ${k}`);
        return;
      }
      case "create": {
        const otherKeys = this.userKeys(this.other(d)).filter((k) => !d.local.has(k));
        let k: string;
        if (otherKeys.length > 0 && this.rng.chance(0.4)) k = this.rng.pick(otherKeys);
        else if (keys.length > 0 && this.fsMode !== "exact" && this.rng.chance(0.3)) k = this.caseVariant(this.rng.pick(keys));
        else k = this.randomPath();
        if (d.local.has(k) && this.fsMode === "exact") return;
        d.local.put(k, this.content(this.rng.int(0, 3072)));
        this.note(`${i} ${d.name} create ${k}`);
        return;
      }
      case "delete": {
        if (keys.length === 0 || this.removals >= this.initialCount * 0.25) return;
        const k = this.rng.pick(keys);
        d.local.remove(k);
        this.removals++;
        this.note(`${i} ${d.name} delete ${k}`);
        return;
      }
      case "rename": {
        if (keys.length === 0 || this.removals >= this.initialCount * 0.25) return;
        const k = this.rng.pick(keys);
        const to = this.randomPath();
        if (d.local.has(to)) return;
        d.local.rename(k, to);
        this.removals++;
        this.note(`${i} ${d.name} rename ${k} -> ${to}`);
        return;
      }
      case "edit_both": {
        const both = this.userKeys(this.A).filter((k) => this.B.local.has(k));
        if (both.length === 0) return;
        const k = this.rng.pick(both);
        this.A.local.put(k, this.content(this.rng.int(0, 3072)));
        this.tick();
        this.B.local.put(k, this.content(this.rng.int(0, 3072)));
        this.note(`${i} A+B edit ${k}`);
        return;
      }
      case "touch": {
        if (keys.length === 0) return;
        const k = this.rng.pick(keys);
        const e = d.local.entry(k);
        if (!e) return;
        d.local.put(k, e.bytes);
        this.note(`${i} ${d.name} touch ${k}`);
        return;
      }
      case "edit_skip_path": {
        const k = this.rng.pick(SKIP_PATHS);
        d.local.put(k, this.content(20));
        this.note(`${i} ${d.name} edit skip path ${k}`);
        return;
      }
      case "sync": {
        const mode = this.rng.weighted([
          [80, "bidirectional"],
          [10, "pull"],
          [10, "push"],
        ] as const);
        const p = this.rng.weighted([
          [75, 100],
          [20, 10],
          [5, 0],
        ] as const);
        await this.syncDevice(d, mode, p);
        return;
      }
      case "clock": {
        const ms = this.rng.int(1000, 86_400_000);
        this.w.clock.advance(ms);
        this.note(`${i} clock +${ms}`);
        return;
      }
    }
  }

  async syncDevice(d: Device, mode: SyncMode, p: number): Promise<Run> {
    const run = await sync(d, { mode, trigger: "auto", settings: { protectModifyPercentage: p } });
    const r = run.result;
    this.note(
      `sync ${d.name} ${mode} p=${p}: ${r.status}${r.abortReason ? `/${r.abortReason}` : ""} ` +
        nonNoopItems(run)
          .filter((x) => x.action !== "skip")
          .map((x) => `${x.action}:${x.key}`)
          .join(" ")
    );
    this.checkRun(run, p);
    return run;
  }

  /** Invariants checked after every sync: I1, I5, I6 (A8), I8, I9 and the guard. */
  checkRun(run: Run, p: number): void {
    const r = run.result;
    const d = run.device;
    if (!this.faultActive) {
      assert.ok(r.status === "ok" || (r.status === "aborted" && ALLOWED_ABORTS.has(r.abortReason as string)), `unexpected result: ${describeRun(run)}`);
      assert.deepEqual(r.failures, [], `no failures without faults: ${describeRun(run)}`);
      if (this.fsMode === "exact") assert.deepEqual(r.runtimeSkips, [], `no runtime skips: ${describeRun(run)}`);
    }
    // I1
    const lost = this.w.silentLosses();
    assert.deepEqual(lost.map((x) => `${x.owner}:${x.key}:${x.why}`), [], "I1: no silent loss");
    // I5
    if (r.mode === "pull") {
      assert.deepEqual(callsOf(run, "remote", "write", true), [], "I5: pull wrote a remote object");
      assert.deepEqual(callsOf(run, "remote", "delete", true), [], "I5: pull deleted a remote object");
      assert.deepEqual(localDeletions(run).filter(syncableKey), [], "I5: pull deleted a local file");
    }
    if (r.mode === "push") {
      assert.deepEqual(callsOf(run, "local", "write", true), [], "I5: push wrote a local file");
      assert.deepEqual(callsOf(run, "local", "trash", true), [], "I5: push trashed a local file");
      // A2: the replaced bucket versions that were never synced here go to the local trash
      const replaced = (r.plan?.items ?? []).filter((x) => x.action === "upload_overwrite" && ["N4", "B3", "B5"].includes(x.row));
      const copies = callsOf(run, "local", "trashBytes", true);
      assert.ok(copies.length <= replaced.length, `I5: push wrote more than the replaced versions: ${describeRun(run)}`);
      assert.deepEqual(callsOf(run, "remote", "delete", true), [], "I5: push deleted a remote object");
    }
    // I10 (A21): after a one-way run the target holds the source's version of every file of the source
    if (r.mode !== "bidirectional" && r.status === "ok" && !this.faultActive && this.fsMode === "exact") {
      const local = this.liveMap(d.local.liveKeys(), (k) => d.local.files.get(k)?.bytes, new Set());
      const remote = this.liveMap(this.w.bucket.liveKeys(), (k) => this.w.bucket.objects.get(k)?.bytes, new Set());
      const [source, target] = r.mode === "pull" ? [remote, local] : [local, remote];
      const other = [...source].filter(([k, h]) => target.get(k) !== h).map(([k]) => k);
      assert.deepEqual(other, [], `I10: not the source's version after ${r.mode}: ${describeRun(run)}`);
    }
    // I6 (A8) and I8: every deletion had a base record whose surviving side was unchanged.
    for (const k of remoteDeletes(run)) {
      const b = run.pre.base.get(k);
      assert.ok(b, `I6: remote delete of ${k} without base`);
      const pr = run.pre.remote.get(k);
      assert.ok(pr, `I8: remote delete of ${k} that was not listed`);
      assert.equal(pr.etag, normEtag(b.remote.token), `I8: remote ${k} changed since base but deleted`);
      if (this.fsMode === "exact") assert.ok(!run.pre.local.has(k), `I8: remote delete of ${k} while present locally`);
    }
    const failedWrites = new Set(callsOf(run, "local", "write", false).map((c) => c.key as string));
    for (const k of localDeletions(run).filter((x) => syncableKey(x) && !failedWrites.has(x))) {
      let b = run.pre.base.get(k);
      if (!b && this.fsMode !== "exact") {
        const cands = [...run.pre.base.values()].filter((x) => fold(x.key) === fold(k));
        if (cands.length === 1) b = cands[0];
        else continue;
      }
      assert.ok(b, `I6: local deletion of ${k} without base`);
      const pl = run.pre.local.get(k);
      assert.ok(pl);
      assert.equal(pl.size, b.local.size, `I8: local ${k} size changed since base but deleted`);
      assert.equal(pl.mtimeMs, b.local.mtimeMs, `I8: local ${k} mtime changed since base but deleted`);
      if (this.fsMode === "exact") assert.ok(!run.pre.remote.has(b.key), `I8: local delete of ${k} while on the remote`);
    }
    // I9: no port call names a key skipped by rules 1 to 11.
    const touched = run.calls.filter((c) => c.key !== undefined && (SKIP_PATHS.includes(c.key) || c.key.startsWith(OWN_PLUGIN_DIR)));
    assert.deepEqual(touched.map((c) => `${c.port}.${c.op}:${c.key}`), [], "I9: skip-rule key touched");
    // Guard
    const plan = r.plan;
    if (plan && (r.abortReason === undefined || r.abortReason === "guard_tripped")) {
      const m = plan.items.filter((x) => x.guardCounted).length;
      assert.equal(plan.guard.m, m, "guard m equals the counted items");
      const trips = p >= 100 ? false : p === 0 ? m >= 1 : m >= 10 && 100 * m >= p * plan.guard.d;
      if (trips) {
        assert.equal(r.status, "aborted", `guard bypassed: m=${m} d=${plan.guard.d} p=${p}`);
        assert.equal(r.abortReason, "guard_tripped");
        assert.deepEqual(dataMutations(run), [], "guard trip made changes");
      } else {
        assert.notEqual(r.abortReason, "guard_tripped", `guard tripped wrongly: m=${m} d=${plan.guard.d} p=${p}`);
      }
    }
    assert.ok(d);
  }

  /**
   * Keys of case or normalisation collision groups (DESIGN.md 5.4: skipped on purpose, never
   * converge), over live files, remote objects and base records of both devices.
   */
  excludedKeys(): Set<string> {
    const all = new Set<string>([
      ...this.A.local.liveKeys(),
      ...this.B.local.liveKeys(),
      ...this.w.bucket.liveKeys(),
      ...this.A.rawBase().keys(),
      ...this.B.rawBase().keys(),
    ]);
    const groups = new Map<string, Set<string>>();
    for (const k of all) {
      if (!syncableKey(k)) continue;
      const g = groups.get(fold(k)) ?? new Set<string>();
      g.add(k);
      groups.set(fold(k), g);
    }
    const out = new Set<string>();
    for (const g of groups.values()) if (g.size > 1) for (const k of g) out.add(k);
    return out;
  }

  liveMap(keys: string[], get: (k: string) => ArrayBuffer | undefined, excluded: Set<string>): Map<string, string> {
    const m = new Map<string, string>();
    for (const k of keys) {
      if (!syncableKey(k) || excluded.has(k)) continue;
      const b = get(k);
      if (b) m.set(k, hashBytes(b));
    }
    return m;
  }

  /** I2, I3, I4: converge with A, B, A bidirectional, then check equality and quiet state. */
  async converge(): Promise<void> {
    this.faultActive = false;
    for (const d of this.devices) {
      d.local.clearFaults();
      d.remote.clearFaults();
      d.history.failApplyWhen = null;
      d.history.faults.clear();
    }
    this.w.bucket.pageSize = 1000;
    this.note("converge");
    for (const d of [this.A, this.B, this.A]) {
      this.tick();
      const run = await this.syncDevice(d, "bidirectional", 100);
      assert.equal(run.result.status, "ok", `convergence run of ${d.name}: ${describeRun(run)}`);
    }
    const excluded = this.excludedKeys();
    if (this.fsMode === "exact") assert.deepEqual([...excluded], [], "no collision groups in exact mode");
    const a = this.liveMap(this.A.local.liveKeys(), (k) => this.A.local.files.get(k)?.bytes, excluded);
    const b = this.liveMap(this.B.local.liveKeys(), (k) => this.B.local.files.get(k)?.bytes, excluded);
    const rm = this.liveMap(this.w.bucket.liveKeys(), (k) => this.w.bucket.objects.get(k)?.bytes, excluded);
    const show = (m: Map<string, string>) => [...m.entries()].sort().map(([k, h]) => `${k}=${h.slice(0, 8)}`);
    assert.deepEqual(show(a), show(rm), "I2: A equals the remote");
    assert.deepEqual(show(b), show(rm), "I2: B equals the remote");
    // I3
    const idle = await sync(this.A, { mode: "bidirectional", trigger: "auto", settings: { protectModifyPercentage: 100 } });
    assert.equal(idle.result.status, "ok");
    assert.deepEqual(nonNoopItems(idle).map((x) => `${x.action}:${x.key}`), [], "I3: idle run plans only noop");
    // I4
    for (const d of this.devices) {
      for (const [k, rec] of d.base()) {
        if (excluded.has(k) || [...excluded].some((x) => fold(x) === fold(k))) continue;
        const e = d.local.entry(k);
        const o = this.w.bucket.objects.get(k);
        assert.ok(e && o, `I4: ${d.name} base for ${k} with a missing side`);
        assert.equal(rec.local.size, e.bytes.byteLength, `I4: ${d.name} ${k} size`);
        assert.equal(rec.local.mtimeMs, e.mtimeMs, `I4: ${d.name} ${k} mtime`);
        assert.equal(normEtag(rec.remote.token), o.etag, `I4: ${d.name} ${k} token`);
      }
    }
    assert.deepEqual(this.w.silentLosses().map((x) => `${x.owner}:${x.key}:${x.why}`), [], "I1 after convergence");
  }

  fingerprint(): string {
    const dev = (d: Device) => ({
      files: d.local.liveKeys().map((k) => `${k}=${hashBytes(d.local.files.get(k)?.bytes as ArrayBuffer)}`),
      trash: d.local.trashBin.map((t) => `${t.key}=${hashBytes(t.bytes)}`),
    });
    return JSON.stringify({
      A: dev(this.A),
      B: dev(this.B),
      remote: this.w.bucket.liveKeys().map((k) => `${k}=${this.w.bucket.objects.get(k)?.etag}`),
    });
  }

  wrap(e: unknown): Error {
    const msg = e instanceof Error ? e.message : String(e);
    const err = new Error(
      `SIM failure, reproduce with ${this.repro} (fsMode=${this.fsMode}, encryption=${this.encryption}):\n` +
        `${msg}\n--- action log ---\n${this.log.join("\n")}`
    );
    if (e instanceof Error) err.stack = `${err.message}\n${e.stack ?? ""}`;
    return err;
  }
}

async function runSim(seed: number, steps: number): Promise<Sim> {
  const sim = new Sim(seed, fsModeFor(seed), encryptionFor(seed));
  try {
    await sim.setup();
    for (let i = 0; i < steps; i++) await sim.step(i);
    await sim.converge();
  } catch (e) {
    throw sim.wrap(e);
  }
  return sim;
}

function seedList(count: number): number[] {
  if (ONE_SEED !== undefined) return [ONE_SEED];
  return Array.from({ length: count }, (_, i) => i + 1);
}

describe("sync/sim: randomised two-device simulation (T-SIM-01)", function () {
  this.timeout(600_000);
  for (const seed of seedList(envInt("SIM_SEEDS", 100))) {
    it(`seed ${seed} (${fsModeFor(seed)}, ${encryptionFor(seed)})`, async () => {
      await runSim(seed, STEPS);
    });
  }

  it("I7: the same seed gives the same action log and final state", async () => {
    const seed = ONE_SEED ?? 7;
    const a = await runSim(seed, STEPS);
    const b = await runSim(seed, STEPS);
    assert.deepEqual(b.log, a.log);
    assert.equal(b.fingerprint(), a.fingerprint());
  });
});

// ---------------------------------------------------------------------------
// Fault injection (T-SIM-02)
// ---------------------------------------------------------------------------

const FAULTS = [
  "remote_list_fails",
  "local_list_fails",
  "upload_fails_kth",
  "download_fails_after_trash",
  "crash_after_put",
  "crash_after_local_write",
  "racing_remote_write",
  "probe_fails",
  "partially_loaded_vault",
  "torn_write",
  "save_after_write",
] as const;
type FaultKind = (typeof FAULTS)[number];

function syncedKeys(sim: Sim): string[] {
  const ex = sim.excludedKeys();
  return sim.w.bucket
    .liveKeys()
    .filter((k) => syncableKey(k) && !ex.has(k) && sim.A.local.has(k) && sim.B.local.has(k) && !k.startsWith(".obsidian/"));
}

async function injectFault(sim: Sim, kind: FaultKind): Promise<void> {
  const { w, rng } = sim;
  const X = rng.pick(sim.devices);
  const Y = sim.other(X);
  const keys = syncedKeys(sim);
  assert.ok(keys.length >= 4, "enough synced keys for a fault");
  const k = rng.pick(keys);
  sim.note(`FAULT ${kind} on ${X.name} key ${k}`);
  const edit = (d: Device, key: string, text?: string) => {
    sim.tick();
    d.local.put(key, text ?? `${d.name} ${rng.text(rng.int(5, 400))}`);
  };
  const pushFrom = async (d: Device) => {
    sim.tick();
    const r = await sim.syncDevice(d, "bidirectional", 100);
    assert.equal(r.result.status, "ok", describeRun(r));
  };
  sim.faultActive = true;

  switch (kind) {
    case "remote_list_fails":
    case "local_list_fails": {
      edit(X, k);
      if (kind === "remote_list_fails") {
        w.bucket.pageSize = 7;
        const which = rng.pick([1, 2, "last", "truncated"] as const);
        if (which === "truncated") X.remote.truncateLastPage = true;
        else X.remote.failList(which);
      } else {
        X.local.listError = new FakePortError("listing", "injected local listing failure");
      }
      const run = await sim.syncDevice(X, "bidirectional", 100);
      assert.equal(run.result.status, "aborted");
      assert.deepEqual(dataMutations(run), []);
      assert.equal(X.history.snapshot(), run.pre.historySnapshot, "history byte-identical");
      return;
    }
    case "upload_fails_kth": {
      const edits = rng.shuffle(keys).slice(0, 4);
      for (const e of edits) edit(X, e);
      const victim = keys.find((x) => !edits.includes(x));
      if (victim) X.local.remove(victim);
      X.remote.failOp("write", rng.int(1, 4));
      const run = await sim.syncDevice(X, "bidirectional", 100);
      const failed = callsOf(run, "remote", "write", false).map((c) => c.key as string);
      assert.equal(failed.length, 1);
      assert.deepEqual(X.base().get(failed[0]), run.pre.base.get(failed[0]), "failed key keeps its base");
      for (const e of edits.filter((x) => x !== failed[0])) {
        assert.equal(X.base().get(e)?.local.size, X.local.entry(e)?.bytes.byteLength, `${e} base updated`);
      }
      assert.deepEqual(remoteDeletes(run), [], "S5.3: no deletions this run");
      assert.deepEqual(localDeletions(run).filter(syncableKey), []);
      return;
    }
    case "download_fails_after_trash": {
      edit(X, k, "X version (older)");
      edit(Y, k, "Y version (newer)");
      sim.faultActive = false;
      await pushFrom(Y);
      sim.faultActive = true;
      X.local.failOp("write_after_trash", (key) => key === k);
      await sim.syncDevice(X, "bidirectional", 100);
      assert.ok(!X.local.has(k), "local file missing after the failed write");
      assert.ok(X.local.trashedContents(k).includes("X version (older)"), "trash holds the old bytes");
      X.local.clearFaults();
      sim.faultActive = false;
      await pushFrom(X);
      assert.equal(X.local.content(k), w.bucket.content(k), "restored from the remote");
      assert.ok(X.local.trashedContents(k).includes("X version (older)"));
      return;
    }
    case "crash_after_put":
    case "crash_after_local_write": {
      if (kind === "crash_after_put") edit(X, k);
      else {
        edit(Y, k);
        sim.faultActive = false;
        await pushFrom(Y);
        sim.faultActive = true;
      }
      let crashed = false;
      X.history.failApplyWhen = (changes) => {
        if (crashed) return false;
        const hit = changes.some((c) => c.kind === "upsert" && c.record.key === k);
        if (hit) crashed = true;
        return hit;
      };
      await sim.syncDevice(X, "bidirectional", 100);
      assert.ok(crashed, "the base write of the key was attempted");
      X.history.failApplyWhen = null;
      sim.faultActive = false;
      sim.tick();
      const next = await sim.syncDevice(X, "bidirectional", 100);
      assert.equal(next.result.status, "ok", describeRun(next));
      assert.equal(item(next, k)?.action, "adopt", `recovered by adoption: ${describeRun(next)}`);
      assert.ok(!callsOf(next, "remote", "write").some((c) => c.key === k), "no upload");
      assert.ok(!callsOf(next, "local", "write").some((c) => c.key === k), "no download");
      assert.ok(!next.result.conflicts.some((c) => c.key === k), "no conflict");
      if (kind === "crash_after_put") {
        assert.notEqual(item(next, k)?.equalBy, "quick_last_modified");
      }
      return;
    }
    case "racing_remote_write": {
      edit(X, k);
      const bytes = toBytes(`device C ${rng.text(50)}`);
      let done = false;
      X.remote.onBeforeOp = (op, key) => {
        if (!done && op === "write" && key === k) {
          done = true;
          w.loss.raceHashes.add(hashBytes(bytes));
          w.bucket.externalWrite(k, bytes);
        }
      };
      await sim.syncDevice(X, "bidirectional", 100);
      return; // I1 is checked by syncDevice (racing versions may rely on bucket history)
    }
    case "probe_fails": {
      const nk = `probe/${rng.int(0, 99999)}.md`;
      X.local.put(nk, "xx-AAAA");
      sim.tick();
      w.bucket.seed(nk, "yy-BBBB");
      X.remote.failOp("head", (key) => key === nk);
      X.remote.failOp("read", (key) => key === nk);
      const run = await sim.syncDevice(X, "bidirectional", 100);
      assert.ok(skipReasons(run, nk).includes("probe_failed"), describeRun(run));
      assert.equal(X.local.content(nk), "xx-AAAA");
      assert.equal(w.bucket.content(nk), "yy-BBBB");
      assert.notEqual(run.result.status, "ok");
      return;
    }
    case "partially_loaded_vault": {
      const cands = keys.filter((key) => {
        const b = X.base().get(key);
        return b && normEtag(b.remote.token) === w.bucket.etagOf(key);
      });
      const n = Math.max(1, Math.floor(cands.length * 0.05));
      X.local.hideFromList(rng.shuffle(cands).slice(0, n));
      const run = await sim.syncDevice(X, "bidirectional", 100);
      assert.equal(run.result.status, "aborted");
      assert.equal(run.result.abortReason, "local_listing_inconsistent");
      assert.deepEqual(dataMutations(run), []);
      return;
    }
    case "torn_write": {
      edit(Y, k);
      sim.faultActive = false;
      await pushFrom(Y);
      sim.faultActive = true;
      const before = X.local.content(k);
      X.local.failOp("write_rename", (key) => key === k);
      await sim.syncDevice(X, "bidirectional", 100);
      assert.equal(X.local.content(k), before, "target untouched by a torn write");
      assert.ok(X.local.tempFiles().length >= 1, "temp file left behind");
      return;
    }
    case "save_after_write": {
      edit(Y, k);
      sim.faultActive = false;
      await pushFrom(Y);
      sim.faultActive = true;
      const userText = `user saved right after the download ${rng.text(rng.int(1, 300))}`;
      let fired = false;
      X.local.onAfterWrite = (key) => {
        if (!fired && key === k) {
          fired = true;
          w.clock.advance(5);
          X.local.put(k, userText);
        }
      };
      await sim.syncDevice(X, "bidirectional", 100);
      assert.ok(fired);
      (sim as unknown as { saved?: [string, string] }).saved = [k, userText];
      return;
    }
  }
}

describe("sync/sim: fault injection (T-SIM-02)", function () {
  this.timeout(600_000);
  const count = envInt("SIM_FAULT_SEEDS", FAULTS.length * 2);
  for (const seed of seedList(count)) {
    const kind = FAULTS[(seed - 1) % FAULTS.length];
    it(`seed ${seed}: ${kind} (${fsModeFor(seed)})`, async () => {
      const sim = new Sim(seed + 10_000, fsModeFor(seed), encryptionFor(seed), `SIM_SEED=${seed} --grep T-SIM-02`);
      try {
        await sim.setup();
        for (let i = 0; i < Math.min(STEPS, 15); i++) await sim.step(i);
        await sim.converge();
        await injectFault(sim, kind);
        await sim.converge();
        const saved = (sim as unknown as { saved?: [string, string] }).saved;
        if (saved) assert.equal(sim.w.bucket.content(saved[0]), saved[1], "the save after the write reaches the remote");
        assert.ok(!sim.w.bucket.liveKeys().some((key) => key.includes(".rs-tmp-")), "temp files never uploaded");
      } catch (e) {
        throw sim.wrap(e);
      }
    });
  }
});

void fromBytes;
