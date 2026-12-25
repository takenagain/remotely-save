import { strict as assert } from "assert";
import type { App } from "obsidian";
import {
  applyPluginLists,
  bratProgramFiles,
  readPluginLists,
} from "../src/pluginLists";

const BRAT = "obsidian42-brat";
const BRAT_DATA = `.obsidian/plugins/${BRAT}/data.json`;
const ENABLED = ".obsidian/community-plugins.json";

/** What Obsidian has in memory (`enabled`, `brat`) and on the disk (`files`). */
const fakeApp = (
  files: Record<string, string>,
  enabled: string[] = [],
  brat?: object
) => {
  const plugins = {
    enabledPlugins: new Set(enabled),
    plugins: brat === undefined ? {} : { [BRAT]: { settings: brat } },
  };
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        read: async (path: string) => {
          if (files[path] === undefined) {
            throw new Error(`no such file: ${path}`);
          }
          return files[path];
        },
      },
    },
    plugins,
  } as unknown as App;
  return { app, plugins };
};

describe("Lists of plugins that a sync brings (A20)", () => {
  it("BRAT's list gives the program files that are not to be overwritten", async () => {
    const files = {
      [BRAT_DATA]: JSON.stringify({
        pluginList: ["me/notes", "https://github.com/you/tasks", 7, "", "me/"],
      }),
    };
    assert.deepEqual(await bratProgramFiles(fakeApp(files).app), [
      ".obsidian/plugins/notes/main.js",
      ".obsidian/plugins/notes/manifest.json",
      ".obsidian/plugins/notes/styles.css",
      ".obsidian/plugins/tasks/main.js",
      ".obsidian/plugins/tasks/manifest.json",
      ".obsidian/plugins/tasks/styles.css",
    ]);
  });

  it("without BRAT or a readable list there are none", async () => {
    for (const text of [undefined, "{", "null", "{}", '{"pluginList":"x"}']) {
      const files = text === undefined ? {} : { [BRAT_DATA]: text };
      assert.deepEqual(
        await bratProgramFiles(fakeApp(files as Record<string, string>).app),
        []
      );
    }
  });

  /** Runs `sync`, which changes `files`, between the two looks at the disk. */
  const during = async (app: App, sync: () => void) => {
    const before = await readPluginLists(app);
    sync();
    await applyPluginLists(app, before);
  };

  it("Obsidian gets the changes of its list of enabled plugins, or it would write its old one back", async () => {
    const files = { [ENABLED]: '["a","b"]' };
    const { app, plugins } = fakeApp(files, ["a", "b"]);
    const set = plugins.enabledPlugins;
    await during(app, () => {
      files[ENABLED] = '["b","c"]';
    });
    assert.equal(plugins.enabledPlugins, set);
    assert.deepEqual([...set], ["b", "c"]);
  });

  it("a plugin turned on or off here during the sync stays so: Obsidian saves that a second later", async () => {
    const files = { [ENABLED]: '["a","b"]' };
    const { app, plugins } = fakeApp(files, ["a", "b"]);
    await during(app, () => {
      plugins.enabledPlugins.add("here");
      plugins.enabledPlugins.delete("a");
      files[ENABLED] = '["a","b","there"]';
    });
    assert.deepEqual([...plugins.enabledPlugins], ["b", "here", "there"]);
  });

  it("an unreadable list changes nothing", async () => {
    for (const text of ["", "{}", "[1]", "null", undefined]) {
      for (const first of [true, false]) {
        const good = {
          [ENABLED]: '["b"]',
          [BRAT_DATA]: '{"pluginList":["you/tasks"]}',
        };
        const bad = { [ENABLED]: text, [BRAT_DATA]: text };
        const files = { ...(first ? bad : good) } as Record<string, string>;
        const brat = { pluginList: ["me/notes"] };
        const { app, plugins } = fakeApp(files, ["a"], brat);
        await during(app, () => Object.assign(files, first ? good : bad));
        assert.deepEqual([...plugins.enabledPlugins], ["a"]);
        assert.deepEqual(brat, { pluginList: ["me/notes"] });
      }
    }
  });

  it("BRAT gets the settings that the sync changed, and keeps its own changes", async () => {
    const old = { pluginList: ["me/sync"], updateAtStartup: false, x: 1 };
    const files = { [BRAT_DATA]: JSON.stringify(old) };
    const brat: Record<string, unknown> = { ...old, x: 2, aDefault: 1 };
    const { app } = fakeApp(files, [], brat);
    await during(app, () => {
      files[BRAT_DATA] = JSON.stringify({
        ...old,
        pluginList: ["me/notes", "me/sync"],
        added: true,
      });
    });
    assert.deepEqual(brat, {
      pluginList: ["me/notes", "me/sync"],
      updateAtStartup: false,
      x: 2,
      aDefault: 1,
      added: true,
    });
  });

  it("does nothing where BRAT does not run or Obsidian lacks these functions", async () => {
    const files: Record<string, string> = {
      [BRAT_DATA]: '{"pluginList":["me/notes"]}',
      [ENABLED]: "[]",
    };
    const change = () => {
      files[BRAT_DATA] = '{"pluginList":[]}';
      files[ENABLED] = '["a"]';
    };
    await during(fakeApp(files).app, change);
    const old = fakeApp(files).app;
    delete (old as { plugins?: unknown }).plugins;
    await during(old, change);
  });
});
