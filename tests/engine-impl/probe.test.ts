import { strict as assert } from "assert";
import { classify } from "../../src/sync/classify";
import { runProbes, selectProbes } from "../../src/sync/probe";
import type { KeyState } from "../../src/sync/types";
import { FakeClock, MemLocal, MemRemote } from "./fakes";

const setup = () => {
  const clock = new FakeClock();
  return { clock, local: new MemLocal(clock), remote: new MemRemote(clock) };
};

const statesOf = async (
  local: MemLocal,
  remote: MemRemote
): Promise<KeyState[]> =>
  classify({
    local: (await local.list()).files,
    remote: (await remote.list()).files,
    base: [],
    skipped: [],
  });

describe("Engine impl: probes (A7, A13, A15)", () => {
  it("equal sizes and exact millisecond client mtimes: equal without reading", async () => {
    const { local, remote } = setup();
    local.put("a.md", "same", 1_700_000_000_123);
    remote.put("a.md", "same", 1_700_000_000_123);
    const keys = await statesOf(local, remote);
    const p = await runProbes(
      selectProbes(keys, "bidirectional", true, "keep_newer"),
      keys,
      {
        local,
        remote,
      }
    );
    assert.deepEqual(
      [p["a.md"].equal, p["a.md"].equalBy],
      [true, "quick_client_mtime"]
    );
    assert.equal(remote.calls.read ?? 0, 0);
  });

  it("same second but different milliseconds: small files are byte-compared", async () => {
    const { local, remote } = setup();
    local.put("a.md", "abcd", 1_700_000_000_123);
    remote.put("a.md", "abce", 1_700_000_000_456);
    const keys = await statesOf(local, remote);
    const remoteBytes = new Map<string, ArrayBuffer>();
    const p = await runProbes(
      selectProbes(keys, "bidirectional", true, "keep_newer"),
      keys,
      {
        local,
        remote,
      },
      { remoteBytes }
    );
    assert.deepEqual([p["a.md"].equal, p["a.md"].equalBy], [false, "bytes"]);
    // A2: the remote bytes are kept for the loser copy.
    assert.equal(remoteBytes.has("a.md"), true);
  });

  it("A7: the adopt callback runs for each key proven equal", async () => {
    const { local, remote } = setup();
    local.put("a.md", "x", 1);
    remote.put("a.md", "x", 2);
    local.put("b.md", "y", 1);
    remote.put("b.md", "z", 2);
    const keys = await statesOf(local, remote);
    const adopted: string[] = [];
    await runProbes(
      selectProbes(keys, "bidirectional", true, "keep_newer"),
      keys,
      {
        local,
        remote,
      },
      {
        adopt: async (s) => {
          adopted.push(s.key);
        },
      }
    );
    assert.deepEqual(adopted, ["a.md"]);
  });

  it("a remote change between listing and probe is reported, not compared", async () => {
    const { local, remote } = setup();
    local.put("a.md", "x", 1);
    remote.put("a.md", "x", 2);
    const keys = await statesOf(local, remote);
    remote.put("a.md", "x", 2); // new token
    const p = await runProbes(
      selectProbes(keys, "bidirectional", true, "keep_newer"),
      keys,
      {
        local,
        remote,
      }
    );
    assert.equal(p["a.md"].remoteChanged, true);
    assert.equal(p["a.md"].equal, undefined);
  });

  it("A15: an iCloud placeholder counts as present", async () => {
    const { local, remote } = setup();
    const keys = classify({
      local: [],
      remote: [
        {
          key: "dir/a.md",
          token: "t",
          storedSize: 1,
          plainSize: 1,
          lastModifiedMs: 1,
        },
      ],
      base: [
        {
          key: "dir/a.md",
          identityHash: "h",
          local: { size: 1, mtimeMs: 1 },
          remote: { token: "t", storedSize: 1, plainSize: 1 },
          syncedAtMs: 1,
          via: "upload",
        },
      ],
      skipped: [],
    });
    local.put("dir/.a.md.icloud", "placeholder");
    const reqs = selectProbes(keys, "bidirectional", false, "keep_newer");
    assert.equal(reqs[0].confirmLocalAbsent, true);
    const p = await runProbes(reqs, keys, { local, remote });
    assert.equal(p["dir/a.md"].localPresent, true);
  });
});
