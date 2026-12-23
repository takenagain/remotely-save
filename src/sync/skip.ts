/**
 * Skip rules (DESIGN.md section 5, AMENDMENTS-1 A1 and A12). Pure.
 */

import { TEMP_FILE_PATTERN } from "./constants";
import type {
  ApplySkipRulesFn,
  BaseRecord,
  KeySource,
  LocalFile,
  RemoteFile,
  SkipReason,
  SkipRuleOutput,
  SkippedEntry,
} from "./types";

const JUNK_SEGMENTS = new Set([
  ".DS_Store",
  ".git",
  ".github",
  ".gitlab",
  ".svn",
  "node_modules",
  "Thumbs.db",
  "thumbs.db",
  "desktop.ini",
  "Desktop.ini",
  "Icon\r",
  "__MACOSX",
]);
const OFFICE_TEMP = /^~\$.*\.(doc|docx|ppt|pptx|xls|xlsx)$/;
const WORKSPACE_SEGMENTS = new Set([
  "workspace",
  "workspace.json",
  "workspace-mobile.json",
]);
const DEBUG_FOLDER = "_debug_remotely_save/";
// biome-ignore lint/suspicious/noControlCharactersInRegex: S8 rejects control characters
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SOURCE_ORDER: KeySource[] = [
  "local",
  "remote",
  "base",
  "local_folder",
  "remote_marker",
];
/** Rules 1 to 11 remove the base record of the key (K7). */
const PRUNING_REASONS = new Set<SkipReason>([
  "invalid_key",
  "folder_marker",
  "plugin_data",
  "plugin_private",
  "junk",
  "config_dir_disabled",
  "hidden",
  "workspace_state",
  "plugin_debug_folder",
  "ignore_paths",
  "too_large",
]);

/**
 * Compiles the ignorePaths lines (K4). Blank lines are ignored. Returns the first error message
 * if a line does not compile.
 */
export const compileIgnorePaths = (
  lines: string[]
): { regexes: RegExp[]; error?: string } => {
  const regexes: RegExp[] = [];
  for (const line of lines ?? []) {
    if (typeof line !== "string" || line.trim() === "") {
      continue;
    }
    try {
      regexes.push(new RegExp(line));
    } catch (e) {
      return {
        regexes: [],
        error: `invalid ignorePaths expression ${JSON.stringify(line)}: ${
          (e as Error)?.message ?? e
        }`,
      };
    }
  }
  return { regexes };
};

interface Entry {
  key: string;
  sources: Set<KeySource>;
  local?: LocalFile;
  remote?: RemoteFile;
  base?: BaseRecord;
  rawJunk?: boolean;
}

const isFileEntry = (e: Entry) =>
  e.sources.has("local") || e.sources.has("remote") || e.sources.has("base");

/** Ancestor folder paths with a trailing "/": "a/b/c.md" gives ["a/", "a/b/"]. */
const ancestorsOf = (key: string): string[] => {
  const body = key.endsWith("/") ? key.slice(0, -1) : key;
  const segs = body.split("/");
  const res: string[] = [];
  for (let i = 1; i < segs.length; i++) {
    res.push(`${segs.slice(0, i).join("/")}/`);
  }
  return res;
};

/**
 * What an ignorePaths expression is tested against: the path itself, and every folder above it
 * with a trailing "/", so that an expression for a folder covers everything in it.
 */
export const ignoreCandidates = (key: string): string[] => [
  key,
  ...ancestorsOf(key),
];

/** S8 path safety. A file key must not end with "/". */
export const isInvalidKey = (key: string, isFile: boolean): boolean => {
  if (key === "" || key.startsWith("/") || key.includes("\\")) {
    return true;
  }
  if (CONTROL_CHARS.test(key)) {
    return true;
  }
  if (key.endsWith("/") && isFile) {
    return true;
  }
  const body = key.endsWith("/") ? key.slice(0, -1) : key;
  return body.split("/").some((s) => s === "" || s === "." || s === "..");
};

export const applySkipRules: ApplySkipRulesFn = (input) => {
  const { settings, configDir, pluginId } = input;
  const compiled = compileIgnorePaths(settings.ignorePaths ?? []);
  if (compiled.error !== undefined) {
    return {
      local: [],
      remote: [],
      base: [],
      skipped: [],
      configError: compiled.error,
    };
  }
  const own = `${configDir}/plugins/${pluginId}/`;
  const sizeLimit = settings.skipSizeLargerThan ?? -1;
  const includedHidden = new Set(settings.syncHiddenFolders ?? []);

  const entries = new Map<string, Entry>();
  const entryOf = (key: string): Entry => {
    let e = entries.get(key);
    if (e === undefined) {
      e = { key, sources: new Set() };
      entries.set(key, e);
    }
    return e;
  };
  for (const f of input.local.files) {
    const e = entryOf(f.key);
    e.sources.add("local");
    e.local = f;
  }
  for (const f of input.remote.files) {
    const e = entryOf(f.key);
    e.sources.add("remote");
    e.remote = f;
  }
  for (const b of input.base) {
    const e = entryOf(b.key);
    e.sources.add("base");
    e.base = b;
  }
  for (const k of input.local.folders) {
    entryOf(k).sources.add("local_folder");
  }
  for (const k of input.remote.folderMarkers) {
    entryOf(k).sources.add("remote_marker");
  }
  for (const r of input.remote.skippedRaw) {
    const e = entryOf(r.rawKey);
    e.sources.add("remote");
    e.rawJunk = true;
  }
  const duplicates = new Set(input.remote.duplicates.map((d) => d.key));

  /** Rules 1 and 3 to 11, which depend only on the key, the settings and the sizes. */
  const keyRule = (e: Entry): SkipReason | undefined => {
    const key = e.key;
    if (isInvalidKey(key, isFileEntry(e))) {
      return "invalid_key";
    }
    if (key === `${own}data.json`) {
      return "plugin_data";
    }
    // A12: the whole own plugin folder, code included, is never synced.
    if (key.startsWith(own)) {
      return "plugin_private";
    }
    const segs = (key.endsWith("/") ? key.slice(0, -1) : key).split("/");
    if (
      e.rawJunk ||
      segs.some((s) => JUNK_SEGMENTS.has(s) || s.startsWith("._")) ||
      OFFICE_TEMP.test(segs[segs.length - 1]) ||
      TEMP_FILE_PATTERN.test(segs[segs.length - 1])
    ) {
      return "junk";
    }
    const inCfg = segs[0] === configDir;
    if (inCfg && !settings.syncConfigDir) {
      return "config_dir_disabled";
    }
    if (
      !inCfg &&
      !includedHidden.has(segs[0]) &&
      segs.some((s) => s.startsWith("."))
    ) {
      return "hidden";
    }
    if (inCfg && segs.slice(1).some((s) => WORKSPACE_SEGMENTS.has(s))) {
      return "workspace_state";
    }
    if (key.startsWith(DEBUG_FOLDER)) {
      return "plugin_debug_folder";
    }
    if (compiled.regexes.length > 0) {
      const candidates = ignoreCandidates(key);
      if (compiled.regexes.some((re) => candidates.some((c) => re.test(c)))) {
        return "ignore_paths";
      }
    }
    if (sizeLimit > 0 && isFileEntry(e)) {
      const sizes: number[] = [];
      if (e.local !== undefined) {
        sizes.push(e.local.size);
      }
      if (e.remote !== undefined) {
        sizes.push(e.remote.plainSize ?? e.remote.storedSize);
      }
      if (sizes.length > 0 && Math.max(...sizes) > sizeLimit) {
        return "too_large";
      }
    }
    return undefined;
  };

  const reasons = new Map<string, SkipReason>();
  const survivingFiles: Entry[] = [];
  const eligibleFolders: string[] = [];
  for (const e of entries.values()) {
    const rule = keyRule(e);
    const isFile = isFileEntry(e);
    if (rule === undefined && e.sources.has("local_folder")) {
      eligibleFolders.push(e.key);
    }
    if (rule === "invalid_key") {
      reasons.set(e.key, rule);
    } else if (e.sources.has("remote_marker")) {
      reasons.set(e.key, "folder_marker");
    } else if (rule !== undefined) {
      reasons.set(e.key, rule);
    } else if (!isFile) {
      // a plain local folder: never planned, never reported
    } else if (
      e.local !== undefined &&
      !(e.local.mtimeMs > 0) &&
      !((e.local.ctimeMs ?? 0) > 0)
    ) {
      reasons.set(e.key, "local_stat_invalid");
    } else if (duplicates.has(e.key)) {
      reasons.set(e.key, "duplicate_remote_key");
    } else {
      survivingFiles.push(e);
    }
  }

  // Rule 14: case and Unicode collisions among the surviving keys.
  const groups = new Map<string, string[]>();
  for (const e of survivingFiles) {
    const folded = e.key.normalize("NFC").toLowerCase();
    const g = groups.get(folded);
    if (g === undefined) {
      groups.set(folded, [e.key]);
    } else {
      g.push(e.key);
    }
  }
  for (const g of groups.values()) {
    if (g.length > 1) {
      for (const k of g) {
        reasons.set(k, "case_conflict");
      }
    }
  }
  const afterCase = survivingFiles.filter((e) => !reasons.has(e.key));

  // Rule 15: a file key that is also a folder (on any side).
  const folderPaths = new Set<string>();
  for (const e of afterCase) {
    for (const a of ancestorsOf(e.key)) {
      folderPaths.add(a);
    }
  }
  for (const f of eligibleFolders) {
    folderPaths.add(f);
    for (const a of ancestorsOf(f)) {
      folderPaths.add(a);
    }
  }
  const conflictFiles = new Set(
    afterCase.filter((e) => folderPaths.has(`${e.key}/`)).map((e) => e.key)
  );
  if (conflictFiles.size > 0) {
    for (const e of afterCase) {
      if (
        conflictFiles.has(e.key) ||
        ancestorsOf(e.key).some((a) => conflictFiles.has(a.slice(0, -1)))
      ) {
        reasons.set(e.key, "type_conflict");
      }
    }
  }

  const byKey = (a: { key: string }, b: { key: string }) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  const out: SkipRuleOutput = { local: [], remote: [], base: [], skipped: [] };
  for (const e of entries.values()) {
    const reason = reasons.get(e.key);
    if (reason !== undefined) {
      const entry: SkippedEntry = {
        key: e.key,
        reason,
        sources: SOURCE_ORDER.filter((s) => e.sources.has(s)),
        pruneBase: PRUNING_REASONS.has(reason),
      };
      out.skipped.push(entry);
      continue;
    }
    if (e.local !== undefined) {
      out.local.push(e.local);
    }
    if (e.remote !== undefined) {
      out.remote.push(e.remote);
    }
    if (e.base !== undefined) {
      out.base.push(e.base);
    }
  }
  out.local.sort(byKey);
  out.remote.sort(byKey);
  out.base.sort(byKey);
  out.skipped.sort(byKey);
  return out;
};
