import { strict as assert } from "assert";
import { isMergedFile, mergeSettings } from "../../src/sync/merge";

const merge = (
  base: unknown,
  local: unknown,
  remote: unknown,
  winner: "local" | "remote" = "local"
) => {
  const text = mergeSettings(
    base === undefined ? undefined : JSON.stringify(base),
    JSON.stringify(local),
    JSON.stringify(remote),
    winner
  );
  return text === undefined ? undefined : JSON.parse(text);
};

describe("Engine impl: merging settings files (A20)", () => {
  it("knows the files that it merges", () => {
    for (const key of [
      ".obsidian/community-plugins.json",
      ".obsidian/core-plugins.json",
      ".obsidian/app.json",
      ".obsidian/appearance.json",
      ".obsidian/hotkeys.json",
      ".obsidian/plugins/obsidian42-brat/data.json",
    ]) {
      assert.equal(isMergedFile(key, ".obsidian"), true, key);
      assert.equal(isMergedFile(key, ".config"), false, key);
    }
    assert.equal(
      isMergedFile(".obsidian/plugins/other/data.json", ".obsidian"),
      false
    );
    assert.equal(isMergedFile("community-plugins.json", ".obsidian"), false);
  });

  it("a list keeps what either side added and drops what either side removed", () => {
    assert.deepEqual(
      merge(["a", "b", "c"], ["a", "b", "c", "mac"], ["ipad", "a", "c"]),
      ["a", "c", "mac", "ipad"]
    );
    assert.deepEqual(
      merge(
        ["a", "b", "c"],
        ["a", "b", "c", "mac"],
        ["ipad", "a", "c"],
        "remote"
      ),
      ["ipad", "a", "c", "mac"]
    );
  });

  it("without the last synced version, a list is the union of both sides", () => {
    assert.deepEqual(merge(undefined, ["a", "b"], ["c", "a"]), ["a", "b", "c"]);
  });

  it("an object merges key by key; the winner decides where both changed one key", () => {
    const base = { x: 1, y: 1, z: 1, gone: 1, edited: 1 };
    const local = { x: 2, y: 1, z: 2, edited: 2, mine: true };
    const remote = { x: 1, y: 3, z: 3, gone: 1, theirs: true };
    assert.deepEqual(merge(base, local, remote), {
      x: 2,
      y: 3,
      z: 2,
      edited: 2,
      mine: true,
      theirs: true,
    });
    assert.equal(merge(base, local, remote, "remote").z, 3);
  });

  it("BRAT: switches changed on one device do not lose the plugins added on the other", () => {
    const entry = (repo: string) => ({ repo, version: "latest" });
    const base = {
      pluginList: ["me/sync"],
      pluginSubListFrozenVersion: [entry("me/sync")],
      updateAtStartup: true,
    };
    const mac = {
      ...base,
      pluginList: ["me/sync", "me/notes"],
      pluginSubListFrozenVersion: [entry("me/sync"), entry("me/notes")],
    };
    const ipad = { ...base, updateAtStartup: false };
    const expected = { ...mac, updateAtStartup: false };
    assert.deepEqual(merge(base, mac, ipad, "remote"), expected);
    assert.deepEqual(merge(base, ipad, mac, "local"), expected);
  });

  it("entries with a repo merge by repo, and their fields one by one", () => {
    const base = [
      { repo: "a", version: "1", token: "" },
      { repo: "b", version: "1" },
    ];
    const local = [{ repo: "a", version: "2", token: "" }];
    const remote = [
      { repo: "a", version: "1", token: "t" },
      { repo: "b", version: "1" },
      { repo: "c", version: "1" },
    ];
    assert.deepEqual(merge(base, local, remote), [
      { repo: "a", version: "2", token: "t" },
      { repo: "c", version: "1" },
    ]);
  });

  it("other lists, such as the keys of a hotkey, are one value", () => {
    const key = (k: string) => [{ modifiers: ["Mod"], key: k }];
    assert.deepEqual(
      merge(
        { a: key("A"), b: key("B") },
        { a: key("X"), b: key("B") },
        { a: key("A"), b: key("Y") }
      ),
      { a: key("X"), b: key("Y") }
    );
    assert.deepEqual(
      merge({ a: key("A") }, { a: key("X") }, { a: key("Y") }, "remote"),
      { a: key("Y") }
    );
  });

  it("a value that is not the same kind on both sides comes from the winner", () => {
    assert.deepEqual(merge({}, { a: ["x"] }, { a: { y: 1 } }, "remote"), {
      a: { y: 1 },
    });
    assert.deepEqual(merge(undefined, { a: null }, { a: ["x"] }), { a: null });
    assert.deepEqual(merge(undefined, {}, ["x"]), {});
    assert.deepEqual(merge(undefined, [], { a: 1 }), []);
    assert.deepEqual(merge(undefined, [], [{ repo: "a" }]), [{ repo: "a" }]);
    assert.deepEqual(merge(undefined, [{ repo: "a" }], ["x"]), [{ repo: "a" }]);
  });

  it("does not touch the prototype of objects", () => {
    const text = mergeSettings(
      undefined,
      '{"__proto__": {"polluted": true}, "a": 1}',
      '{"b": 2, "constructor": 3}',
      "local"
    );
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    assert.deepEqual(Object.keys(JSON.parse(text!)).sort(), [
      "__proto__",
      "a",
      "b",
      "constructor",
    ]);
  });

  it("gives no result for text that is not JSON; an unreadable base counts as unknown", () => {
    assert.equal(mergeSettings("[]", "{", "[]", "local"), undefined);
    assert.equal(mergeSettings("[]", "[]", "", "local"), undefined);
    assert.equal(
      mergeSettings("{", '["a"]', '["b"]', "local"),
      '[\n  "a",\n  "b"\n]'
    );
  });
});
