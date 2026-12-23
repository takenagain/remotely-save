/**
 * Checks of the path lists in the settings ("Ignore paths", "Hidden folders
 * to sync"), for the settings screen: is an entry valid, and which files on
 * this device does it cover. The rules are the sync engine's own, so the
 * numbers shown are what a sync does.
 *
 * Pure module: no Obsidian imports.
 */

import { asHiddenFolderList } from "./settingsModel";
import {
  applySkipRules,
  compileIgnorePaths,
  ignoreCandidates,
} from "./sync/skip";
import type { EngineSettings } from "./sync/types";

export interface PathEntryCheck {
  /** Why the entry cannot be used; undefined when it can. */
  error?: string;
  /** The files the entry covers; undefined while the files are not known. */
  matches?: string[];
}

/**
 * The reason in a syntax error, without the expression itself: browsers put it
 * in front, for example "Invalid regular expression: /(/: Unterminated group".
 */
const syntaxErrorReason = (pattern: string, error: unknown) => {
  const msg = ((error as Error)?.message ?? String(error)).replace(
    /^Invalid regular expression:\s*/i,
    ""
  );
  const quoted = `/${pattern}/`;
  return msg.startsWith(quoted)
    ? msg.slice(quoted.length).replace(/^[a-z]*:\s*/i, "")
    : msg;
};

/** One expression of "Ignore paths", against the files on this device. */
export const checkIgnorePattern = (
  pattern: string,
  keys: string[] | undefined
): PathEntryCheck => {
  const { regexes, error } = compileIgnorePaths([pattern]);
  if (error !== undefined) {
    try {
      new RegExp(pattern);
    } catch (e) {
      return { error: syntaxErrorReason(pattern, e), matches: [] };
    }
    return { error, matches: [] };
  }
  if (keys === undefined) {
    return {};
  }
  return {
    matches: keys.filter((key) =>
      ignoreCandidates(key).some((c) => regexes.some((re) => re.test(c)))
    ),
  };
};

/** One name of "Hidden folders to sync", against the files on this device. */
export const checkHiddenFolder = (
  name: string,
  keys: string[] | undefined
): PathEntryCheck => {
  const [folder] = asHiddenFolderList([name]);
  if (folder === undefined) {
    return { error: "not_a_hidden_folder", matches: [] };
  }
  if (keys === undefined) {
    return {};
  }
  return { matches: keys.filter((key) => key.startsWith(`${folder}/`)) };
};

/**
 * The files that would be synced without "Ignore paths" and the size limit.
 * What a sync always leaves out (system files, temporary files, this plugin's
 * own folder, ...) must not count as kept out by a pattern.
 */
export const dropNeverSynced = (
  keys: string[],
  settings: EngineSettings,
  where: { configDir: string; pluginId: string }
): string[] =>
  applySkipRules({
    ...where,
    settings: { ...settings, ignorePaths: [], skipSizeLargerThan: -1 },
    local: {
      files: keys.map((key) => ({ key, size: 0, mtimeMs: 1 })),
      folders: [],
    },
    remote: { files: [], folderMarkers: [], skippedRaw: [], duplicates: [] },
    base: [],
  }).local.map((f) => f.key);

/** How many different files a list of entries covers. */
export const unionSize = (checks: PathEntryCheck[]): number =>
  new Set(checks.flatMap((c) => c.matches ?? [])).size;

/** The entries in a pasted text of several lines; undefined for a single line. */
export const splitPastedEntries = (text: string): string[] | undefined => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length > 1 ? lines : undefined;
};
