/**
 * Runs the engine (runSync from src/sync/engine, DESIGN.md section 2) against the fakes and
 * collects what a test needs: the result, every port call of the run, callbacks, and the state
 * before the run (for deletion-evidence checks).
 */
import { strict as assert } from "assert";
import { runSync } from "../../src/sync/engine";
import type {
  BaseRecord,
  EngineSettings,
  PlanItem,
  SyncCallbacks,
  SyncMode,
  SyncPhase,
  SyncProgress,
  SyncResult,
  SyncTrigger,
  SyncWarning,
} from "../../src/sync/types";
import {
  type CallRecord,
  type Device,
  hashBytes,
  isAnyMutation,
  isDataMutation,
  type MemRemote,
  normEtag,
  runContext,
} from "./fakes";

export interface SyncOpts {
  /** A20: files that something else keeps up to date. */
  updatedElsewhere?: string[];
  mode?: SyncMode;
  dryRun?: boolean;
  trigger?: SyncTrigger;
  allowGuardOverride?: boolean;
  settings?: Partial<EngineSettings>;
  callbacks?: SyncCallbacks;
  signal?: AbortSignal;
  /** Default true: ask for the plan in the result of real runs too. */
  includePlan?: boolean;
}

export interface PreState {
  base: Map<string, BaseRecord>;
  local: Map<string, { size: number; mtimeMs: number; hash: string }>;
  /** Remote objects by key: normalised ETag and content hash. */
  remote: Map<string, { etag: string; hash: string }>;
  historySnapshot: string;
}

export interface Run {
  device: Device;
  remote: MemRemote;
  settings: EngineSettings;
  result: SyncResult;
  calls: CallRecord[];
  phases: SyncPhase[];
  progress: SyncProgress[];
  warnings: SyncWarning[];
  pre: PreState;
}

export function captureState(dev: Device): PreState {
  const local = new Map<string, { size: number; mtimeMs: number; hash: string }>();
  for (const [k, e] of dev.local.files) {
    local.set(k, { size: e.bytes.byteLength, mtimeMs: e.mtimeMs, hash: hashBytes(e.bytes) });
  }
  const remote = new Map<string, { etag: string; hash: string }>();
  for (const [k, o] of dev.bucket.objects) remote.set(k, { etag: o.etag, hash: hashBytes(o.bytes) });
  return { base: dev.base(), local, remote, historySnapshot: dev.history.snapshot() };
}

export async function sync(dev: Device, opts: SyncOpts = {}): Promise<Run> {
  const settings: EngineSettings = { ...dev.settings, ...(opts.settings ?? {}) };
  if (opts.mode) settings.syncDirection = opts.mode;
  const trigger: SyncTrigger = opts.trigger ?? (opts.dryRun ? "dry" : "manual");
  const phases: SyncPhase[] = [];
  const progress: SyncProgress[] = [];
  const warnings: SyncWarning[] = [];
  const user = opts.callbacks ?? {};
  const callbacks: SyncCallbacks = {
    onPhase: (p) => {
      phases.push(p);
      user.onPhase?.(p);
    },
    onProgress: (p) => {
      progress.push({ ...p });
      user.onProgress?.(p);
    },
    onWarning: (w) => {
      warnings.push(w);
      user.onWarning?.(w);
    },
  };
  const pre = captureState(dev);
  const remote = dev.remote;
  const mark = dev.world.recorder.mark();
  const result = await runSync(
    dev.ports(),
    settings,
    { ...runContext(dev.vaultId, trigger), updatedElsewhere: opts.updatedElsewhere },
    {
      dryRun: opts.dryRun ?? false,
      allowGuardOverride: opts.allowGuardOverride,
      includePlanInResult: opts.includePlan ?? true,
      signal: opts.signal,
    },
    callbacks
  );
  const calls = dev.world.recorder.since(mark).filter((c) => c.owner === dev.name);
  return { device: dev, remote, settings, result, calls, phases, progress, warnings, pre };
}

// ---------------------------------------------------------------------------
// Call filters
// ---------------------------------------------------------------------------

export function dataMutations(run: Run): CallRecord[] {
  return run.calls.filter((c) => isDataMutation(c) && c.ok);
}

export function anyMutations(run: Run): CallRecord[] {
  return run.calls.filter((c) => isAnyMutation(c) && c.ok);
}

export function callsOf(run: Run, port: CallRecord["port"], op: string, ok?: boolean): CallRecord[] {
  return run.calls.filter((c) => c.port === port && c.op === op && (ok === undefined || c.ok === ok));
}

export function keysOf(calls: CallRecord[]): string[] {
  return calls.map((c) => c.key as string).sort();
}

export function remoteDeletes(run: Run): string[] {
  return keysOf(callsOf(run, "remote", "delete", true));
}

export function remoteWrites(run: Run): string[] {
  return keysOf(callsOf(run, "remote", "write", true));
}

export function remoteReads(run: Run): string[] {
  return keysOf(callsOf(run, "remote", "read"));
}

export function localWrites(run: Run): string[] {
  return keysOf(callsOf(run, "local", "write", true));
}

/** Local files that existed before the run and are gone after it (trash or otherwise). */
export function localDeletions(run: Run): string[] {
  const dev = run.device;
  return [...run.pre.local.keys()].filter((k) => !dev.local.files.has(k) && !isHelperKey(k)).sort();
}

function isHelperKey(k: string): boolean {
  const last = k.split("/").pop() ?? "";
  return last.startsWith(".") && (last.includes(".rs-tmp-") || last.endsWith(".icloud"));
}

export function keyCalls(run: Run, key: string): CallRecord[] {
  return run.calls.filter((c) => c.key === key || (c.keys ?? []).includes(key));
}

// ---------------------------------------------------------------------------
// Plan helpers
// ---------------------------------------------------------------------------

export function item(run: Run, key: string): PlanItem | undefined {
  return run.result.plan?.items.find((i) => i.key === key);
}

/** All reasons a key was not acted on: plan skips, skip rules, runtime skips. */
export function skipReasons(run: Run, key: string): string[] {
  const out: string[] = [];
  const it = item(run, key);
  if (it?.action === "skip" && it.skipReason) out.push(it.skipReason);
  for (const s of run.result.plan?.skipped ?? []) if (s.key === key) out.push(s.reason);
  for (const r of run.result.runtimeSkips) if (r.key === key) out.push(r.reason);
  return out;
}

export function nonNoopItems(run: Run): PlanItem[] {
  return (run.result.plan?.items ?? []).filter((i) => i.action !== "noop");
}

export function describeRun(run: Run): string {
  const r = run.result;
  return JSON.stringify({
    device: run.device.name,
    mode: r.mode,
    status: r.status,
    abortReason: r.abortReason,
    abortDetail: r.abortDetail,
    firstSync: r.firstSync,
    failures: r.failures,
    runtimeSkips: r.runtimeSkips,
    items: nonNoopItems(run)
      .slice(0, 40)
      .map((i) => `${i.key}:${i.row}:${i.action}${i.skipReason ? `:${i.skipReason}` : ""}`),
  });
}

export function assertOk(run: Run, what = "run"): void {
  assert.equal(run.result.status, "ok", `${what} should be ok: ${describeRun(run)}`);
}

export function assertAbortedClean(run: Run, reason?: string | string[], what = "run"): void {
  assert.equal(run.result.status, "aborted", `${what} should abort: ${describeRun(run)}`);
  if (reason !== undefined) {
    const allowed = Array.isArray(reason) ? reason : [reason];
    assert.ok(
      allowed.includes(run.result.abortReason as string),
      `${what}: abort reason ${run.result.abortReason}, expected ${allowed.join(" or ")}`
    );
  }
  assert.deepEqual(dataMutations(run).map((c) => `${c.port}.${c.op}:${c.key}`), [], `${what}: zero data mutations`);
  assert.deepEqual(callsOf(run, "remote", "writeMarker", true), [], `${what}: no marker written`);
}

/** Invariant I4: every valid base record matches the current local stat and remote ETag. */
export function assertBaseConsistent(dev: Device, what = ""): void {
  for (const [k, b] of dev.base()) {
    const e = dev.local.entry(k);
    const o = dev.bucket.objects.get(k);
    assert.ok(e, `${what} I4: base for ${k} but no local file`);
    assert.ok(o, `${what} I4: base for ${k} but no remote object`);
    assert.equal(b.local.size, e.bytes.byteLength, `${what} I4: base local size of ${k}`);
    assert.equal(b.local.mtimeMs, e.mtimeMs, `${what} I4: base local mtime of ${k}`);
    assert.equal(normEtag(b.remote.token), o.etag, `${what} I4: base remote token of ${k}`);
  }
}

export function assertNoSilentLoss(dev: Device, what = ""): void {
  const lost = dev.world.silentLosses();
  assert.deepEqual(
    lost.map((d) => `${d.owner}:${d.key}:${d.why}`),
    [],
    `${what} I1: displaced unsynced versions that survive nowhere`
  );
}

// ---------------------------------------------------------------------------
// Common set-ups
// ---------------------------------------------------------------------------

/** First run of a device; asserts it completes. */
export async function bootstrap(dev: Device, mode: SyncMode = "bidirectional"): Promise<Run> {
  const run = await sync(dev, { mode });
  assertOk(run, `bootstrap of ${dev.name}`);
  assert.ok(dev.meta(), "meta saved");
  dev.world.clock.advance(1000);
  return run;
}
