/**
 * Skip rules and path safety (DESIGN.md 5, 16.2: T-SK-01 to T-SK-15; REQUIREMENTS S7, S8, S11,
 * K1 to K7), amended by AMENDMENTS-1 A1 (temp files never sync), A3 (marker key) and A12 (the
 * whole own plugin folder is skipped). Pure tests of applySkipRules.
 */
import { strict as assert } from "assert";
import { applySkipRules } from "../../src/sync/skip";
import type {
  BaseRecord,
  EngineSettings,
  KeySource,
  LocalFile,
  RemoteDuplicate,
  RemoteFile,
  SkipReason,
  SkipRuleInput,
  SkipRuleOutput,
  SkippedEntry,
} from "../../src/sync/types";
import { CONFIG_DIR, OWN_DATA_JSON, PLUGIN_ID, T0 } from "./fakes";

const BT = T0 - 50_000;

const lf = (key: string, size = 10, mtimeMs = BT, ctimeMs: number | undefined = BT): LocalFile => {
  const f: LocalFile = { key, size, mtimeMs };
  if (ctimeMs !== undefined) f.ctimeMs = ctimeMs;
  return f;
};
const rf = (key: string, size = 10, plainSize: number | undefined = size): RemoteFile => {
  const f: RemoteFile = { key, token: '"1"', storedSize: size, lastModifiedMs: BT };
  if (plainSize !== undefined) f.plainSize = plainSize;
  return f;
};
const br = (key: string): BaseRecord => ({
  key,
  identityHash: "a".repeat(64),
  local: { size: 10, mtimeMs: BT },
  remote: { token: '"1"', storedSize: 10, plainSize: 10 },
  syncedAtMs: BT,
  via: "adopt",
});

interface In {
  local?: (string | LocalFile)[];
  folders?: string[];
  remote?: (string | RemoteFile)[];
  markers?: string[];
  base?: (string | BaseRecord)[];
  duplicates?: RemoteDuplicate[];
  settings?: Partial<Pick<EngineSettings, "syncConfigDir" | "ignorePaths" | "skipSizeLargerThan">>;
}

function run(i: In): SkipRuleOutput {
  const input: SkipRuleInput = {
    settings: { syncConfigDir: true, ignorePaths: [], skipSizeLargerThan: -1, ...(i.settings ?? {}) },
    configDir: CONFIG_DIR,
    pluginId: PLUGIN_ID,
    local: {
      files: (i.local ?? []).map((x) => (typeof x === "string" ? lf(x) : x)),
      folders: i.folders ?? [],
    },
    remote: {
      files: (i.remote ?? []).map((x) => (typeof x === "string" ? rf(x) : x)),
      folderMarkers: i.markers ?? [],
      skippedRaw: [],
      duplicates: i.duplicates ?? [],
    },
    base: (i.base ?? []).map((x) => (typeof x === "string" ? br(x) : x)),
  };
  const out = applySkipRules(input);
  checkPartition(out);
  return out;
}

/** A skipped key never survives on any side (K1). */
function checkPartition(out: SkipRuleOutput): void {
  const skipped = new Set(out.skipped.map((s) => s.key));
  for (const f of out.local) assert.ok(!skipped.has(f.key), `skipped key ${f.key} survives in local`);
  for (const f of out.remote) assert.ok(!skipped.has(f.key), `skipped key ${f.key} survives in remote`);
  for (const b of out.base) assert.ok(!skipped.has(b.key), `skipped key ${b.key} survives in base`);
}

function entry(out: SkipRuleOutput, key: string): SkippedEntry | undefined {
  return out.skipped.find((s) => s.key === key);
}

type Result = SkipReason | "sync" | "own_plugin" | "any_skip";

// SPEC-AMBIGUITY: A12 skips the whole own plugin folder but names no reason; the existing
// reasons plugin_data (for data.json) and plugin_private are both accepted.
const OWN_REASONS: SkipReason[] = ["plugin_data", "plugin_private"];

function assertResult(out: SkipRuleOutput, key: string, expected: Result, label = key): void {
  const got = resultOf(out, key);
  if (expected === "own_plugin") {
    assert.ok(OWN_REASONS.includes(got as SkipReason), `${label}: expected an own-plugin skip, got ${got}`);
  } else if (expected === "any_skip") {
    assert.notEqual(got, "sync", `${label}: expected to be skipped`);
  } else {
    assert.equal(got, expected, label);
  }
}

function resultOf(out: SkipRuleOutput, key: string): Result {
  const e = entry(out, key);
  const kept =
    out.local.some((f) => f.key === key) ||
    out.remote.some((f) => f.key === key) ||
    out.base.some((b) => b.key === key);
  if (e) {
    assert.ok(!kept, `${JSON.stringify(key)} is both skipped and kept`);
    return e.reason;
  }
  assert.ok(kept, `${JSON.stringify(key)} is neither skipped nor kept`);
  return "sync";
}

type Side = "local" | "remote" | "base";

function asSide(side: Side, key: string): In {
  if (side === "local") return { local: [key] };
  if (side === "remote") return { remote: [key] };
  return { base: [key] };
}

// DESIGN.md 5.3, with configDir .obsidian, pluginId remotely-save, syncConfigDir true.
const GOLDEN: [string, Result][] = [
  ["Notes/a.md", "sync"],
  ["_templates/daily.md", "sync"],
  ["_attachments/img.png", "sync"],
  ["_debug_remotely_save/sync_plans_hist_exported_on_1.md", "plugin_debug_folder"],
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
  // A12: the whole own plugin folder, code included.
  [".obsidian/plugins/remotely-save/main.js", "own_plugin"],
  [".obsidian/plugins/remotely-save/manifest.json", "own_plugin"],
  [".obsidian/plugins/remotely-save/styles.css", "own_plugin"],
  [".obsidian/plugins/remotely-save/device-id", "own_plugin"],
  [".obsidian/plugins/remotely-save/955.main.js", "own_plugin"],
  // A1: temp files of atomic writes never sync, inside or outside the config dir.
  ["Notes/.a.md.rs-tmp-1a2b", "any_skip"],
  [".obsidian/.app.json.rs-tmp-9f", "any_skip"],
  [".obsidian/plugins/dataview/.data.json.rs-tmp-77", "any_skip"],
  // A3: the marker key for an empty prefix.
  [".remotely-save.json", "any_skip"],
  [".obsidian/themes/Minimal/theme.css", "sync"],
  ["/abs.md", "invalid_key"],
  ["a/../b.md", "invalid_key"],
  ["a//b.md", "invalid_key"],
  ["a\\b.md", "invalid_key"],
];

describe("sync/skip: golden table of DESIGN.md 5.3 and symmetry (T-SK-15, K1)", () => {
  for (const [key, expected] of GOLDEN) {
    it(`${JSON.stringify(key)} gives ${expected} as local, remote and base`, () => {
      for (const side of ["local", "remote", "base"] as Side[]) {
        const out = run(asSide(side, key));
        assertResult(out, key, expected, `${key} on ${side}`);
        const e = entry(out, key);
        if (e) assert.deepEqual(e.sources, [side], `${key} sources on ${side}`);
      }
    });
  }

  it("all golden rows together give the same results (rules 1 to 11 do not interact)", () => {
    const keys = GOLDEN.map((g) => g[0]);
    const out = run({ local: keys, remote: keys, base: keys });
    for (const [key, expected] of GOLDEN) {
      assertResult(out, key, expected);
      const e = entry(out, key);
      if (e) assert.deepEqual([...e.sources].sort(), ["base", "local", "remote"], `${key} sources`);
    }
  });

  it("Folder/ (remote object) gives folder_marker and never reaches the plan input", () => {
    const out = run({ markers: ["Folder/", "a/b/"], remote: ["a/b/c.md"] });
    assert.equal(entry(out, "Folder/")?.reason, "folder_marker");
    assert.equal(entry(out, "a/b/")?.reason, "folder_marker");
    assert.deepEqual(entry(out, "Folder/")?.sources, ["remote_marker"]);
    assert.deepEqual(out.remote.map((f) => f.key), ["a/b/c.md"]);
  });

  it("Notes/A.md with Notes/a.md elsewhere: case_conflict (both)", () => {
    const out = run({ local: ["Notes/a.md"], remote: ["Notes/A.md"] });
    assert.equal(resultOf(out, "Notes/a.md"), "case_conflict");
    assert.equal(resultOf(out, "Notes/A.md"), "case_conflict");
  });

  it("Notes/x (remote file) with local folder Notes/x/: type_conflict", () => {
    const out = run({ remote: ["Notes/x"], folders: ["Notes/", "Notes/x/"] });
    assert.equal(resultOf(out, "Notes/x"), "type_conflict");
  });

  it("syncConfigDir = false: .obsidian/app.json gives config_dir_disabled, own data.json plugin_data", () => {
    const out = run({
      local: [".obsidian/app.json", OWN_DATA_JSON],
      settings: { syncConfigDir: false },
    });
    assert.equal(resultOf(out, ".obsidian/app.json"), "config_dir_disabled");
    assert.equal(resultOf(out, OWN_DATA_JSON), "plugin_data");
  });
});

describe("sync/skip: invalid keys and path safety (T-SK-01, S8)", () => {
  const INVALID = [
    "",
    "/abs.md",
    "/",
    "a/../b.md",
    "../escape.md",
    "a/../../etc/passwd",
    "..",
    ".",
    "./a.md",
    "a/./b.md",
    "a//b.md",
    "a\\b.md",
    "..\\evil.md",
    "nul\u0000.md",
    "tab\there.md",
    "line\nbreak.md",
    "cr\r.md",
    "us\u001f.md",
    "del\u007f.md",
    // Rule order: "Icon\r" contains U+000D, so rule 1 (invalid_key) fires before rule 5 (junk).
    "Icon\r",
  ];
  for (const key of INVALID) {
    it(`${JSON.stringify(key)} is invalid_key on the remote side and pruned from base`, () => {
      const out = run({ remote: [key], base: [key], local: ["ok.md"] });
      const e = entry(out, key);
      assert.ok(e, `${JSON.stringify(key)} skipped`);
      assert.equal(e.reason, "invalid_key");
      assert.equal(e.pruneBase, true);
      assert.ok(!out.remote.some((f) => f.key === key));
      assert.ok(!out.base.some((b) => b.key === key));
      assert.equal(resultOf(out, "ok.md"), "sync");
    });
  }

  it("a file key ending in / is invalid on the local side and in base", () => {
    for (const side of ["local", "base"] as Side[]) {
      const out = run(asSide(side, "Notes/folder-as-file/"));
      assert.equal(resultOf(out, "Notes/folder-as-file/"), "invalid_key", side);
    }
  });

  it("unicode and spaces in valid keys are kept as exact strings", () => {
    const keys = ["Notes/über café.md", "日本語/ノート.md", "emoji/🙂.md", "a b/c d.md", "x/a..b.md", "x/b.."];
    const out = run({ local: keys });
    for (const k of keys) assert.equal(resultOf(out, k), "sync", k);
    assert.deepEqual(out.local.map((f) => f.key).sort(), [...keys].sort());
  });
});

describe("sync/skip: hidden, config dir and plugin rules (T-SK-02 to T-SK-08)", () => {
  it("T-SK-02 hidden paths outside the config dir are skipped on both sides and pruned", () => {
    for (const key of [".trash/x.md", "a/.b/c.md", ".hidden.md", "a/b/.c"]) {
      const out = run({ local: [key], remote: [key], base: [key] });
      const e = entry(out, key);
      assert.equal(e?.reason, "hidden", key);
      assert.equal(e?.pruneBase, true, key);
    }
  });

  it("T-SK-03 syncConfigDir = false: every config-dir key is skipped (rules 1 to 5 first)", () => {
    const cases: [string, Result][] = [
      [".obsidian/app.json", "config_dir_disabled"],
      [".obsidian/plugins/dataview/data.json", "config_dir_disabled"],
      [".obsidian/workspace.json", "config_dir_disabled"],
      [".obsidian/snippets/a.css", "config_dir_disabled"],
      [OWN_DATA_JSON, "plugin_data"],
      [".obsidian/plugins/remotely-save/955.main.js", "own_plugin"],
      [".obsidian/plugins/remotely-save/main.js", "own_plugin"],
      [".obsidian/.DS_Store", "junk"],
      [".obsidian/plugins/x/node_modules/a.js", "junk"],
    ];
    for (const [key, reason] of cases) {
      for (const side of ["local", "remote", "base"] as Side[]) {
        const out = run({ ...asSide(side, key), settings: { syncConfigDir: false } });
        assertResult(out, key, reason, `${key} on ${side}`);
        assert.equal(entry(out, key)?.pruneBase, true);
      }
    }
    const out = run({ local: ["Notes/a.md"], settings: { syncConfigDir: false } });
    assert.equal(resultOf(out, "Notes/a.md"), "sync");
  });

  it("T-SK-04 syncConfigDir = true: config dir synced except rules 3, 4, 5 and 8", () => {
    const cases: [string, Result][] = [
      [".obsidian/app.json", "sync"],
      [".obsidian/hotkeys.json", "sync"],
      [".obsidian/snippets/a.css", "sync"],
      [".obsidian/plugins/x/.hotreload", "sync"],
      [".obsidian/plugins/foo/workspace.json", "workspace_state"],
      [".obsidian/workspace/x.json", "workspace_state"],
      [OWN_DATA_JSON, "plugin_data"],
      [".obsidian/plugins/remotely-save/sub/x.js", "own_plugin"],
      [".obsidian/.DS_Store", "junk"],
      ["Notes/workspace.json", "sync"],
    ];
    for (const [key, expected] of cases) {
      const out = run({ local: [key] });
      assertResult(out, key, expected);
    }
  });

  it("T-SK-05 the own data.json is skipped with any settings, on every side", () => {
    for (const syncConfigDir of [false, true]) {
      for (const ignorePaths of [[], ["^nothing$"], [".*"]]) {
        for (const skipSizeLargerThan of [-1, 1, 1_000_000]) {
          const out = run({
            local: [OWN_DATA_JSON],
            remote: [OWN_DATA_JSON],
            base: [OWN_DATA_JSON],
            settings: { syncConfigDir, ignorePaths, skipSizeLargerThan },
          });
          const e = entry(out, OWN_DATA_JSON);
          assert.equal(e?.reason, "plugin_data");
          assert.deepEqual([...(e?.sources ?? [])].sort(), ["base", "local", "remote"]);
          assert.equal(e?.pruneBase, true);
        }
      }
    }
  });

  it("T-SK-06 / A12 the whole own plugin folder is skipped, on every side, base pruned", () => {
    const own = `${CONFIG_DIR}/plugins/${PLUGIN_ID}/`;
    const cases: [string, Result][] = [
      [`${own}main.js`, "own_plugin"],
      [`${own}manifest.json`, "own_plugin"],
      [`${own}styles.css`, "own_plugin"],
      [`${own}device-id`, "own_plugin"],
      [`${own}955.main.js`, "own_plugin"],
      [`${own}data.json.bak`, "own_plugin"],
      [`${own}x/main.js`, "own_plugin"],
      [`${CONFIG_DIR}/plugins/${PLUGIN_ID}-other/data.json`, "sync"],
      [`${CONFIG_DIR}/plugins/${PLUGIN_ID}-other/main.js`, "sync"],
    ];
    for (const [key, expected] of cases) {
      const out = run({ remote: [key], local: [key], base: [key] });
      assertResult(out, key, expected);
      if (expected !== "sync") assert.equal(entry(out, key)?.pruneBase, true, `${key} base pruned`);
    }
  });

  it("T-SK-07 junk names at the root, nested and inside the config dir", () => {
    const junk = [
      ".DS_Store",
      "a/b/.DS_Store",
      ".obsidian/.DS_Store",
      ".git/HEAD",
      "a/.git/HEAD",
      ".github/workflows/ci.yml",
      ".gitlab/x",
      ".svn/entries",
      "node_modules/x/index.js",
      "a/node_modules/b.js",
      "Thumbs.db",
      "a/thumbs.db",
      "desktop.ini",
      "a/Desktop.ini",
      "__MACOSX/a/b.txt",
      "a/__MACOSX/b.txt",
      "._root",
      "a/._b.md",
      ".obsidian/._x.json",
      "~$x.xlsx",
      "Docs/~$book.xls",
      "Docs/~$deck.pptx",
      "Docs/~$deck.ppt",
      "Docs/~$memo.doc",
    ];
    for (const key of junk) {
      const out = run({ local: [key], remote: [key] });
      assert.equal(resultOf(out, key), "junk", key);
    }
    for (const key of ["Docs/~$report.txt", "Docs/a~$b.docx", "Notes/DS_Store", "Notes/Thumbs.db.md", "modules/x.js"]) {
      assert.equal(resultOf(run({ local: [key] }), key), "sync", key);
    }
  });

  it("T-SK-08 _debug_remotely_save/ is skipped; underscore paths are synced (K6)", () => {
    const out = run({
      local: ["_debug_remotely_save/a.md", "_templates/x.md", "_x.md", "a/_debug_remotely_save/b.md"],
    });
    assert.equal(resultOf(out, "_debug_remotely_save/a.md"), "plugin_debug_folder");
    assert.equal(resultOf(out, "_templates/x.md"), "sync");
    assert.equal(resultOf(out, "_x.md"), "sync");
    assert.equal(resultOf(out, "a/_debug_remotely_save/b.md"), "sync");
  });
});

describe("sync/skip: ignorePaths and size (T-SK-09, T-SK-10)", () => {
  it("T-SK-09 a match on the key", () => {
    const out = run({ local: ["docs/a.pdf", "docs/a.pdf.md"], settings: { ignorePaths: ["\\.pdf$"] } });
    assert.equal(resultOf(out, "docs/a.pdf"), "ignore_paths");
    assert.equal(resultOf(out, "docs/a.pdf.md"), "sync");
  });

  it("T-SK-09 a match on an ancestor folder only (^Archive/$)", () => {
    const out = run({
      local: ["Archive/x.md", "Archive/sub/y.md", "Archive2/x.md", "MyArchive/x.md", "Archive.md"],
      settings: { ignorePaths: ["^Archive/$"] },
    });
    assert.equal(resultOf(out, "Archive/x.md"), "ignore_paths");
    assert.equal(resultOf(out, "Archive/sub/y.md"), "ignore_paths");
    assert.equal(resultOf(out, "Archive2/x.md"), "sync");
    assert.equal(resultOf(out, "MyArchive/x.md"), "sync");
    assert.equal(resultOf(out, "Archive.md"), "sync");
  });

  it("T-SK-09 no partial false match", () => {
    const out = run({ local: ["Archive/x.md"], settings: { ignorePaths: ["^Arch/$", "^Archive/x$"] } });
    assert.equal(resultOf(out, "Archive/x.md"), "sync");
  });

  it("T-SK-09 regexes have no flags (case-sensitive)", () => {
    const out = run({ local: ["archive/x.md", "Archive/y.md"], settings: { ignorePaths: ["^Archive/"] } });
    assert.equal(resultOf(out, "archive/x.md"), "sync");
    assert.equal(resultOf(out, "Archive/y.md"), "ignore_paths");
  });

  it("T-SK-09 base records of ignored keys are pruned", () => {
    const out = run({ base: ["Archive/x.md"], settings: { ignorePaths: ["^Archive/$"] } });
    assert.equal(entry(out, "Archive/x.md")?.pruneBase, true);
  });

  it("T-SK-09 an invalid regex sets configError; empty entries are ignored", () => {
    const bad = run({ local: ["a.md"], settings: { ignorePaths: ["("] } });
    assert.ok(bad.configError, "configError set for an invalid regex");
    const empty = run({ local: ["a.md"], settings: { ignorePaths: [""] } });
    assert.equal(empty.configError, undefined);
    assert.equal(resultOf(empty, "a.md"), "sync", "an empty line does not match everything");
  });

  it("T-SK-10 size limit: local only, remote plain size, stored size when plain is unknown, boundary", () => {
    const out = run({
      local: [lf("local-big.md", 101), lf("local-limit.md", 100), lf("both.md", 50)],
      remote: [
        rf("remote-plain-big.md", 130, 101),
        rf("remote-plain-ok.md", 130, 90),
        rf("remote-stored-big.md", 101, undefined),
        rf("remote-stored-limit.md", 100, undefined),
        rf("both.md", 200, 200),
      ],
      settings: { skipSizeLargerThan: 100 },
    });
    assert.equal(resultOf(out, "local-big.md"), "too_large");
    assert.equal(resultOf(out, "local-limit.md"), "sync", "exactly at the limit is not skipped");
    assert.equal(resultOf(out, "remote-plain-big.md"), "too_large");
    assert.equal(resultOf(out, "remote-plain-ok.md"), "sync", "the plain size decides when known");
    assert.equal(resultOf(out, "remote-stored-big.md"), "too_large");
    assert.equal(resultOf(out, "remote-stored-limit.md"), "sync");
    assert.equal(resultOf(out, "both.md"), "too_large", "any present side over the limit skips the key on all sides");
    assert.equal(entry(out, "both.md")?.pruneBase, true);
  });

  it("T-SK-10 limit off for values <= 0", () => {
    for (const skipSizeLargerThan of [0, -1]) {
      const out = run({ local: [lf("huge.md", 10 ** 9)], settings: { skipSizeLargerThan } });
      assert.equal(resultOf(out, "huge.md"), "sync");
    }
  });
});

describe("sync/skip: listing-wide rules (T-SK-11 to T-SK-14)", () => {
  it("rule 12: local mtime and ctime both 0 or missing gives local_stat_invalid, base kept", () => {
    const out = run({
      local: [lf("zero.md", 10, 0, 0), { key: "missing.md", size: 10, mtimeMs: 0 } as LocalFile, lf("ctime-ok.md", 10, 0, 5)],
      base: ["zero.md"],
    });
    assert.equal(resultOf(out, "zero.md"), "local_stat_invalid");
    assert.equal(entry(out, "zero.md")?.pruneBase, false);
    assert.equal(resultOf(out, "missing.md"), "local_stat_invalid");
    assert.equal(resultOf(out, "ctime-ok.md"), "sync");
  });

  it("rule 13: duplicate remote key, base kept", () => {
    const out = run({
      remote: ["dup.md", "other.md"],
      duplicates: [{ key: "dup.md", rawKeys: ["raw1", "raw2"] }],
      base: ["dup.md"],
      local: ["dup.md"],
    });
    assert.equal(resultOf(out, "dup.md"), "duplicate_remote_key");
    assert.equal(entry(out, "dup.md")?.pruneBase, false);
    assert.equal(resultOf(out, "other.md"), "sync");
  });

  it("T-SK-11 case groups: all members skipped, base kept", () => {
    const out = run({
      local: ["a.md", "Notes/b.md"],
      remote: ["A.md", "Notes/c.md", "x.md"],
      base: ["Notes/B.md", "x.md"],
    });
    for (const k of ["a.md", "A.md", "Notes/b.md", "Notes/B.md"]) {
      assert.equal(resultOf(out, k), "case_conflict", k);
      assert.equal(entry(out, k)?.pruneBase, false, k);
    }
    assert.equal(resultOf(out, "Notes/c.md"), "sync");
    assert.equal(resultOf(out, "x.md"), "sync", "the same exact key on two sides is not a collision");
  });

  it("T-SK-11 NFC and NFD forms of the same name collide", () => {
    const nfc = "caf\u00e9.md";
    const nfd = "cafe\u0301.md";
    const out = run({ local: [nfc], remote: [nfd] });
    assert.equal(resultOf(out, nfc), "case_conflict");
    assert.equal(resultOf(out, nfd), "case_conflict");
    const folder = run({ local: ["\u00c9t\u00e9/a.md"], remote: ["e\u0301te\u0301/a.md"] });
    assert.equal(resultOf(folder, "\u00c9t\u00e9/a.md"), "case_conflict", "case and NFC combined");
  });

  it("T-SK-12 type conflict: remote file x with local folder x/", () => {
    const out = run({ remote: ["x", "y.md"], folders: ["x/"], local: ["y.md"] });
    assert.equal(resultOf(out, "x"), "type_conflict");
    assert.equal(entry(out, "x")?.pruneBase, false);
    assert.equal(resultOf(out, "y.md"), "sync");
  });

  it("T-SK-12 type conflict: remote file x with remote key x/y.md skips both", () => {
    const out = run({ remote: ["x", "x/y.md", "x/z/w.md", "xy.md"], base: ["x/y.md"] });
    assert.equal(resultOf(out, "x"), "type_conflict");
    assert.equal(resultOf(out, "x/y.md"), "type_conflict");
    assert.equal(resultOf(out, "x/z/w.md"), "type_conflict");
    assert.equal(resultOf(out, "xy.md"), "sync");
    assert.equal(entry(out, "x/y.md")?.pruneBase, false);
  });

  it("T-SK-12 type conflict: local file x with remote x/y.md", () => {
    const out = run({ local: ["n/x"], remote: ["n/x/y.md"] });
    assert.equal(resultOf(out, "n/x"), "type_conflict");
    assert.equal(resultOf(out, "n/x/y.md"), "type_conflict");
  });

  it("T-SK-13 folder markers are skipped and never in the output", () => {
    const out = run({ markers: ["Notes/", "Empty/", "a/b/c/"], remote: ["Notes/a.md"], local: ["Notes/a.md"] });
    for (const m of ["Notes/", "Empty/", "a/b/c/"]) assert.equal(entry(out, m)?.reason, "folder_marker", m);
    assert.deepEqual(out.remote.map((f) => f.key), ["Notes/a.md"]);
  });

  it("T-SK-14 base pruning: rules 1 to 11 prune, rules 12 to 15 keep", () => {
    const prune: [string, SkipReason][] = [
      ["a//b.md", "invalid_key"],
      [OWN_DATA_JSON, "plugin_data"],
      [".obsidian/plugins/remotely-save/x.js", "plugin_private"],
      ["a/.DS_Store", "junk"],
      [".trash/a.md", "hidden"],
      [".obsidian/workspace.json", "workspace_state"],
      ["_debug_remotely_save/a.md", "plugin_debug_folder"],
      ["Archive/a.md", "ignore_paths"],
      ["big.md", "too_large"],
    ];
    const out = run({
      base: prune.map((p) => p[0]),
      local: [lf("big.md", 1000)],
      settings: { ignorePaths: ["^Archive/$"], skipSizeLargerThan: 100 },
    });
    for (const [k, reason] of prune) {
      assert.equal(entry(out, k)?.reason, reason, k);
      assert.equal(entry(out, k)?.pruneBase, true, k);
    }
    const disabled = run({ base: [".obsidian/app.json"], settings: { syncConfigDir: false } });
    assert.equal(entry(disabled, ".obsidian/app.json")?.pruneBase, true, "config_dir_disabled prunes");
    for (const e of out.skipped) {
      const keep = ["local_stat_invalid", "duplicate_remote_key", "case_conflict", "type_conflict"].includes(e.reason);
      assert.equal(e.pruneBase, !keep, `${e.key}: ${e.reason}`);
    }
  });

  it("skipped entries record every side the key was seen on (K8)", () => {
    const out = run({ local: [".DS_Store"], remote: [".DS_Store"], folders: [] });
    const sources = [...(entry(out, ".DS_Store")?.sources ?? [])].sort() as KeySource[];
    assert.deepEqual(sources, ["local", "remote"]);
  });

  it("applySkipRules is order independent (S9.1)", () => {
    const local = ["b.md", "A.md", ".trash/x.md", "n/x", "k.md"];
    const remote = ["a.md", "n/x/y.md", "k.md", "Folder.md"];
    const base = ["k.md", ".DS_Store", "B.md"];
    const ref = run({ local, remote, base, markers: ["m/", "Folder/"] });
    const again = run({
      local: [...local].reverse(),
      remote: [...remote].reverse(),
      base: [...base].reverse(),
      markers: ["Folder/", "m/"],
    });
    const norm = (o: SkipRuleOutput) => ({
      local: o.local.map((f) => f.key).sort(),
      remote: o.remote.map((f) => f.key).sort(),
      base: o.base.map((b) => b.key).sort(),
      skipped: o.skipped
        .map((s) => `${s.key}|${s.reason}|${[...s.sources].sort().join(",")}|${s.pruneBase}`)
        .sort(),
    });
    assert.deepEqual(norm(again), norm(ref));
  });
});
