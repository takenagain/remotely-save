import { strict as assert } from "assert";
import type { Vault } from "obsidian";
import { exportVaultSyncPlansToFiles } from "../src/debugMode";
import {
  type InternalDBs,
  insertSyncPlanRecordByVault,
  syncPlanRecordTextsByVault,
} from "../src/localdb";

/** The one table the history uses, kept in memory. */
const fakeDb = () => {
  const rows = new Map<string, unknown>();
  const read: string[] = [];
  return {
    rows,
    read,
    syncPlansTbl: {
      keys: async () => [...rows.keys()],
      getItem: async (key: string) => {
        read.push(key);
        return rows.get(key) ?? null;
      },
      setItem: async (key: string, value: unknown) => {
        rows.set(key, value);
      },
    },
  } as unknown as InternalDBs & {
    rows: Map<string, unknown>;
    read: string[];
  };
};

const fakeVault = () => {
  const files = new Map<string, string>();
  const vault = {
    adapter: {
      exists: async () => true,
      mkdir: async () => {},
      write: async (path: string, text: string) => {
        files.set(path, text);
      },
      append: async (path: string, text: string) => {
        files.set(path, `${files.get(path)}${text}`);
      },
    },
  } as unknown as Vault;
  return { files, vault };
};

const run = {
  result: { outcome: "ok" },
  plan: {
    items: [
      { key: "same.md", action: "noop" },
      { key: "new.md", action: "download_create" },
    ],
    skipped: [],
  },
};

const plansIn = (md: string) =>
  [...md.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]);

describe("Sync plan history", () => {
  const oldWindow = globalThis.window;
  before(() => {
    // The records carry a readable time, which Obsidian's own moment makes.
    globalThis.window = {
      moment: (x: number) => ({ format: () => new Date(x).toISOString() }),
    } as unknown as typeof globalThis.window;
  });
  after(() => {
    globalThis.window = oldWindow;
  });

  it("stores a plan without the white space, which is half of the text in a large vault", async () => {
    const db = fakeDb();
    await insertSyncPlanRecordByVault(db, run, "vault-1", "s3");
    const stored: string[] = [];
    for await (const text of syncPlanRecordTextsByVault(db, "vault-1")) {
      stored.push(text);
    }
    assert.deepEqual(stored, [JSON.stringify(run)]);
  });

  it("exports a plan in a readable form, with every file", async () => {
    const db = fakeDb();
    const { files, vault } = fakeVault();
    await insertSyncPlanRecordByVault(db, run, "vault-1", "s3");
    const path = await exportVaultSyncPlansToFiles(
      db,
      vault,
      "vault-1",
      5,
      false,
      "debug/"
    );
    assert.deepEqual(plansIn(files.get(path) ?? ""), [
      JSON.stringify(run, null, 2),
    ]);
  });

  it("exports only the changes when asked", async () => {
    const db = fakeDb();
    const { files, vault } = fakeVault();
    await insertSyncPlanRecordByVault(db, run, "vault-1", "s3");
    const path = await exportVaultSyncPlansToFiles(
      db,
      vault,
      "vault-1",
      5,
      true,
      "debug/"
    );
    const [text] = plansIn(files.get(path) ?? "");
    assert.deepEqual(
      JSON.parse(text).plan.items.map((x: { key: string }) => x.key),
      ["new.md"]
    );
    assert.equal(text, JSON.stringify(JSON.parse(text), null, 2));
  });

  describe("with many plans", () => {
    const many = () => {
      const db = fakeDb();
      for (const [id, ts] of [
        ["vault-1", 900],
        ["vault-1", 1100],
        ["vault-2", 1200],
        ["vault-1", 1000],
      ] as const) {
        db.rows.set(`${id}\t${ts}`, {
          ts,
          syncPlan: JSON.stringify({ result: { ts } }),
        });
      }
      return db;
    };
    const tsIn = (md: string) =>
      plansIn(md).map((x) => JSON.parse(x).result.ts);

    it("reads only as many as it exports, the newest first", async () => {
      const db = many();
      const { files, vault } = fakeVault();
      const path = await exportVaultSyncPlansToFiles(
        db,
        vault,
        "vault-1",
        2,
        true,
        "debug/"
      );
      assert.deepEqual(tsIn(files.get(path)!), [1100, 1000]);
      assert.deepEqual(db.read, ["vault-1\t1100", "vault-1\t1000"]);
    });

    it("exports all of them when asked", async () => {
      const { files, vault } = fakeVault();
      const path = await exportVaultSyncPlansToFiles(
        many(),
        vault,
        "vault-1",
        -1,
        false,
        "debug/"
      );
      assert.deepEqual(tsIn(files.get(path)!), [1100, 1000, 900]);
    });

    it("says so when there is none", async () => {
      const { files, vault } = fakeVault();
      const path = await exportVaultSyncPlansToFiles(
        many(),
        vault,
        "vault-3",
        1,
        false,
        "debug/"
      );
      assert.match(files.get(path)!, /No sync plans/);
    });
  });
});
