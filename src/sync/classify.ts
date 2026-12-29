/**
 * Change detection against the base record (DESIGN.md sections 4.1 to 4.3). Pure.
 */

import { isMergedFile } from "./merge";
import type {
  BaseRecord,
  ClassifyFn,
  DecisionRow,
  HistoryMeta,
  KeyState,
  LocalFile,
  RemoteFile,
  SideState,
  SyncMode,
} from "./types";

export const localStateOf = (
  local: LocalFile | undefined,
  base: BaseRecord | undefined
): SideState => {
  if (base === undefined) {
    return local === undefined ? "absent" : "new";
  }
  if (local === undefined) {
    return "deleted";
  }
  return local.size === base.local.size && local.mtimeMs === base.local.mtimeMs
    ? "unchanged"
    : "changed";
};

/**
 * AMENDMENTS-1 A9: ETags are compared and stored without a leading "W/", without surrounding
 * quotes, and lower-cased.
 */
export const normalizeEtag = (etag: string): string => {
  let x = etag.trim();
  if (x.startsWith("W/") || x.startsWith("w/")) {
    x = x.slice(2);
  }
  if (x.length >= 2 && x.startsWith('"') && x.endsWith('"')) {
    x = x.slice(1, -1);
  }
  return x.toLowerCase();
};

export const sameToken = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && normalizeEtag(a) === normalizeEtag(b);

export const remoteStateOf = (
  remote: RemoteFile | undefined,
  base: BaseRecord | undefined
): SideState => {
  if (base === undefined) {
    return remote === undefined ? "absent" : "new";
  }
  if (remote === undefined) {
    return "deleted";
  }
  return sameToken(remote.token, base.remote.token) ? "unchanged" : "changed";
};

/** Decision table row of a key (DESIGN.md 6.2 to 6.4); "B4" covers B4 and B5, "N3" N3 and N4. */
export const rowOf = (s: KeyState): DecisionRow => {
  const L = s.localState;
  const R = s.remoteState;
  if (s.base === undefined) {
    if (L === "new" && R === "new") {
      return "N3";
    }
    return L === "new" ? "N1" : "N2";
  }
  if (L === "unchanged") {
    return R === "unchanged" ? "B1" : R === "changed" ? "B3" : "B8";
  }
  if (L === "changed") {
    return R === "unchanged" ? "B2" : R === "changed" ? "B4" : "B9";
  }
  // L === "deleted"
  return R === "unchanged" ? "B6" : R === "changed" ? "B7" : "B10";
};

/**
 * Rows whose action depends on the equality probe. A21: before a one-way mode overwrites a file
 * that only its target side changed, it looks whether the content is another one at all. Obsidian
 * and plugins write their settings files again at each start, often with the same content.
 */
export const needsEquality = (s: KeyState, mode: SyncMode): boolean => {
  if (s.treat === "presence") {
    return false;
  }
  const r = rowOf(s);
  return (
    r === "N3" ||
    r === "B4" ||
    (mode === "pull" && r === "B2") ||
    (mode === "push" && r === "B3")
  );
};

/** Fallback change token for objects listed without an ETag (DESIGN.md 4.2). */
export const fallbackToken = (storedSize: number, lastModifiedMs: number) =>
  `size:${storedSize};lm:${lastModifiedMs}`;

export const isFallbackToken = (token: string) => token.startsWith("size:");

/**
 * No history for the current identity. Since AMENDMENTS-1 A8 this is informational: first-sync
 * behaviour is decided per key (no base record means rows N1 to N4).
 */
export const isFirstSync = (
  meta: HistoryMeta | null | undefined,
  currentHash: string
): boolean =>
  meta === null || meta === undefined || meta.identityHash !== currentHash;

/**
 * AMENDMENTS-1 A20. A "presence" file that is gone from one side is deleted, whatever the other
 * side holds: its new content came from somewhere else and is no reason to keep it.
 */
export const setTreatment = (
  keys: KeyState[],
  configDir: string,
  updatedElsewhere: string[]
) => {
  const presence = new Set(updatedElsewhere);
  const settle = (x: SideState) => (x === "changed" ? "unchanged" : x);
  for (const s of keys) {
    if (presence.has(s.key)) {
      s.treat = "presence";
      if (s.local === undefined || s.remote === undefined) {
        s.localState = settle(s.localState);
        s.remoteState = settle(s.remoteState);
      }
    } else if (isMergedFile(s.key, configDir)) {
      s.treat = "merge";
    }
  }
};

export const classify: ClassifyFn = (filtered) => {
  const states = new Map<string, KeyState>();
  const stateOf = (key: string) => {
    let s = states.get(key);
    if (s === undefined) {
      s = { key, localState: "absent", remoteState: "absent" };
      states.set(key, s);
    }
    return s;
  };
  for (const f of filtered.local) {
    stateOf(f.key).local = f;
  }
  for (const f of filtered.remote) {
    stateOf(f.key).remote = f;
  }
  for (const b of filtered.base) {
    stateOf(b.key).base = b;
  }
  const res = [...states.values()].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  );
  for (const s of res) {
    s.localState = localStateOf(s.local, s.base);
    s.remoteState = remoteStateOf(s.remote, s.base);
  }
  return res;
};
