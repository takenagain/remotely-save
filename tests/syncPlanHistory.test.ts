import { strict as assert } from "assert";
import type { Vault } from "obsidian";
import { exportVaultSyncPlansToFiles } from "../src/debugMode";
import {
  type InternalDBs,
  insertSyncPlanRecordByVault,
  readAllSyncPlanRecordTextsByVault,
} from "../src/localdb";

/** The one table the history uses, kept in memory. */
const fakeDb = () => {
  const rows = new Map<string, unknown>();
  return {
    syncPlansTbl: {
      setItem: async (key: string, value: unknown) => {
        rows.set(key, value);
      },
      iterate: async (each: (value: unknown, key: string, n: number) => void) => {
        let n = 1;
        for (const [key, value] of rows) {
          each(value, key, n++);
        }
      },
    },
  } as unknown as InternalDBs;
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
    assert.deepEqual(await readAllSyncPlanRecordTextsByVault(db, "vault-1"), [
      JSON.stringify(run),
    ]);
  });

  it("exports a plan in a readable form, with every file", async () => {
    const db = fakeDb();
    const { files, vault } = fakeVault();
    await insertSyncPlanRecordByVault(db, run, "vault-1", "s3");
    const path = await exportVaultSyncPlansToFiles(db, vault, "vault-1", 5, false, "debug/");
    assert.deepEqual(plansIn(files.get(path) ?? ""), [JSON.stringify(run, null, 2)]);
  });

  it("exports only the changes when asked", async () => {
    const db = fakeDb();
    const { files, vault } = fakeVault();
    await insertSyncPlanRecordByVault(db, run, "vault-1", "s3");
    const path = await exportVaultSyncPlansToFiles(db, vault, "vault-1", 5, true, "debug/");
    const [text] = plansIn(files.get(path) ?? "");
    assert.deepEqual(
      JSON.parse(text).plan.items.map((x: { key: string }) => x.key),
      ["new.md"]
    );
    assert.equal(text, JSON.stringify(JSON.parse(text), null, 2));
  });
});
