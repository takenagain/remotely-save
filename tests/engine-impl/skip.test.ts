import { strict as assert } from "assert";
import {
  canonicalIdentity,
  identityHashInput,
  markerKey,
} from "../../src/sync/identity";
import { applySkipRules } from "../../src/sync/skip";
import type {
  BaseRecord,
  LocalListing,
  RemoteListing,
  SkipRuleInput,
} from "../../src/sync/types";

const emptyRemote = (): RemoteListing => ({
  files: [],
  folderMarkers: [],
  skippedRaw: [],
  duplicates: [],
});

const input = (over: Partial<SkipRuleInput> = {}): SkipRuleInput => ({
  settings: { syncConfigDir: true, ignorePaths: [], skipSizeLargerThan: -1 },
  configDir: ".obsidian",
  pluginId: "remotely-save",
  local: { files: [], folders: [] },
  remote: emptyRemote(),
  base: [],
  ...over,
});

const rf = (key: string, size = 5) => ({
  key,
  token: '"t"',
  storedSize: size,
  plainSize: size,
  lastModifiedMs: 1000,
});
const lf = (key: string, size = 5) => ({ key, size, mtimeMs: 1000 });
const br = (key: string): BaseRecord => ({
  key,
  identityHash: "h",
  local: { size: 5, mtimeMs: 1000 },
  remote: { token: '"t"', storedSize: 5 },
  syncedAtMs: 1,
  via: "adopt",
});

/** Reason for a key seen on one side, or "sync". */
const reasonAs = (
  key: string,
  side: "local" | "remote" | "base",
  over: Partial<SkipRuleInput> = {}
) => {
  const local: LocalListing = {
    files: side === "local" ? [lf(key)] : [],
    folders: [],
  };
  const remote = emptyRemote();
  if (side === "remote") {
    remote.files.push(rf(key));
  }
  const out = applySkipRules(
    input({ local, remote, base: side === "base" ? [br(key)] : [], ...over })
  );
  const s = out.skipped.find((x) => x.key === key);
  return s === undefined ? "sync" : s.reason;
};

const GOLDEN: [string, string][] = [
  ["Notes/a.md", "sync"],
  ["_templates/daily.md", "sync"],
  ["_attachments/img.png", "sync"],
  [
    "_debug_remotely_save/sync_plans_hist_exported_on_1.md",
    "plugin_debug_folder",
  ],
  [".trash/old.md", "hidden"],
  ["Notes/.draft.md", "hidden"],
  [".obsidian-mobile/app.json", "hidden"],
  [".git/config", "junk"],
  [".DS_Store", "junk"],
  ["Notes/.DS_Store", "junk"],
  ["Docs/._photo.jpg", "junk"],
  ["Docs/~$report.docx", "junk"],
  ["__MACOSX/a.txt", "junk"],
  [".obsidian/app.json", "sync"],
  [".obsidian/appearance.json", "sync"],
  [".obsidian/core-plugins.json", "sync"],
  [".obsidian/workspace.json", "workspace_state"],
  [".obsidian/workspace-mobile.json", "workspace_state"],
  [".obsidian/workspace", "workspace_state"],
  [".obsidian/plugins/dataview/data.json", "sync"],
  [".obsidian/plugins/dataview/main.js", "sync"],
  [".obsidian/plugins/x/.hotreload", "sync"],
  [".obsidian/plugins/x/node_modules/a.js", "junk"],
  [".obsidian/plugins/remotely-save/data.json", "plugin_data"],
  // A12: the whole own plugin folder is skipped.
  [".obsidian/plugins/remotely-save/main.js", "plugin_private"],
  [".obsidian/plugins/remotely-save/manifest.json", "plugin_private"],
  [".obsidian/plugins/remotely-save/styles.css", "plugin_private"],
  [".obsidian/plugins/remotely-save/device-id", "plugin_private"],
  [".obsidian/plugins/remotely-save/955.main.js", "plugin_private"],
  // A1: atomic-write temp files.
  ["Notes/.a.md.rs-tmp-abc123", "junk"],
  [".obsidian/themes/Minimal/theme.css", "sync"],
  ["/abs.md", "invalid_key"],
  ["a/../b.md", "invalid_key"],
  ["a//b.md", "invalid_key"],
  ["a\\b.md", "invalid_key"],
  ["a/./b.md", "invalid_key"],
  ["a\u0001.md", "invalid_key"],
  ["dir/", "invalid_key"],
];

describe("Engine impl: skip rules", () => {
  for (const [key, expected] of GOLDEN) {
    it(`${JSON.stringify(key)} gives ${expected} on every side`, () => {
      for (const side of ["local", "remote", "base"] as const) {
        assert.equal(reasonAs(key, side), expected, `side ${side}`);
      }
    });
  }

  it("syncHiddenFolders syncs a listed top-level hidden folder and nothing else hidden", () => {
    const over = {
      settings: {
        syncConfigDir: true,
        ignorePaths: [],
        skipSizeLargerThan: -1,
        syncHiddenFolders: [".smart-env"],
      },
    };
    for (const side of ["local", "remote", "base"] as const) {
      assert.equal(reasonAs(".smart-env/multi/a.ajson", side, over), "sync");
      assert.equal(reasonAs(".smart-env/.cache/x.json", side, over), "sync");
      assert.equal(reasonAs(".trash/old.md", side, over), "hidden");
      assert.equal(reasonAs("Notes/.smart-env/a.ajson", side, over), "hidden");
      assert.equal(reasonAs(".smart-env/.DS_Store", side, over), "junk");
      assert.equal(reasonAs(".smart-env/.a.ajson.rs-tmp-abc123", side, over), "junk");
    }
  });

  it("syncConfigDir=false skips the config dir, data.json stays plugin_data", () => {
    const over = {
      settings: {
        syncConfigDir: false,
        ignorePaths: [],
        skipSizeLargerThan: -1,
      },
    };
    assert.equal(
      reasonAs(".obsidian/app.json", "remote", over),
      "config_dir_disabled"
    );
    assert.equal(
      reasonAs(".obsidian/plugins/remotely-save/data.json", "remote", over),
      "plugin_data"
    );
  });

  it("folder markers, case and type conflicts", () => {
    const remote = emptyRemote();
    remote.files.push(rf("Notes/A.md"), rf("Notes/x"), rf("caf\u00e9.md"));
    remote.folderMarkers.push("Folder/");
    const out = applySkipRules(
      input({
        local: {
          files: [
            lf("Notes/a.md"),
            lf("Notes/x/y.md"),
            lf("cafe\u0301.md".normalize("NFD")),
          ],
          folders: ["Notes/", "Notes/x/"],
        },
        remote,
      })
    );
    const r = Object.fromEntries(out.skipped.map((s) => [s.key, s.reason]));
    assert.equal(r["Folder/"], "folder_marker");
    assert.equal(r["Notes/A.md"], "case_conflict");
    assert.equal(r["Notes/a.md"], "case_conflict");
    assert.equal(r["Notes/x"], "type_conflict");
    assert.equal(r["Notes/x/y.md"], "type_conflict");
    assert.equal(r["caf\u00e9.md"], "case_conflict");
    assert.deepEqual(out.local, []);
    assert.deepEqual(out.remote, []);
  });

  it("ignorePaths matches the key or an ancestor; a bad regex is a config error", () => {
    const over = {
      settings: {
        syncConfigDir: true,
        ignorePaths: ["^Archive/$", ""],
        skipSizeLargerThan: -1,
      },
    };
    assert.equal(reasonAs("Archive/old.md", "local", over), "ignore_paths");
    assert.equal(reasonAs("Archive2/old.md", "local", over), "sync");
    const bad = applySkipRules(
      input({
        settings: {
          syncConfigDir: true,
          ignorePaths: ["("],
          skipSizeLargerThan: -1,
        },
      })
    );
    assert.ok(bad.configError);
  });

  it("too_large uses the local size, the remote plain size, else the stored size", () => {
    const over = {
      settings: { syncConfigDir: true, ignorePaths: [], skipSizeLargerThan: 5 },
    };
    assert.equal(reasonAs("a.md", "local", over), "sync"); // exactly at the limit
    const remote = emptyRemote();
    remote.files.push({
      key: "b.md",
      token: '"t"',
      storedSize: 50,
      lastModifiedMs: 1,
    });
    const out = applySkipRules(input({ ...over, remote }));
    assert.equal(out.skipped[0].reason, "too_large");
  });

  it("rules 1 to 11 prune the base record, rules 12 to 15 keep it", () => {
    const out = applySkipRules(
      input({
        local: { files: [{ key: "z.md", size: 1, mtimeMs: 0 }], folders: [] },
        base: [br(".trash/x.md"), br("z.md")],
      })
    );
    const r = Object.fromEntries(out.skipped.map((s) => [s.key, s]));
    assert.equal(r[".trash/x.md"].pruneBase, true);
    assert.equal(r["z.md"].reason, "local_stat_invalid");
    assert.equal(r["z.md"].pruneBase, false);
  });
});

describe("Engine impl: identity", () => {
  const id = (over: Record<string, string> = {}) =>
    canonicalIdentity({
      endpoint: "s3.example.com",
      bucket: "b",
      prefix: "vault",
      password: "",
      encryptionMethod: "rclone-base64",
      ...over,
    });
  it("canonicalises endpoint and prefix", () => {
    assert.deepEqual(id(), id({ endpoint: "https://S3.example.com/" }));
    assert.deepEqual(id({ prefix: "/vault/" }), id({ prefix: "vault/" }));
    assert.equal(id().prefix, "vault/");
    assert.notDeepEqual(id({ prefix: "" }), id());
    assert.notDeepEqual(id({ password: "x" }), id());
    assert.equal(id({ password: "x" }).encryption, "rclone-base64");
    assert.equal(
      identityHashInput(id()),
      "remotely-save-engine/identity/v1\nhttps://s3.example.com\nb\nvault/\nnone"
    );
    // A3: the marker check is part of the hash input.
    assert.equal(
      identityHashInput({ ...id(), check: "c" }),
      "remotely-save-engine/identity/v1\nhttps://s3.example.com\nb\nvault/\nnone\nc"
    );
  });
  it("A3: the marker sits next to the prefix", () => {
    assert.equal(markerKey("vault/"), "vault.remotely-save.json");
    assert.equal(markerKey("a/b/"), "a/b.remotely-save.json");
    assert.equal(markerKey(""), ".remotely-save.json");
  });
  it("throws for a password with an unknown method", () => {
    assert.throws(() => id({ password: "x", encryptionMethod: "unknown" }));
  });
});
