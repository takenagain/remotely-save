import type { App } from "obsidian";

/**
 * The lists of plugins that a sync brings (docs/engine/AMENDMENTS-1.md, A20). Obsidian and BRAT
 * read their lists only when they start, and write all of what they have in memory with every
 * change. Obsidian does not document `app.plugins`, so every part of it may be missing.
 */

const BRAT_ID = "obsidian42-brat";
const PROGRAM_FILES = ["main.js", "manifest.json", "styles.css"];

type Json = Record<string, unknown>;

interface PluginsOfApp {
  enabledPlugins?: Set<string>;
  plugins?: Record<string, { settings?: Json } | undefined>;
}

const readJson = async (app: App, name: string): Promise<unknown> => {
  const { adapter, configDir } = app.vault;
  try {
    return JSON.parse(await adapter.read(`${configDir}/${name}`));
  } catch (e) {
    return undefined; // not there, or not readable
  }
};

const readBratSettings = async (app: App): Promise<Json | undefined> => {
  const x = await readJson(app, `plugins/${BRAT_ID}/data.json`);
  return typeof x === "object" &&
    x !== null &&
    Array.isArray((x as Json).pluginList)
    ? (x as Json)
    : undefined;
};

/**
 * The program files of the plugins that BRAT keeps up to date. BRAT knows only the repositories, so
 * this holds for plugins whose repository has the name of the plugin's folder.
 */
export const bratProgramFiles = async (app: App): Promise<string[]> => {
  const repos = (await readBratSettings(app))?.pluginList as unknown[];
  return (repos ?? [])
    .map((x) => (typeof x === "string" ? x.slice(x.lastIndexOf("/") + 1) : ""))
    .filter((name) => name !== "")
    .flatMap((name) =>
      PROGRAM_FILES.map(
        (file) => `${app.vault.configDir}/plugins/${name}/${file}`
      )
    );
};

interface PluginLists {
  enabled?: string[];
  brat?: Json;
}

/** The lists as they are on the disk. */
export const readPluginLists = async (app: App): Promise<PluginLists> => {
  const enabled = await readJson(app, "community-plugins.json");
  return {
    enabled:
      Array.isArray(enabled) && enabled.every((x) => typeof x === "string")
        ? enabled
        : undefined,
    brat: await readBratSettings(app),
  };
};

/**
 * After a sync: gives Obsidian and BRAT what has changed on the disk since `before`. Otherwise the
 * next change here would write their old lists back, and the sync would carry them to all devices.
 * Only the changes, because Obsidian saves its own list a second after a plugin is turned on.
 */
export const applyPluginLists = async (
  app: App,
  before: PluginLists
): Promise<void> => {
  const { plugins } = app as App & { plugins?: PluginsOfApp };
  const after = await readPluginLists(app);
  const enabled = plugins?.enabledPlugins;
  if (
    enabled instanceof Set &&
    before.enabled !== undefined &&
    after.enabled !== undefined
  ) {
    for (const id of before.enabled) {
      if (!after.enabled.includes(id)) {
        enabled.delete(id);
      }
    }
    for (const id of after.enabled) {
      if (!before.enabled.includes(id)) {
        enabled.add(id);
      }
    }
  }

  const running = plugins?.plugins?.[BRAT_ID]?.settings;
  if (
    running !== undefined &&
    before.brat !== undefined &&
    after.brat !== undefined
  ) {
    for (const [k, v] of Object.entries(after.brat)) {
      if (JSON.stringify(v) !== JSON.stringify(before.brat[k])) {
        running[k] = v;
      }
    }
  }
};
