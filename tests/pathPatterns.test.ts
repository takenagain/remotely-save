import { strict as assert } from "assert";

import {
  checkHiddenFolder,
  checkIgnorePattern,
  dropNeverSynced,
  splitPastedEntries,
  unionSize,
} from "../src/pathPatterns";
import { normalizeSettings, toEngineSettings } from "../src/settingsModel";
import { applySkipRules, compileIgnorePaths } from "../src/sync/skip";
import type { LocalFile } from "../src/sync/types";

const KEYS = [
  ".smart-env/multi/a.ajson",
  ".smart-env/smart_env.json",
  "Notes/2024/plan.md",
  "Notes/plan.canvas",
  "Notes archive/old.md",
  "a+b (1).md",
  "readme.md",
].sort();

/** Which local files a sync would skip because of ignorePaths. */
const ignoredByEngine = (ignorePaths: string[]) => {
  const settings = toEngineSettings(
    normalizeSettings({ ignorePaths, syncHiddenFolders: [".smart-env"] })
  );
  const files: LocalFile[] = KEYS.map((key) => ({ key, size: 1, mtimeMs: 1 }));
  const out = applySkipRules({
    settings,
    configDir: ".obsidian",
    pluginId: "remotely-save",
    local: { files, folders: [] },
    remote: { files: [], folderMarkers: [], skippedRaw: [], duplicates: [] },
    base: [],
  });
  assert.equal(out.configError, undefined);
  return out.skipped
    .filter((x) => x.reason === "ignore_paths")
    .map((x) => x.key);
};

describe("Path lists: ignore patterns", () => {
  it("counts exactly the files the sync engine ignores", () => {
    for (const pattern of [
      "^\\.smart-env/multi/",
      "^Notes/",
      "^Notes",
      // only a folder matches: every file below it is ignored
      "^Notes/2024/$",
      "2024",
      "\\.canvas$",
      "^(?!Notes/)",
      "nothing like this",
      "\\+b \\(1\\)",
      ".*",
    ]) {
      const res = checkIgnorePattern(pattern, KEYS);
      assert.equal(res.error, undefined, pattern);
      assert.deepEqual(res.matches, ignoredByEngine([pattern]), pattern);
    }
  });

  it("explains a syntax error without repeating the whole expression", () => {
    const res = checkIgnorePattern("Notes/(2024", KEYS);
    assert.deepEqual(res.matches, []);
    assert.match(res.error ?? "", /group/i);
    assert.equal(res.error?.includes("Notes/(2024"), false);
    // a glob is a common mistake
    assert.notEqual(checkIgnorePattern("*.md", KEYS).error, undefined);
  });

  it("calls an expression invalid exactly when the sync engine does", () => {
    for (const line of ["(", "*.md", "[z-a]", "a{2,1}", "\\", "ok", "a|b"]) {
      assert.equal(
        checkIgnorePattern(line, KEYS).error !== undefined,
        compileIgnorePaths([line]).error !== undefined,
        line
      );
    }
  });

  it("only checks the syntax while the files are not known yet", () => {
    assert.deepEqual(checkIgnorePattern("^Notes/", undefined), {});
    assert.notEqual(checkIgnorePattern("(", undefined).error, undefined);
  });

  it("counts a file once when several patterns match it", () => {
    const checks = ["^Notes/", "\\.canvas$", "readme"].map((p) =>
      checkIgnorePattern(p, KEYS)
    );
    assert.equal(unionSize(checks), 3);
    assert.deepEqual(
      ignoredByEngine(["^Notes/", "\\.canvas$", "readme"]).length,
      3
    );
    assert.equal(unionSize([]), 0);
  });
});

describe("Path lists: the files that are counted", () => {
  const never = [
    ".obsidian/plugins/remotely-save/data.json",
    ".obsidian/workspace.json",
    "Notes/.DS_Store",
    "Notes/~$plan.docx",
    "desktop.ini",
  ];
  const drop = (settings: object) =>
    dropNeverSynced(
      [...KEYS, ".obsidian/app.json", ...never],
      toEngineSettings(normalizeSettings(settings)),
      { configDir: ".obsidian", pluginId: "remotely-save" }
    );

  it("leaves out files that are never synced, whatever the patterns are", () => {
    assert.deepEqual(
      drop({
        syncHiddenFolders: [".smart-env"],
        ignorePaths: ["^Notes/", "("],
      }),
      KEYS
    );
    assert.deepEqual(drop({ syncConfigDir: true }), [
      ".obsidian/app.json",
      ...KEYS.filter((k) => !k.startsWith(".")),
    ]);
  });
});

describe("Path lists: hidden folders", () => {
  it("counts the files below the folder", () => {
    assert.deepEqual(checkHiddenFolder(".smart-env", KEYS), {
      matches: [".smart-env/multi/a.ajson", ".smart-env/smart_env.json"],
    });
    // as it is saved: spaces and trailing slashes are dropped
    assert.equal(checkHiddenFolder(" .smart-env/ ", KEYS).matches?.length, 2);
    assert.deepEqual(checkHiddenFolder(".smart", KEYS).matches, []);
    assert.deepEqual(checkHiddenFolder(".smart-env", undefined), {});
  });

  it("refuses what the settings would drop", () => {
    for (const bad of ["smart-env", ".a/b", "..", ".", "/", "Notes"]) {
      assert.equal(
        checkHiddenFolder(bad, KEYS).error,
        "not_a_hidden_folder",
        bad
      );
    }
  });
});

describe("Path lists: pasting several lines", () => {
  it("splits them into entries", () => {
    assert.deepEqual(splitPastedEntries("^a/\n\n  ^b/ \r\n^c/\n"), [
      "^a/",
      "^b/",
      "^c/",
    ]);
  });
  it("leaves a single line to the text field", () => {
    assert.equal(splitPastedEntries("^a/"), undefined);
    assert.equal(splitPastedEntries("^a/\n"), undefined);
    assert.equal(splitPastedEntries(""), undefined);
  });
});
