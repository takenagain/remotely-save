/**
 * The settings as they are edited in the settings tab. They are a copy: nothing in use changes
 * before the user saves them.
 *
 * Pure module: no Obsidian imports and no I/O, so it can be unit-tested.
 */

import cloneDeep from "lodash/cloneDeep";
import isEqual from "lodash/isEqual";
import type { RemotelySavePluginSettings } from "./baseTypes";

type UnknownRecord = Record<string, unknown>;

const S3_PREFIX = "s3.";

/** The object and the key in it, for "key" or "s3.key". */
const locate = (
  settings: RemotelySavePluginSettings,
  key: string
): [UnknownRecord, string] =>
  key.startsWith(S3_PREFIX)
    ? [settings.s3 as unknown as UnknownRecord, key.slice(S3_PREFIX.length)]
    : [settings as unknown as UnknownRecord, key];

const keysOf = (settings: RemotelySavePluginSettings) => [
  ...Object.keys(settings).filter((key) => key !== "s3"),
  ...Object.keys(settings.s3).map((key) => S3_PREFIX + key),
];

/** Copies the value of one setting, or the lack of it. */
const copySetting = (
  from: RemotelySavePluginSettings,
  to: RemotelySavePluginSettings,
  key: string
) => {
  const [source, name] = locate(from, key);
  const [target] = locate(to, key);
  if (name in source) {
    target[name] = cloneDeep(source[name]);
  } else {
    delete target[name];
  }
};

export class SettingsDraft {
  /** What the settings tab shows and changes. It, and its `s3`, are always the same objects. */
  readonly values: RemotelySavePluginSettings;
  private saved: RemotelySavePluginSettings;

  constructor(settings: RemotelySavePluginSettings) {
    this.saved = cloneDeep(settings);
    this.values = cloneDeep(settings);
  }

  /** The edited settings, as "key" or "s3.key". */
  private changes(): string[] {
    const keys = new Set([...keysOf(this.saved), ...keysOf(this.values)]);
    return [...keys].filter((key) => {
      const [before, name] = locate(this.saved, key);
      const [after] = locate(this.values, key);
      return !isEqual(before[name], after[name]);
    });
  }

  get isChanged(): boolean {
    return this.changes().length > 0;
  }

  /** `settings` with the changes of this draft; the input is not modified. */
  applyTo(settings: RemotelySavePluginSettings): RemotelySavePluginSettings {
    const next = cloneDeep(settings);
    for (const key of this.changes()) {
      copySetting(this.values, next, key);
    }
    return next;
  }

  /**
   * What to save: `settings` with the changes. They count as saved from here on, so that only what
   * is edited meanwhile is still to do. `failed` makes them changes again.
   */
  startSaving(settings: RemotelySavePluginSettings) {
    const next = this.applyTo(settings);
    this.restart(next);
    return {
      next,
      failed: () => {
        this.saved = cloneDeep(settings);
      },
    };
  }

  /** Goes on from `settings`, which are saved now. Only the changes in `keep` are still to do. */
  restart(
    settings: RemotelySavePluginSettings,
    keep: (key: string) => boolean = () => false
  ) {
    const kept = new Set(this.changes().filter(keep));
    this.saved = cloneDeep(settings);
    for (const key of [...keysOf(this.values), ...keysOf(settings)]) {
      if (!kept.has(key)) {
        copySetting(settings, this.values, key);
      }
    }
  }
}
