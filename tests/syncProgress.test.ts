import { strict as assert } from "assert";
import { readFileSync } from "fs";
import { join } from "path";
import { progressOf, type RunningSync } from "../src/syncProgress";

const en: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, "../src/langs/en.json"), "utf8")
);
const t = (key: string, vars: Record<string, string> = {}) =>
  en[key].replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name]);

const run = (over: Partial<RunningSync>): RunningSync => ({
  source: "manual",
  startedAtMs: 0,
  phase: "preflight",
  stopping: false,
  stop: () => {},
  ...over,
});
const see = (over: Partial<RunningSync>) => {
  // biome-ignore lint/suspicious/noExplicitAny: a small translator
  const p = progressOf(t as any, run(over));
  return [p.text.replace(/\u202f|\u00a0|'|\.(?=\d)/g, ","), p.done, p.total];
};

describe("Progress of a running sync", () => {
  it("has a text for every phase, with numbers where there are any", () => {
    assert.deepEqual(see({}), ["Connecting", undefined, undefined]);
    assert.deepEqual(see({ phase: "listing" }), [
      "Reading the file lists",
      undefined,
      undefined,
    ]);
    assert.deepEqual(
      see({
        phase: "listing",
        step: { phase: "listing", local: 12000, remote: 3000 },
      }),
      [
        "Reading the file lists: 12,000 here, 3,000 in the bucket",
        undefined,
        undefined,
      ]
    );
    assert.equal(see({ phase: "planning" })[0], "Comparing");
    assert.equal(see({ phase: "probing" })[0], "Checking");
    assert.deepEqual(
      see({
        phase: "probing",
        step: { phase: "probing", done: 1200, total: 14276 },
      }),
      ["Checking 1,200 of 14,276", 1200, 14276]
    );
    assert.deepEqual(
      see({
        phase: "executing",
        progress: {
          done: 7,
          total: 28559,
          key: "a.md",
          action: "download_create",
          group: "G2",
        },
      }),
      ["Syncing 7 of 28,559", 7, 28559]
    );
    assert.equal(see({ phase: "executing" })[0], "Syncing");
    assert.equal(see({ phase: "finalizing" })[0], "Finishing");
  });

  it("does not show the numbers of an earlier phase", () => {
    assert.equal(
      see({
        phase: "probing",
        step: { phase: "listing", local: 1, remote: 2 },
      })[0],
      "Checking"
    );
  });

  it("tells that the sync is stopping", () => {
    assert.equal(see({ phase: "executing", stopping: true })[0], "Stopping");
  });
});
