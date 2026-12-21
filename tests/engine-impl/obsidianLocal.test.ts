import { strict as assert } from "assert";
import { ObsidianLocalStore } from "../../src/sync/adapters/obsidianLocal";

/**
 * A minimal in-memory DataAdapter with Obsidian's path conventions (vault-relative, no leading
 * slash; "/" lists the root). Counts list() calls: Obsidian runs every adapter call through one
 * queue, so each walk of a 600-folder vault costs thousands of serialised file-system calls.
 */
class FakeAdapter {
  files = new Map<string, { size: number; mtime: number; ctime: number }>();
  folders = new Set<string>();
  listCalls = 0;
  removed: string[] = [];

  addFile(path: string, size: number, mtime: number) {
    this.files.set(path, { size, mtime, ctime: mtime });
    const segs = path.split("/");
    for (let i = 1; i < segs.length; i++) {
      this.folders.add(segs.slice(0, i).join("/"));
    }
  }

  private childrenOf(folder: string) {
    const prefix = folder === "" ? "" : `${folder}/`;
    const direct = (p: string) =>
      p.startsWith(prefix) && !p.slice(prefix.length).includes("/");
    return {
      files: [...this.files.keys()].filter(direct),
      folders: [...this.folders].filter(direct),
    };
  }

  async list(path: string) {
    this.listCalls++;
    return this.childrenOf(path === "/" ? "" : path);
  }

  async stat(path: string) {
    const f = this.files.get(path);
    if (f !== undefined) {
      return { type: "file", ...f };
    }
    return this.folders.has(path)
      ? { type: "folder", size: 0, mtime: 0, ctime: 0 }
      : null;
  }

  async remove(path: string) {
    this.files.delete(path);
    this.removed.push(path);
  }
}

const HOUR = 60 * 60 * 1000;

const makeStore = (adapter: FakeAdapter) =>
  new ObsidianLocalStore({ adapter } as never, {
    configDir: ".obsidian",
    pluginId: "remotely-save",
    syncConfigDir: true,
    deleteToWhere: "obsidian",
  });

describe("Engine impl: Obsidian local store", () => {
  const vault = () => {
    const a = new FakeAdapter();
    const now = Date.now();
    a.addFile("a.md", 1, now - 5 * HOUR);
    a.addFile("notes/b.md", 2, now - 5 * HOUR);
    a.addFile("notes/deep/c.md", 3, now - 5 * HOUR);
    a.addFile(".obsidian/app.json", 4, now - 5 * HOUR);
    a.addFile("notes/.b.md.rs-tmp-old0000001", 9, now - 2 * HOUR);
    a.addFile("notes/.c.md.rs-tmp-new0000001", 9, now - 60 * 1000);
    return a;
  };

  it("a real run walks the vault once: stale temp files are removed during the listing", async () => {
    const a = vault();
    const store = makeStore(a);
    await store.removeStaleTempFiles();
    const listing = await store.list();
    // root, notes, notes/deep, .obsidian: one list() each, not two walks.
    assert.equal(a.listCalls, 4);
    assert.deepEqual(a.removed, ["notes/.b.md.rs-tmp-old0000001"]);
    const keys = listing.files.map((f) => f.key);
    assert.ok(!keys.includes("notes/.b.md.rs-tmp-old0000001"));
    assert.ok(keys.includes("notes/.c.md.rs-tmp-new0000001"), "a fresh temp file stays");
    assert.ok(keys.includes("notes/deep/c.md"));
  });

  it("a listing without a cleanup request removes nothing (dry runs)", async () => {
    const a = vault();
    const store = makeStore(a);
    const listing = await store.list();
    assert.equal(a.listCalls, 4);
    assert.deepEqual(a.removed, []);
    assert.ok(
      listing.files.some((f) => f.key === "notes/.b.md.rs-tmp-old0000001")
    );
  });

  it("the cleanup request applies to the next listing only", async () => {
    const a = vault();
    const store = makeStore(a);
    await store.removeStaleTempFiles();
    await store.list();
    a.addFile("x/.y.md.rs-tmp-old0000002", 1, Date.now() - 3 * HOUR);
    await store.list();
    assert.deepEqual(a.removed, ["notes/.b.md.rs-tmp-old0000001"]);
  });

  it("walks a listed hidden folder and still prunes the other hidden folders", async () => {
    const a = vault();
    a.addFile(".smart-env/multi/a.ajson", 5, Date.now() - 5 * HOUR);
    a.addFile(".trash/old.md", 6, Date.now() - 5 * HOUR);
    const store = new ObsidianLocalStore({ adapter: a } as never, {
      configDir: ".obsidian",
      pluginId: "remotely-save",
      syncConfigDir: true,
      deleteToWhere: "obsidian",
      syncHiddenFolders: [".smart-env"],
    });
    const keys = (await store.list()).files.map((f) => f.key);
    assert.ok(keys.includes(".smart-env/multi/a.ajson"));
    assert.ok(!keys.includes(".trash/old.md"));
    const without = (await makeStore(a).list()).files.map((f) => f.key);
    assert.ok(!without.includes(".smart-env/multi/a.ajson"));
  });
});
