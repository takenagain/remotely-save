/**
 * LocalStore over the Obsidian vault adapter (DESIGN.md section 12.2, AMENDMENTS-1 A1, A2, A10).
 * Applies no skip rules: the engine does. It only avoids descending into folders whose contents
 * the skip rules would drop anyway.
 *
 * list() and stat() both read the vault adapter (filesystem level), never the metadata cache,
 * which lags behind writes and does not index the config folder (A10).
 */

import type { DataAdapter, Vault } from "obsidian";
import { TEMP_FILE_MAX_AGE_MS, TEMP_FILE_PATTERN } from "../constants";
import { SyncError } from "../errors";
import { runPool } from "../pool";
import type {
  DeleteDestination,
  LocalFile,
  LocalListing,
  LocalStatResult,
  LocalStore,
} from "../types";

const STAT_CONCURRENCY = 16;

export interface ObsidianLocalOptions {
  configDir: string;
  pluginId: string;
  syncConfigDir: boolean;
  deleteToWhere: DeleteDestination;
  /** Top-level hidden folders to walk anyway (the skip rules sync them too). */
  syncHiddenFolders?: string[];
}

/** mtime, else ctime, else 0 (the engine skips a file with both 0: local_stat_invalid). */
const mtimeOf = (
  mtime: number | undefined | null,
  ctime: number | undefined | null
) => {
  if (typeof mtime === "number" && mtime > 0) {
    return mtime;
  }
  if (typeof ctime === "number" && ctime > 0) {
    return ctime;
  }
  return 0;
};

const toLocalFile = (
  key: string,
  stat: { size: number; mtime?: number | null; ctime?: number | null }
): LocalFile => {
  const f: LocalFile = {
    key,
    size: stat.size,
    mtimeMs: mtimeOf(stat.mtime, stat.ctime),
  };
  if (typeof stat.ctime === "number" && stat.ctime > 0) {
    f.ctimeMs = stat.ctime;
  }
  return f;
};

const stripSlash = (k: string) => (k.endsWith("/") ? k.slice(0, -1) : k);
const stripLeadingSlash = (k: string) => (k.startsWith("/") ? k.slice(1) : k);
const baseName = (k: string) => k.slice(k.lastIndexOf("/") + 1);
const parentOf = (k: string) =>
  k.includes("/") ? k.slice(0, k.lastIndexOf("/")) : "";

const randomSuffix = () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) {
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return s;
};

const sameFile = (a: LocalFile, b: LocalFile) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs;

export class ObsidianLocalStore implements LocalStore {
  /** Set by removeStaleTempFiles(): the next list() deletes stale temp files (A1). */
  private removeStaleOnList = false;

  constructor(
    private readonly vault: Vault,
    private readonly opts: ObsidianLocalOptions
  ) {}

  private get adapter(): DataAdapter {
    return this.vault.adapter;
  }

  private get ownFolder() {
    return `${this.opts.configDir}/plugins/${this.opts.pluginId}`;
  }

  /** Folders the skip rules would drop entirely, so the walk does not descend into them. */
  private prune(folder: string): boolean {
    const name = baseName(folder);
    if (folder === this.opts.configDir) {
      return !this.opts.syncConfigDir;
    }
    if ((this.opts.syncHiddenFolders ?? []).includes(folder.split("/")[0])) {
      return false;
    }
    return (
      folder === this.ownFolder ||
      name === "node_modules" ||
      name.startsWith(".")
    );
  }

  /**
   * Walks the vault with adapter.list. Returns file paths and folder paths (no trailing "/").
   * Any error aborts the walk.
   */
  private async walk(): Promise<{ files: string[]; folders: string[] }> {
    const files: string[] = [];
    const folders: string[] = [];
    let level = [""];
    while (level.length > 0) {
      const next: string[] = [];
      await runPool(level, STAT_CONCURRENCY, async (folder) => {
        const children = await this.adapter.list(folder === "" ? "/" : folder);
        for (const f of children.files) {
          files.push(stripLeadingSlash(f));
        }
        for (const sub of children.folders) {
          const key = stripLeadingSlash(stripSlash(sub));
          if (key === "" || this.prune(key)) {
            continue;
          }
          folders.push(key);
          next.push(key);
        }
      });
      level = next;
    }
    return { files, folders };
  }

  /** The paths list() would return, without looking at the files themselves. */
  async listKeys(): Promise<string[]> {
    return (await this.walk()).files.sort();
  }

  async list(): Promise<LocalListing> {
    const { files, folders } = await this.walk();
    const removeStale = this.removeStaleOnList;
    this.removeStaleOnList = false;
    const cutoff = Date.now() - TEMP_FILE_MAX_AGE_MS;
    const listed: LocalFile[] = [];
    await runPool(files, STAT_CONCURRENCY, async (key) => {
      const s = await this.adapter.stat(key);
      if (s === null || s === undefined) {
        throw new Error(`${key} disappeared while listing the vault`);
      }
      if (s.type !== "file") {
        return;
      }
      if (
        removeStale &&
        TEMP_FILE_PATTERN.test(baseName(key)) &&
        mtimeOf(s.mtime, s.ctime) < cutoff
      ) {
        try {
          await this.adapter.remove(key);
          return;
        } catch (e) {
          // still listed; the skip rules drop it, and the next run tries again
        }
      }
      listed.push(toLocalFile(key, s));
    });
    listed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { files: listed, folders: folders.map((f) => `${f}/`).sort() };
  }

  async stat(key: string): Promise<LocalStatResult | null> {
    const s = await this.adapter.stat(key);
    if (s === null || s === undefined) {
      return null;
    }
    if (s.type === "folder") {
      return { kind: "folder", key: `${stripSlash(key)}/` };
    }
    return { kind: "file", file: toLocalFile(key, s) };
  }

  async read(key: string): Promise<ArrayBuffer> {
    return await this.adapter.readBinary(key);
  }

  private async mkdirs(folder: string) {
    const segs = folder === "" ? [] : folder.split("/");
    for (let i = 1; i <= segs.length; i++) {
      const f = segs.slice(0, i).join("/");
      if (!(await this.adapter.exists(f))) {
        await this.adapter.mkdir(f);
      }
    }
  }

  /**
   * A1: write to a hidden temp file in the same folder, re-check the target, move the old
   * target aside, then rename the temp file into place.
   */
  async write(
    key: string,
    bytes: ArrayBuffer,
    opts: {
      mtimeMs: number;
      ctimeMs?: number;
      expect?: LocalFile | null;
      trashExisting?: boolean;
    }
  ): Promise<LocalFile> {
    const folder = parentOf(key);
    await this.mkdirs(folder);
    const tmpName = `.${baseName(key)}.rs-tmp-${randomSuffix()}`;
    const tmp = folder === "" ? tmpName : `${folder}/${tmpName}`;
    const options: { mtime: number; ctime?: number } = { mtime: opts.mtimeMs };
    if (opts.ctimeMs !== undefined) {
      options.ctime = opts.ctimeMs;
    }
    await this.adapter.writeBinary(tmp, bytes, options);
    try {
      const current = await this.stat(key);
      if (current !== null && current.kind !== "file") {
        throw new SyncError("precondition", `${key} is now a folder`);
      }
      const now = current === null ? null : current.file;
      if (opts.expect !== undefined) {
        const same =
          opts.expect === null
            ? now === null
            : now !== null && sameFile(now, opts.expect);
        if (!same) {
          throw new SyncError(
            "precondition",
            `${key} changed locally while it was downloading`
          );
        }
      }
      if (now !== null) {
        if (opts.trashExisting) {
          await this.trash(key);
        } else {
          await this.adapter.remove(key);
        }
      }
      await this.adapter.rename(tmp, key);
    } catch (e) {
      try {
        await this.adapter.remove(tmp);
      } catch (e2) {
        // a leftover temp file is skipped by the skip rules and removed after an hour
      }
      throw e;
    }
    const after = await this.stat(key);
    if (after === null || after.kind !== "file") {
      throw new Error(`${key} is missing after writing it`);
    }
    return after.file;
  }

  async trash(key: string): Promise<void> {
    if (this.opts.deleteToWhere === "system") {
      if (await this.adapter.trashSystem(key)) {
        return;
      }
    }
    await this.adapter.trashLocal(key);
  }

  /**
   * A2: the bytes are staged in this plugin's own folder (never synced, A12) and then moved to
   * the selected trash, so they keep `fileName` there.
   */
  async trashBytes(fileName: string, bytes: ArrayBuffer): Promise<void> {
    const staging = `${this.ownFolder}/trash-staging`;
    await this.mkdirs(staging);
    const path = `${staging}/${fileName}`;
    await this.adapter.writeBinary(path, bytes);
    await this.trash(path);
  }

  /**
   * A1: leftover temp files older than an hour are deleted. Obsidian runs every adapter call
   * through one queue, so a walk of a large vault takes seconds to minutes: instead of a walk
   * of its own, the cleanup happens in the next list() of this run, which walks and stats every
   * file anyway. Errors are ignored.
   */
  async removeStaleTempFiles(): Promise<void> {
    this.removeStaleOnList = true;
  }

  async removeFolderIfEmpty(folderKey: string): Promise<boolean> {
    const folder = stripSlash(folderKey);
    if (!(await this.adapter.exists(folder))) {
      return false;
    }
    const children = await this.adapter.list(folder);
    if (children.files.length > 0 || children.folders.length > 0) {
      return false;
    }
    await this.adapter.rmdir(folder, false);
    return true;
  }
}
