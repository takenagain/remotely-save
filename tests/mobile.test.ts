import { strict as assert } from "assert";
import type { App } from "obsidian";
import { keepScreenOn, shareFile } from "../src/mobile";

describe("Mobile app", () => {
  describe("shareFile", () => {
    const shareWith = async (functions: object) => {
      const calls: unknown[] = [];
      const app: Record<string, unknown> = {};
      for (const name of Object.keys(functions)) {
        app[name] = async function (this: unknown, path: string) {
          assert.equal(this, app);
          calls.push([name, path]);
        };
      }
      return [await shareFile(app as unknown as App, "a/b.md"), calls];
    };

    it("opens the share sheet of the system", async () => {
      assert.deepEqual(
        await shareWith({ shareOrOpenFile: 1, openWithDefaultApp: 1 }),
        [true, [["shareOrOpenFile", "a/b.md"]]]
      );
    });

    it("opens the file in another app where Obsidian cannot share", async () => {
      assert.deepEqual(await shareWith({ openWithDefaultApp: 1 }), [
        true,
        [["openWithDefaultApp", "a/b.md"]],
      ]);
    });

    it("tells when neither is possible", async () => {
      assert.deepEqual(await shareWith({}), [false, []]);
    });

    it("tells when it failed", async () => {
      const app = {
        shareOrOpenFile: async () => {
          throw new Error("no");
        },
      };
      assert.equal(await shareFile(app as unknown as App, "a.md"), false);
    });
  });

  describe("keepScreenOn", () => {
    const g = globalThis as { Capacitor?: unknown };
    afterEach(() => {
      g.Capacitor = undefined;
    });

    it("keeps the screen on until it is told to stop, once", async () => {
      const calls: string[] = [];
      g.Capacitor = {
        Plugins: {
          KeepAwake: {
            keepAwake: async () => void calls.push("on"),
            allowSleep: async () => void calls.push("off"),
          },
        },
      };
      const stop = keepScreenOn();
      assert.deepEqual(calls, ["on"]);
      stop();
      stop();
      assert.deepEqual(calls, ["on", "off"]);
    });

    it("does nothing where the app cannot do it, or it fails", async () => {
      keepScreenOn()();
      g.Capacitor = { Plugins: {} };
      keepScreenOn()();
      g.Capacitor = {
        Plugins: {
          KeepAwake: {
            keepAwake: async () => {
              throw new Error("no");
            },
            allowSleep: () => {
              throw new Error("no");
            },
          },
        },
      };
      keepScreenOn()();
      await new Promise((r) => setTimeout(r, 1));
    });
  });
});
