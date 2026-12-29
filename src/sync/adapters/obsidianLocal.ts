/**
 * LocalStore over the Obsidian vault adapter (DESIGN.md section 12.2, AMENDMENTS-1 A1, A2, A10).
 * Applies no skip rules: the engine does. It only avoids descending into folders whose contents
 * the skip rules would drop anyway.
 *
 * list() and stat() both read the vault adapter (filesystem level), never the metadata cache,
 * which lags behind writes and does not index the config folder (A10).
 */

import type { DataAdapter, DataWriteOptions, Vault } from "obsidian";
import { TEMP_FILE_MAX_AGE_MS, TEMP_FILE_PATTERN } from "../constants";
import { SyncError } from "../errors";
import { fileName } from "../names";
import { runPool } from "../pool";
import type {
  DeleteDestination,
  FileContent,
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
  /** The vault is on iOS or Android, where every call to a file goes through a slow bridge. */
  mobile?: boolean;
}

interface FileStat {
  size: number;
  mtime: number;
  ctime: number;
}

/** The part of Obsidian's mobile adapter below its public API that folderStats() uses. */
interface MobileAdapter {
  getFullPath(path: string): string;
  fs: {
    readdir(
      fullPath: string
    ): Promise<({ name: string; type: string } & FileStat)[]>;
  };
}

/** A name on disk in the form that Obsidian uses for paths. */
const vaultName = (name: string) =>
  name.replace(/[\u00A0\u202F]/g, " ").normalize("NFC");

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
  /** Folders this run has seen or made, so that not every file asks for its folders again. */
  private readonly knownFolders = new Set<string>([""]);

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
   * Any error aborts the walk. `stats` collects what the folders tell about their files.
   */
  private async walk(
    stats?: Map<string, FileStat>,
    onProgress?: (files: number) => void
  ): Promise<{ files: string[]; folders: string[] }> {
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
        if (stats !== undefined && children.files.length > 1) {
          await this.folderStats(folder, stats);
        }
        for (const sub of children.folders) {
          const key = stripLeadingSlash(stripSlash(sub));
          if (key === "" || this.prune(key)) {
            continue;
          }
          folders.push(key);
          next.push(key);
        }
        onProgress?.(files.length);
      });
      level = next;
    }
    return { files, folders };
  }

  /**
   * On mobile one call tells the size and times of all files in a folder, but adapter.list()
   * passes on the names only, and a stat() per file takes thousands of calls. This asks for the
   * folder below the public API. What it does not tell, list() asks for file by file.
   */
  private async folderStats(folder: string, stats: Map<string, FileStat>) {
    const adapter = this.adapter as unknown as MobileAdapter;
    try {
      const path = adapter.getFullPath(folder === "" ? "/" : folder);
      const seen = new Set<string>();
      for (const e of await adapter.fs.readdir(path)) {
        if (
          e.type !== "file" ||
          ![e.size, e.mtime, e.ctime].every(Number.isFinite)
        ) {
          continue;
        }
        const name = vaultName(e.name);
        const key = folder === "" ? name : `${folder}/${name}`;
        if (seen.has(key)) {
          stats.delete(key); // two files on the disk have one name in Obsidian
          continue;
        }
        seen.add(key);
        stats.set(key, {
          size: e.size,
          mtime: Math.round(e.mtime),
          ctime: Math.round(e.ctime),
        });
      }
    } catch (e) {
      // not available in this version of Obsidian
    }
  }

  /** folderStats() must agree with stat() to the millisecond; three files are compared. */
  private async checkFolderStats(stats: Map<string, FileStat>) {
    const all = [...stats];
    const some = [all[0], all[all.length >> 1], all[all.length - 1]];
    for (const [key, quick] of new Set(all.length > 0 ? some : [])) {
      const s = await this.adapter.stat(key);
      if (
        s?.size !== quick.size ||
        s.mtime !== quick.mtime ||
        s.ctime !== quick.ctime
      ) {
        stats.clear();
        return;
      }
    }
  }

  /** The paths list() would return, without looking at the files themselves. */
  async listKeys(): Promise<string[]> {
    return (await this.walk()).files.sort();
  }

  async list(onProgress?: (files: number) => void): Promise<LocalListing> {
    const stats = new Map<string, FileStat>();
    const { files, folders } = await this.walk(
      this.opts.mobile ? stats : undefined,
      onProgress
    );
    await this.checkFolderStats(stats);
    for (const f of folders) {
      this.knownFolders.add(f);
    }
    const removeStale = this.removeStaleOnList;
    this.removeStaleOnList = false;
    const cutoff = Date.now() - TEMP_FILE_MAX_AGE_MS;
    const listed: LocalFile[] = [];
    await runPool(files, STAT_CONCURRENCY, async (key) => {
      onProgress?.(files.length);
      let s: FileStat | undefined = stats.get(key);
      if (s === undefined) {
        const asked = await this.adapter.stat(key);
        if (asked === null || asked === undefined) {
          throw new Error(`${key} disappeared while listing the vault`);
        }
        if (asked.type !== "file") {
          return;
        }
        s = asked;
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
    if (this.knownFolders.has(folder)) {
      return;
    }
    await this.mkdirs(parentOf(folder));
    if (!(await this.adapter.exists(folder))) {
      await this.adapter.mkdir(folder);
    }
    this.knownFolders.add(folder);
  }

  /** Obsidian appends bytes since 1.12.3. */
  get appends(): boolean {
    return typeof this.adapter.appendBinary === "function";
  }

  /** Writes a new file, one part after the other when the content comes in parts. */
  private async create(
    path: string,
    content: FileContent,
    options?: DataWriteOptions
  ) {
    if (!(Symbol.asyncIterator in content)) {
      await this.start(path, content, options);
      return;
    }
    const { appends } = this;
    const parts: ArrayBuffer[] = [];
    let size = 0;
    for await (const part of content) {
      if (!appends) {
        parts.push(part);
      } else if (size === 0) {
        await this.start(path, part, options);
      } else {
        await this.adapter.appendBinary(path, part, options);
      }
      size += part.byteLength;
    }
    if (!appends) {
      await this.start(path, await new Blob(parts).arrayBuffer(), options);
    }
    if ((await this.adapter.stat(path))?.size !== size) {
      throw new SyncError("local_io", `${path} is incomplete`);
    }
  }

  /** Writes the start of a new file (or all of it), and makes its folder when it is missing. */
  private async start(
    path: string,
    bytes: ArrayBuffer,
    options?: DataWriteOptions
  ) {
    const folder = parentOf(path);
    const known = this.knownFolders.has(folder);
    await this.mkdirs(folder);
    try {
      await this.adapter.writeBinary(path, bytes, options);
    } catch (e) {
      if (!known) {
        throw e;
      }
      // Was the folder deleted since it was last seen? Look again.
      this.knownFolders.clear();
      this.knownFolders.add("");
      await this.mkdirs(folder);
      await this.adapter.writeBinary(path, bytes, options);
    }
  }

  /**
   * A1: write to a hidden temp file in the same folder, re-check the target, move the old
   * target aside, then rename the temp file into place.
   */
  async write(
    key: string,
    content: FileContent,
    opts: {
      mtimeMs: number;
      ctimeMs?: number;
      expect?: LocalFile | null;
      trashExisting?: boolean;
      beforeReplace?: () => Promise<void>;
    }
  ): Promise<LocalFile> {
    const folder = parentOf(key);
    const tmpName = fileName(`.${baseName(key)}`, `.rs-tmp-${randomSuffix()}`);
    const tmp = folder === "" ? tmpName : `${folder}/${tmpName}`;
    const options: DataWriteOptions = { mtime: opts.mtimeMs };
    if (opts.ctimeMs !== undefined) {
      options.ctime = opts.ctimeMs;
    }
    try {
      await this.create(tmp, content, options);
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
        await opts.beforeReplace?.();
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

  private get stagingFolder() {
    return `${this.ownFolder}/trash-staging`;
  }

  /**
   * A2: the bytes are staged in this plugin's own folder (never synced, A12) and then moved to
   * the selected trash, so they keep `name` there. Each copy has a folder of its own, because
   * two files of the same name can be staged at the same time.
   */
  async trashBytes(name: string, content: FileContent): Promise<void> {
    const folder = `${this.stagingFolder}/${randomSuffix()}`;
    try {
      await this.create(`${folder}/${name}`, content);
      await this.trash(`${folder}/${name}`);
    } finally {
      await this.removeStaged(folder);
    }
  }

  private async removeStaged(folder: string) {
    this.knownFolders.delete(folder);
    try {
      await this.adapter.rmdir(folder, true);
    } catch (e) {
      // it was never made
    }
  }

  /**
   * A1: leftover temp files older than an hour are deleted. Obsidian runs every adapter call
   * through one queue, so a walk of a large vault takes seconds to minutes: instead of a walk
   * of its own, the cleanup happens in the next list() of this run, which walks and stats every
   * file anyway. Errors are ignored. Copies for the trash that a run could not finish go now.
   */
  async removeStaleTempFiles(): Promise<void> {
    this.removeStaleOnList = true;
    await this.removeStaged(this.stagingFolder);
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
    // Obsidian on a computer refuses any folder without `true`, on mobile it ignores the value
    await this.adapter.rmdir(folder, true);
    this.knownFolders.delete(folder);
    return true;
  }
}
