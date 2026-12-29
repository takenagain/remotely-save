import { strict as assert } from "assert";
import { ObsidianLocalStore } from "../../src/sync/adapters/obsidianLocal";
import { remoteCopyName } from "../../src/sync/execute";

/**
 * A minimal in-memory DataAdapter with Obsidian's path conventions (vault-relative, no leading
 * slash; "/" lists the root). Counts list() calls: Obsidian runs every adapter call through one
 * queue, so each walk of a 600-folder vault costs thousands of serialised file-system calls.
 */
class FakeAdapter {
  files = new Map<string, { size: number; mtime: number; ctime: number }>();
  folders = new Set<string>();
  listCalls = 0;
  existsCalls = 0;
  statCalls = 0;
  removed: string[] = [];
  /** Contents of the files written through the adapter. */
  contents = new Map<string, Uint8Array>();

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

  async exists(path: string) {
    this.existsCalls++;
    return this.files.has(path) || this.folders.has(path);
  }

  async mkdir(path: string) {
    this.folders.add(path);
  }

  private put(path: string, bytes: Uint8Array, mtime = Date.now()) {
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (folder !== "" && !this.folders.has(folder)) {
      throw new Error(`ENOENT: ${path}`);
    }
    if (Buffer.byteLength(path.slice(path.lastIndexOf("/") + 1)) > 255) {
      throw new Error(`ENAMETOOLONG: ${path}`);
    }
    this.contents.set(path, bytes);
    this.files.set(path, { size: bytes.byteLength, mtime, ctime: mtime });
  }

  async writeBinary(
    path: string,
    data: ArrayBuffer,
    options?: { mtime?: number }
  ) {
    this.handedOver.push(data.byteLength);
    this.put(path, new Uint8Array(data.slice(0)), options?.mtime);
  }

  /** Bytes handed over in each write and append. */
  handedOver: number[] = [];
  loseAppends = false;

  /** Since Obsidian 1.12.3. */
  appendBinary? = async (
    path: string,
    data: ArrayBuffer,
    options?: { mtime?: number }
  ) => {
    this.handedOver.push(data.byteLength);
    if (this.loseAppends) {
      return;
    }
    const before = this.contents.get(path);
    if (before === undefined) {
      throw new Error(`ENOENT: ${path}`);
    }
    this.put(path, Buffer.concat([before, Buffer.from(data)]), options?.mtime);
  };

  /** Like Obsidian: a name that is taken in the trash gets a number. */
  async trashLocal(path: string) {
    const [, stem, ext] = /([^/]*?)(\.[^./]*)?$/.exec(path)!;
    let to = `.trash/${stem}${ext ?? ""}`;
    for (let n = 2; this.files.has(to); n++) {
      to = `.trash/${stem} ${n}${ext ?? ""}`;
    }
    await this.rename(path, to);
  }

  /** Like Obsidian on a computer: without `recursive` it fails, even for an empty folder. */
  async rmdir(path: string, recursive: boolean) {
    if (!recursive) {
      throw new Error("Path is a directory: rm returned EISDIR");
    }
    if (!this.folders.has(path)) {
      throw new Error(`ENOENT: ${path}`);
    }
    for (const f of [...this.files.keys()]) {
      if (f.startsWith(`${path}/`)) {
        this.files.delete(f);
      }
    }
    for (const f of [...this.folders]) {
      if (`${f}/`.startsWith(`${path}/`)) {
        this.folders.delete(f);
      }
    }
  }

  async rename(from: string, to: string) {
    if (!this.files.has(from)) {
      throw new Error(`ENOENT: ${from}`);
    }
    this.files.set(to, this.files.get(from)!);
    this.contents.set(to, this.contents.get(from)!);
    this.files.delete(from);
    this.contents.delete(from);
  }

  async stat(path: string) {
    assert.equal(typeof path, "string");
    this.statCalls++;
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

/**
 * The mobile adapter: below the public API, its file system gives size and times with each
 * folder. `distort` changes an entry before it is returned.
 */
class FakeMobileAdapter extends FakeAdapter {
  readdirCalls = 0;
  distort: (entry: any) => any = (e) => e;
  fs = {
    readdir: async (fullPath: string) => {
      this.readdirCalls++;
      const folder = fullPath.slice("vault/".length).replace(/^\/$/, "");
      const { files, folders } = await FakeAdapter.prototype.list.call(
        this,
        folder
      );
      this.listCalls--;
      const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
      return [
        ...folders.map((f: string) => ({ name: name(f), type: "directory" })),
        ...files.map((f: string) => {
          const { size, mtime, ctime } = this.files.get(f)!;
          return this.distort({
            // The disk may hold names in another Unicode form.
            name: name(f).normalize("NFD"),
            type: "file",
            size,
            mtime: mtime + 0.25,
            ctime: ctime + 0.25,
          });
        }),
      ];
    },
  };

  getFullPath(path: string) {
    return `vault/${path}`;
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
    assert.ok(
      keys.includes("notes/.c.md.rs-tmp-new0000001"),
      "a fresh temp file stays"
    );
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

  const content = (text: string) =>
    new TextEncoder().encode(text).buffer as ArrayBuffer;

  it("removes a folder only when nothing is in it", async () => {
    const a = vault();
    await a.mkdir("notes/empty");
    await a.mkdir("outer/inner");
    await a.mkdir("outer");
    const store = makeStore(a);
    const files = a.files.size;
    for (const folder of ["notes/", "notes/deep/", "outer/", "gone/"]) {
      assert.equal(await store.removeFolderIfEmpty(folder), false, folder);
    }
    assert.equal(await store.removeFolderIfEmpty("notes/empty/"), true);
    assert.equal(a.folders.has("notes/empty"), false);
    assert.equal(a.files.size, files);
  });

  it("looks for a folder once, however many files go into it", async () => {
    const a = new FakeAdapter();
    const store = makeStore(a);
    for (let i = 0; i < 10; i++) {
      await store.write(`one/two/three/${i}.md`, content("x"), { mtimeMs: 5 });
    }
    assert.equal(a.files.size, 10);
    assert.equal(a.existsCalls, 3);
  });

  it("does not look for folders that the listing has seen", async () => {
    const a = vault();
    const store = makeStore(a);
    await store.list();
    await store.write("notes/deep/new.md", content("x"), { mtimeMs: 5 });
    assert.equal(a.existsCalls, 0);
    assert.ok(a.files.has("notes/deep/new.md"));
  });

  it("makes a folder again that was deleted after the listing", async () => {
    const a = vault();
    const store = makeStore(a);
    await store.list();
    for (const f of ["notes/b.md", "notes/deep/c.md"]) {
      a.files.delete(f);
    }
    a.folders.delete("notes");
    a.folders.delete("notes/deep");
    await store.write("notes/deep/new.md", content("x"), { mtimeMs: 5 });
    assert.ok(a.files.has("notes/deep/new.md"));
    assert.ok(a.folders.has("notes") && a.folders.has("notes/deep"));
  });

  describe("content in parts", () => {
    const partsOf = async function* (...texts: string[]) {
      for (const t of texts) {
        if (t === "fail") {
          throw new Error("connection lost");
        }
        yield content(t);
      }
    };
    const textOf = (a: FakeAdapter, key: string) =>
      Buffer.from(a.contents.get(key) ?? []).toString();
    const tempFiles = (a: FakeAdapter) =>
      [...a.files.keys()].filter((k) => k.includes(".rs-tmp-"));

    it("goes into the file part by part", async () => {
      const a = new FakeAdapter();
      const store = makeStore(a);
      const f = await store.write("pdf/a.pdf", partsOf("one,", "two,", "end"), {
        mtimeMs: 1234,
        expect: null,
      });
      assert.equal(textOf(a, "pdf/a.pdf"), "one,two,end");
      assert.deepEqual(a.handedOver, [4, 4, 3]);
      assert.equal(f.size, 11);
      assert.equal(f.mtimeMs, 1234);
      assert.deepEqual(tempFiles(a), []);
      await store.trashBytes("lost.pdf", partsOf("one,", "two"));
      assert.equal(textOf(a, ".trash/lost.pdf"), "one,two");
    });

    it("is joined first when Obsidian cannot append", async () => {
      const a = new FakeAdapter();
      a.appendBinary = undefined;
      await makeStore(a).write("a.pdf", partsOf("one,", "two"), {
        mtimeMs: 1234,
      });
      assert.equal(textOf(a, "a.pdf"), "one,two");
    });

    it("leaves the old file alone when a part fails or gets lost", async () => {
      const a = new FakeAdapter();
      const store = makeStore(a);
      const old = await store.write("a.pdf", content("old"), { mtimeMs: 1 });
      const opts = { mtimeMs: 2, expect: old };
      await assert.rejects(
        store.write("a.pdf", partsOf("one", "fail"), opts),
        /connection lost/
      );
      a.loseAppends = true;
      await assert.rejects(
        store.write("a.pdf", partsOf("one", "two"), opts),
        /incomplete/
      );
      assert.equal(textOf(a, "a.pdf"), "old");
      assert.deepEqual(tempFiles(a), []);
    });
  });

  it("tells when the old file is about to be replaced, and only then", async () => {
    const a = new FakeAdapter();
    const store = makeStore(a);
    const old = await store.write("a.md", content("old"), { mtimeMs: 1 });
    const seen: string[] = [];
    const beforeReplace = async () => {
      seen.push(Buffer.from(a.contents.get("a.md")!).toString());
    };
    await assert.rejects(
      store.write("a.md", content("new"), {
        mtimeMs: 2,
        expect: { ...old, size: 99 },
        beforeReplace,
      }),
      /changed locally/
    );
    await store.write("b.md", content("new"), { mtimeMs: 2, beforeReplace });
    assert.deepEqual(seen, []);
    for (const trashExisting of [true, false]) {
      await store.write("a.md", content("new"), {
        mtimeMs: 2,
        trashExisting,
        beforeReplace,
      });
    }
    assert.deepEqual(seen, ["old", "new"]);
  });

  it("writes a file whose name is as long as names can be", async () => {
    const a = new FakeAdapter();
    const store = makeStore(a);
    const long = `${"\u65e5".repeat(83)}.md`; // 252 bytes
    await store.write(long, content("x"), { mtimeMs: 5 });
    assert.ok(a.files.has(long));
    const copy = remoteCopyName(`notes/${long}`, Date.UTC(2026, 11, 23));
    await store.trashBytes(copy, content("y"));
    assert.ok(a.files.has(`.trash/${copy}`));
    assert.match(copy, /^\u65e5+\.remote-20261223T000000Z\.md$/);
  });

  describe("copies for the trash", () => {
    const trashed = (a: FakeAdapter) =>
      [...a.files.keys()]
        .filter((k) => k.startsWith(".trash/"))
        .map((k) => Buffer.from(a.contents.get(k)!).toString())
        .sort();
    const left = (a: FakeAdapter) =>
      [...a.files.keys(), ...a.folders].filter((k) =>
        k.includes("trash-staging/")
      );

    it("of two files with the same name are both kept", async () => {
      const a = new FakeAdapter();
      const store = makeStore(a);
      await Promise.all([
        store.trashBytes("index.md", content("from docs")),
        store.trashBytes("index.md", content("from note")),
      ]);
      assert.deepEqual(trashed(a), ["from docs", "from note"]);
      assert.deepEqual(left(a), []);
    });

    it("leave nothing behind when they fail or the app is closed", async () => {
      const a = new FakeAdapter();
      const store = makeStore(a);
      const broken = async function* () {
        yield content("first part");
        throw new Error("connection lost");
      };
      await assert.rejects(
        store.trashBytes("big.pdf", broken()),
        /connection lost/
      );
      assert.deepEqual(left(a), []);
      a.addFile(
        ".obsidian/plugins/remotely-save/trash-staging/x/old.pdf",
        5,
        1
      );
      await store.removeStaleTempFiles();
      assert.deepEqual(left(a), []);
      assert.deepEqual(trashed(a), []);
    });
  });

  describe("listing a mobile vault", () => {
    const fill = <T extends FakeAdapter>(a: T): T => {
      const now = 1_766_000_000_000;
      for (let i = 0; i < 40; i++) {
        a.addFile(`food/photo ${i}.webp`, 100 + i, now + i);
      }
      a.addFile("a.md", 1, now);
      a.addFile("notes/déjà vu.md", 2, now + 1);
      return a;
    };
    const mobileStore = (adapter: FakeAdapter) =>
      new ObsidianLocalStore({ adapter } as never, {
        configDir: ".obsidian",
        pluginId: "remotely-save",
        syncConfigDir: true,
        deleteToWhere: "obsidian",
        mobile: true,
      });
    const expected = () => makeStore(fill(new FakeAdapter())).list();

    it("takes size and times from the folders, not from a stat per file", async () => {
      const a = fill(new FakeMobileAdapter());
      assert.deepEqual(await mobileStore(a).list(), await expected());
      assert.ok(a.statCalls <= 5, `${a.statCalls} stat calls`);
      assert.equal(a.readdirCalls, 1, "a single file is asked for by itself");
    });

    it("asks for each file when the folders tell something else than stat()", async () => {
      const a = fill(new FakeMobileAdapter());
      a.distort = (e) => ({ ...e, mtime: e.mtime - 700 });
      assert.deepEqual(await mobileStore(a).list(), await expected());
    });

    it("asks for each file whose entry is missing or incomplete", async () => {
      const a = fill(new FakeMobileAdapter());
      a.distort = (e) =>
        e.name === "photo 7.webp"
          ? { ...e, name: "something else.webp" }
          : e.name === "photo 9.webp"
            ? { name: e.name, type: e.type }
            : e;
      assert.deepEqual(await mobileStore(a).list(), await expected());
    });

    it("asks for both files whose names are the same for Obsidian", async () => {
      const twins = <T extends FakeAdapter>(a: T): T => {
        fill(a).addFile("food/photo\u00a07.webp", 999, 1_766_000_009_999);
        return a;
      };
      const a = twins(new FakeMobileAdapter());
      const b = twins(new FakeAdapter());
      assert.deepEqual(await mobileStore(a).list(), await makeStore(b).list());
    });

    it("asks for a file without a time in its folder entry", async () => {
      const older = <T extends FakeAdapter>(a: T): T => {
        fill(a).files.get("food/photo 7.webp")!.ctime = 1_700_000_000_000;
        return a;
      };
      const a = older(new FakeMobileAdapter());
      a.distort = (e) =>
        e.name === "photo 7.webp" ? { ...e, mtime: null } : e;
      const b = older(new FakeAdapter());
      assert.deepEqual(await mobileStore(a).list(), await makeStore(b).list());
    });

    it("counts the files while it lists", async () => {
      const seen: number[] = [];
      const { files } = await mobileStore(fill(new FakeMobileAdapter())).list(
        (n) => seen.push(n)
      );
      assert.deepEqual(
        seen,
        [...seen].sort((a, b) => a - b)
      );
      assert.equal(seen.pop(), files.length);
    });

    it("works without the internal file system", async () => {
      const a = fill(new FakeAdapter());
      assert.deepEqual(await mobileStore(a).list(), await expected());
      const b = fill(new FakeMobileAdapter());
      b.fs.readdir = async () => {
        throw new Error("not available");
      };
      assert.deepEqual(await mobileStore(b).list(), await expected());
    });
  });
});
