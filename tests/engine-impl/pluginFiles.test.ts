import { strict as assert } from "assert";
import { runSync } from "../../src/sync/engine";
import type { EngineSettings, SyncResult } from "../../src/sync/types";
import {
  ctx,
  type Device,
  dec,
  defaultSettings,
  FakeClock,
  MemRemote,
  makeDevice,
} from "./fakes";

const BRAT = ".obsidian/plugins/obsidian42-brat/data.json";
const PLUGINS = ".obsidian/community-plugins.json";

const setUp = () => {
  const clock = new FakeClock();
  const remote = new MemRemote(clock);
  const mac = makeDevice(clock, remote);
  const ipad = makeDevice(clock, remote);
  return { clock, remote, mac, ipad };
};

const sync = async (
  d: Device,
  {
    updatedElsewhere,
    ...settings
  }: Partial<EngineSettings> & { updatedElsewhere?: string[] } = {}
): Promise<SyncResult> => {
  (d.clock as FakeClock).advance(5000);
  const r = await runSync(
    d.ports,
    defaultSettings(settings),
    ctx({ updatedElsewhere }),
    { dryRun: false, includePlanInResult: true }
  );
  (d.clock as FakeClock).advance(5000);
  return r;
};

const isQuiet = (r: SyncResult) =>
  r.status === "ok" && r.plan!.items.every((x) => x.action === "noop");

const json = (d: Device, key: string) => JSON.parse(d.local.text(key)!);

describe("Engine impl: settings files that both devices changed (A20)", () => {
  const list = (repos: string[], updateAtStartup: boolean) =>
    JSON.stringify({ pluginList: repos, updateAtStartup });

  it("a switch changed on one device does not undo the plugins added on the other", async () => {
    const { clock, remote, mac, ipad } = setUp();
    mac.local.put(BRAT, list(["me/sync"], true));
    await sync(mac);
    await sync(ipad);

    mac.local.put(BRAT, list(["me/sync", "me/notes"], true));
    clock.advance(60_000);
    ipad.local.put(BRAT, list(["me/sync"], false)); // the newer one
    await sync(ipad);
    const r = await sync(mac);
    assert.equal(r.status, "ok");
    assert.deepEqual(
      r.conflicts.map((c) => [c.key, c.rule]),
      [[BRAT, "merged"]]
    );
    const merged = {
      pluginList: ["me/sync", "me/notes"],
      updateAtStartup: false,
    };
    assert.deepEqual(json(mac, BRAT), merged);
    assert.deepEqual(JSON.parse(remote.text(BRAT)!), merged);
    // both versions are in the trash, as with any conflict
    assert.deepEqual(
      [...mac.local.trashed, ...mac.local.trashedCopies].map((x) =>
        dec(x.bytes)
      ),
      [list(["me/sync", "me/notes"], true), list(["me/sync"], false)]
    );

    assert.equal((await sync(ipad)).status, "ok");
    assert.deepEqual(json(ipad, BRAT), merged);
    assert.ok(isQuiet(await sync(mac)));
    assert.ok(isQuiet(await sync(ipad)));
  });

  it("what one device removed stays removed, however the last version came to it", async () => {
    const { mac, ipad } = setUp();
    const set = (d: Device, ids: string[]) =>
      d.local.put(PLUGINS, JSON.stringify(ids));
    set(mac, ["a", "b", "c"]);
    await sync(mac); // the Mac knows it from an upload
    await sync(ipad); // the iPad knows it from a download
    set(ipad, ["a", "b", "c", "ipad"]);
    await sync(ipad);
    set(mac, ["b", "c"]);
    await sync(mac);
    assert.deepEqual(json(mac, PLUGINS), ["b", "c", "ipad"]);

    // now the Mac knows it from a merge
    set(ipad, ["a", "b", "c", "ipad", "ipad2"]);
    await sync(ipad);
    assert.deepEqual(json(ipad, PLUGINS), ["b", "c", "ipad", "ipad2"]);
    set(mac, ["c", "ipad"]);
    await sync(mac);
    assert.deepEqual(json(mac, PLUGINS), ["c", "ipad", "ipad2"]);
  });

  it("knows the last version also of files that were equal at the first sync", async () => {
    const { mac, ipad } = setUp();
    mac.local.put(PLUGINS, '["a","b","c"]');
    await sync(mac);
    ipad.local.put(PLUGINS, '["a","b","c"]');
    assert.equal((await sync(ipad)).countsByAction.adopt, 1);
    mac.local.put(PLUGINS, '["a","b"]');
    await sync(mac);
    ipad.local.put(PLUGINS, '["a","b","c","d"]');
    await sync(ipad);
    assert.deepEqual(json(ipad, PLUGINS), ["a", "b", "d"]);
  });

  it("without the last version, as right after an update of the plugin, nothing counts as removed", async () => {
    for (const quietRun of [false, true]) {
      const { mac, ipad } = setUp();
      mac.local.put(PLUGINS, '["a","b"]');
      await sync(mac);
      await sync(ipad);
      for (const [, r] of mac.history.base()) {
        delete r.text;
      }
      if (quietRun) {
        assert.ok(isQuiet(await sync(mac))); // it notes the text
      }
      ipad.local.put(PLUGINS, '["a","b","c"]');
      await sync(ipad);
      mac.local.put(PLUGINS, '["a"]');
      await sync(mac);
      assert.deepEqual(
        json(mac, PLUGINS).sort(),
        quietRun ? ["a", "c"] : ["a", "b", "c"]
      );
    }
  });

  it("a dry run notes nothing", async () => {
    const { mac } = setUp();
    mac.local.put(PLUGINS, "[]");
    await sync(mac);
    for (const [, r] of mac.history.base()) {
      delete r.text;
    }
    await runSync(mac.ports, defaultSettings({}), ctx({}), { dryRun: true });
    assert.equal(mac.history.base().get(PLUGINS)!.text, undefined);
  });

  it("the newer file wins when one of them is not JSON", async () => {
    const { remote, mac, ipad } = setUp();
    mac.local.put(PLUGINS, "[]");
    await sync(mac);
    await sync(ipad);
    mac.local.put(PLUGINS, '["a');
    (mac.clock as FakeClock).advance(1000);
    ipad.local.put(PLUGINS, '["b"]');
    await sync(ipad);
    assert.equal((await sync(mac)).status, "ok");
    assert.equal(mac.local.text(PLUGINS), '["b"]');
    assert.equal(remote.text(PLUGINS), '["b"]');
    assert.ok(isQuiet(await sync(mac)));
    assert.ok(isQuiet(await sync(ipad)));

    // and the other way round, with the newer file on this device
    ipad.local.put(PLUGINS, "[");
    await sync(ipad);
    mac.local.put(PLUGINS, '["c"]');
    assert.equal((await sync(mac)).status, "ok");
    assert.equal(mac.local.text(PLUGINS), '["c"]');
    assert.equal(remote.text(PLUGINS), '["c"]');
  });

  it("does not merge in the one-way modes, nor any other file", async () => {
    for (const [mode, expected] of [
      ["pull", '["ipad"]'],
      ["push", '["mac"]'],
    ] as const) {
      const { remote, mac, ipad } = setUp();
      mac.local.put(PLUGINS, "[]");
      await sync(mac);
      await sync(ipad);
      ipad.local.put(PLUGINS, '["ipad"]');
      await sync(ipad);
      mac.local.put(PLUGINS, '["mac"]');
      await sync(mac, { syncDirection: mode });
      assert.equal(mac.local.text(PLUGINS), expected);
      assert.equal(remote.text(PLUGINS), expected);
    }
    const { mac, ipad } = setUp();
    const other = ".obsidian/plugins/other/data.json";
    mac.local.put(other, "[]");
    await sync(mac);
    await sync(ipad);
    ipad.local.put(other, '["ipad"]');
    await sync(ipad);
    mac.local.put(other, '["mac"]');
    const r = await sync(mac);
    assert.equal(mac.local.text(other), '["mac"]');
    assert.equal(r.conflicts[0].rule, "newer");
    assert.ok([...mac.history.base().values()].every((x) => !("text" in x)));
  });

  it("a change during the merge is not lost: the next run merges again", async () => {
    for (const side of ["local", "remote"] as const) {
      const { remote, mac, ipad } = setUp();
      mac.local.put(PLUGINS, '["a"]');
      await sync(mac);
      await sync(ipad);
      ipad.local.put(PLUGINS, '["a","ipad"]');
      await sync(ipad);
      mac.local.put(PLUGINS, '["a","mac"]');
      const read = remote.read.bind(remote);
      remote.read = async (key, opts) => {
        const res = await read(key, opts);
        remote.read = read;
        if (side === "local") {
          mac.local.put(PLUGINS, '["a","mac","late"]');
        } else {
          remote.put(PLUGINS, '["a","ipad","late"]');
        }
        return res;
      };
      const r = await sync(mac);
      assert.equal(r.runtimeSkips.length, 1, side);
      assert.equal((await sync(mac)).status, "ok");
      assert.deepEqual(json(mac, PLUGINS).sort(), ["a", "ipad", "late", "mac"]);
      await sync(ipad);
      assert.deepEqual(json(ipad, PLUGINS), json(mac, PLUGINS));
    }
  });
});

describe("Engine impl: files that something else keeps up to date (A20)", () => {
  const MAIN = ".obsidian/plugins/notes/main.js";
  const DATA = ".obsidian/plugins/notes/data.json";
  const over = { updatedElsewhere: [MAIN] };

  it("copies such a file to where it is missing, and never over another version", async () => {
    const { remote, mac, ipad } = setUp();
    mac.local.put(MAIN, "version 1");
    mac.local.put(DATA, "{}");
    await sync(mac, over);
    await sync(ipad, over);
    assert.equal(ipad.local.text(MAIN), "version 1");

    // an update on the Mac stays there; the settings still sync
    mac.local.put(MAIN, "version 2");
    mac.local.put(DATA, '{"a":1}');
    const writes = remote.calls.write;
    const r = await sync(mac, over);
    assert.equal(r.countsByAction.adopt, 1);
    assert.equal(remote.calls.write, writes + 1);
    assert.equal(remote.text(MAIN), "version 1");
    await sync(ipad, over);
    assert.equal(ipad.local.text(MAIN), "version 1");
    assert.equal(ipad.local.text(DATA), '{"a":1}');

    // another version in the bucket, from a device without this rule
    remote.put(MAIN, "version 3");
    ipad.local.put(MAIN, "version 2 as well");
    const { read, head } = remote.calls;
    for (const d of [mac, ipad]) {
      assert.equal((await sync(d, over)).countsByAction.adopt, 1);
      assert.ok(isQuiet(await sync(d, over)));
    }
    assert.equal(mac.local.text(MAIN), "version 2");
    assert.equal(ipad.local.text(MAIN), "version 2 as well");
    assert.deepEqual(
      [remote.calls.read, remote.calls.head],
      [read, head],
      "it does not compare the versions"
    );
  });

  it("leaves both versions alone on a device that never synced the file", async () => {
    const { remote, mac } = setUp();
    remote.withMarker();
    remote.put(MAIN, "old");
    mac.local.put(MAIN, "new");
    const r = await sync(mac, over);
    assert.equal(r.status, "ok");
    assert.deepEqual(r.conflicts, []);
    assert.equal(mac.local.text(MAIN), "new");
    assert.equal(remote.text(MAIN), "old");
  });

  it("copies the version of the source in a one-way mode", async () => {
    for (const [syncDirection, version] of [
      ["pull", "old"],
      ["push", "new"],
    ] as const) {
      const { remote, mac } = setUp();
      remote.withMarker();
      remote.put(MAIN, "old");
      mac.local.put(MAIN, "new");
      const r = await sync(mac, { ...over, syncDirection });
      assert.equal(r.status, "ok");
      assert.equal(mac.local.text(MAIN), version);
      assert.equal(remote.text(MAIN), version);
    }
  });

  it("removes it everywhere with the plugin, also where it was updated meanwhile", async () => {
    const { remote, mac, ipad } = setUp();
    mac.local.put(MAIN, "version 1");
    mac.local.put("note.md", "x");
    await sync(mac, over);
    await sync(ipad, over);
    mac.local.files.delete(MAIN);
    await sync(mac); // the plugin is no longer in the list there
    assert.equal(remote.objects.has(MAIN), false);
    ipad.local.put(MAIN, "version 2");
    await sync(ipad, over);
    assert.equal(ipad.local.files.has(MAIN), false);
    assert.equal(remote.objects.has(MAIN), false);
    assert.deepEqual(
      ipad.local.trashed.map((x) => dec(x.bytes)),
      ["version 2"]
    );
  });

  it("removes it from the bucket although another device replaced it there", async () => {
    const { remote, mac } = setUp();
    mac.local.put(MAIN, "version 1");
    mac.local.put("note.md", "x");
    await sync(mac, over);
    remote.put(MAIN, "version 2");
    mac.local.files.delete(MAIN);
    await sync(mac, over);
    assert.equal(remote.objects.has(MAIN), false);
    assert.equal(mac.local.files.has(MAIN), false);
  });
});
