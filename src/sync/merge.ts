/**
 * Three-way merge of the settings files that both devices write as a whole (AMENDMENTS-1 A20).
 * Pure.
 */

/** Relative to the config folder. */
const MERGED_FILES = new Set([
  "app.json",
  "appearance.json",
  "community-plugins.json",
  "core-plugins.json",
  "hotkeys.json",
  "plugins/obsidian42-brat/data.json",
]);

export const isMergedFile = (key: string, configDir: string): boolean =>
  key.startsWith(`${configDir}/`) &&
  MERGED_FILES.has(key.slice(configDir.length + 1));

type Entries = Map<string, unknown>;

/** What a value consists of, when its parts can be merged one by one. */
interface Parts {
  kind: "object" | "strings" | "repos";
  entries: Entries;
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const partsOf = (x: unknown): Parts | undefined => {
  if (isObject(x)) {
    return { kind: "object", entries: new Map(Object.entries(x)) };
  }
  if (!Array.isArray(x)) {
    return undefined;
  }
  if (x.every((v) => typeof v === "string")) {
    return { kind: "strings", entries: new Map(x.map((v) => [v, v])) };
  }
  // BRAT names a plugin or theme by its repository
  if (x.every((v) => isObject(v) && typeof v.repo === "string")) {
    return { kind: "repos", entries: new Map(x.map((v) => [v.repo, v])) };
  }
  return undefined;
};

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** `won` is the side that decides where both changed one value. `base` undefined: not known. */
const mergeValue = (base: unknown, won: unknown, lost: unknown): unknown => {
  if (same(won, lost) || same(lost, base)) {
    return won;
  }
  if (same(won, base)) {
    return lost;
  }
  const w = partsOf(won);
  const l = partsOf(lost);
  // an empty list goes with a list of any kind
  const fits = (x: Parts, y: Parts) =>
    x.kind === y.kind ||
    (Array.isArray(won) &&
      Array.isArray(lost) &&
      (x.entries.size === 0 || y.entries.size === 0));
  if (w === undefined || l === undefined || !fits(w, l)) {
    return won;
  }
  const b = partsOf(base)?.entries ?? new Map<string, unknown>();
  const merged: Entries = new Map();
  for (const key of new Set([...w.entries.keys(), ...l.entries.keys()])) {
    if (w.entries.has(key) && l.entries.has(key)) {
      merged.set(
        key,
        mergeValue(b.get(key), w.entries.get(key), l.entries.get(key))
      );
      continue;
    }
    // Only one side has it. The other side removed it when it was there at the last sync, and
    // that counts unless this side has changed it since.
    const value = (w.entries.has(key) ? w : l).entries.get(key);
    if (!b.has(key) || !same(value, b.get(key))) {
      merged.set(key, value);
    }
  }
  return w.kind === "object"
    ? Object.fromEntries(merged)
    : [...merged.values()];
};

/**
 * The text that holds the changes of both sides, or undefined when one of them is not JSON.
 * Without the text of the last sync nothing counts as removed.
 */
export const mergeSettings = (
  base: string | undefined,
  local: string,
  remote: string,
  winner: "local" | "remote"
): string | undefined => {
  let l: unknown;
  let r: unknown;
  try {
    l = JSON.parse(local);
    r = JSON.parse(remote);
  } catch (e) {
    return undefined;
  }
  let b: unknown;
  try {
    b = base === undefined ? undefined : JSON.parse(base);
  } catch (e) {
    // as if it were not known
  }
  const [won, lost] = winner === "local" ? [l, r] : [r, l];
  return JSON.stringify(mergeValue(b, won, lost), null, 2);
};
