import type { App } from "obsidian";

/**
 * What only Obsidian's app for phones and tablets can do. Obsidian does not document these
 * functions, so every one of them may be missing.
 */

/** Opens the share sheet of the system for a file. False when that is not possible. */
export const shareFile = async (app: App, path: string): Promise<boolean> => {
  const a = app as App & {
    shareOrOpenFile?: (path: string) => Promise<void>;
    openWithDefaultApp?: (path: string) => Promise<void>;
  };
  try {
    if (a.shareOrOpenFile !== undefined) {
      await a.shareOrOpenFile(path);
    } else if (a.openWithDefaultApp !== undefined) {
      await a.openWithDefaultApp(path);
    } else {
      return false;
    }
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
};

/**
 * The system pauses an app when the screen goes off, and a sync with it. Returns the function
 * that lets the screen go off again.
 */
export const keepScreenOn = (): (() => void) => {
  const plugin = (
    globalThis as {
      Capacitor?: {
        Plugins?: {
          KeepAwake?: {
            keepAwake(): Promise<void>;
            allowSleep(): Promise<void>;
          };
        };
      };
    }
  ).Capacitor?.Plugins?.KeepAwake;
  const call = async (name: "keepAwake" | "allowSleep") => {
    try {
      await plugin?.[name]();
    } catch (e) {
      console.debug(e);
    }
  };
  call("keepAwake");
  let on = true;
  return () => {
    if (on) {
      on = false;
      call("allowSleep");
    }
  };
};
