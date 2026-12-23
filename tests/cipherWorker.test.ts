/// <reference lib="es2021.weakref" />
import { strict as assert } from "assert";
import { Cipher } from "@fyears/rclone-crypt";
import { CipherRclone } from "../src/encryptRClone";
import { collectGarbage } from "./memory";

const PASSWORD = "fake password";
const WORKER_FILE = require.resolve("../src/encryptRClone.worker");

/**
 * A web worker in this process. It loads the real worker module with a global scope of its own,
 * and passes messages as a browser does: later, as a structured clone, with transferred buffers
 * detached on the sending side.
 */
class FakeWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onmessageerror: ((event: any) => void) | null = null;
  terminated = false;
  /** The requests this worker received, by action. */
  received: string[] = [];
  /** When set, requests are received but never answered. */
  silent = false;
  private readonly scope: any;

  constructor() {
    this.scope = {
      onmessage: null,
      postMessage: (data: any, transfer: any[] = []) => {
        const copy = structuredClone(data, { transfer });
        setImmediate(() => {
          if (!this.terminated) {
            this.onmessage?.({ data: copy });
          }
        });
      },
    };
    const g = globalThis as any;
    const before = Object.getOwnPropertyDescriptor(g, "self");
    Object.defineProperty(g, "self", {
      value: this.scope,
      configurable: true,
      writable: true,
    });
    delete require.cache[WORKER_FILE];
    require(WORKER_FILE);
    if (before === undefined) {
      delete g.self;
    } else {
      Object.defineProperty(g, "self", before);
    }
  }

  postMessage(data: any, transfer: any[] = []) {
    const copy = structuredClone(data, { transfer });
    this.received.push(data.action);
    if (this.silent) {
      return;
    }
    setImmediate(() => this.scope.onmessage({ data: copy }));
  }

  terminate() {
    this.terminated = true;
  }
}

const start = () => {
  const worker = new FakeWorker();
  return {
    worker,
    c: new CipherRclone(PASSWORD, worker as unknown as Worker),
  };
};

const bytesOf = (length: number) => {
  const b = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    b[i] = (i * 31 + (i >> 8)) & 0xff;
  }
  return b.buffer as ArrayBuffer;
};

/** Fails instead of waiting for ever. */
const soon = <T>(p: Promise<T>): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error("no answer")), 1500)
    ),
  ]);

const same = (a: ArrayBuffer, b: ArrayBuffer) =>
  Buffer.from(a).equals(Buffer.from(b));

describe("Cipher worker", () => {
  it("a decrypted file can be garbage collected once the caller is done with it", async () => {
    const { c } = start();
    const results: WeakRef<ArrayBuffer>[] = [];
    for (let i = 0; i < 20; i++) {
      const stored = await c.encryptContent(bytesOf(100_000));
      results.push(new WeakRef(await c.decryptContent(stored)));
    }
    await collectGarbage();
    const alive = results.filter((r) => r.deref() !== undefined).length;
    c.close();
    assert.ok(alive <= 1, `${alive} of 20 decrypted files are still in memory`);
  });

  it("writes what the library itself reads, and reads it back", async () => {
    const plain = await new Cipher("base64").key(PASSWORD, "");
    const { c } = start();
    for (const size of [0, 1, 65_536, 200_000]) {
      const stored = await c.encryptContent(bytesOf(size));
      const byLibrary = await plain.decryptData(new Uint8Array(stored));
      assert.ok(same(byLibrary.buffer as ArrayBuffer, bytesOf(size)));
      assert.ok(same(await c.decryptContent(stored), bytesOf(size)));
    }
    for (const name of [
      "a.md",
      "notes/déjà vu/a b.md",
      "notes/déjà vu/c.md",
      "notes/déjà vu/notes/déjà vu/c.md",
      "notes/",
      "/odd//name",
    ]) {
      const stored = await plain.encryptFileName(name);
      assert.equal(await c.encryptName(name), stored);
      assert.equal(await c.decryptName(stored), name);
    }
    c.close();
  });

  it("many calls at once each get their own answer, and the keys are derived once", async () => {
    const { c, worker } = start();
    const names = Array.from({ length: 200 }, (_, i) => `folder/${i}.md`);
    const stored = await Promise.all(names.map((n) => c.encryptName(n)));
    assert.equal(new Set(stored).size, 200);
    assert.deepEqual(
      await Promise.all(stored.map((n) => c.decryptName(n))),
      names
    );
    assert.equal(worker.received.filter((a) => a === "prepare").length, 1);
    c.close();
  });

  it("content that cannot be decrypted fails its own call only", async () => {
    const { c } = start();
    const stored = await c.encryptContent(bytesOf(1000));
    const broken = stored.slice(0);
    new Uint8Array(broken)[500] ^= 1;
    const results = await Promise.allSettled([
      c.decryptContent(broken),
      c.decryptContent(stored),
      c.decryptName("not a name"),
    ]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["rejected", "fulfilled", "rejected"]
    );
    c.close();
  });

  it("a worker that breaks down fails the calls that wait for it", async () => {
    const { c, worker } = start();
    await c.encryptName("warm up");
    worker.silent = true;
    const call = c.encryptName("a");
    setTimeout(() => worker.onerror?.({ message: "out of memory" }), 5);
    await assert.rejects(soon(call), /out of memory/);
    c.close();
  });

  it("closing stops the worker and fails waiting and later calls", async () => {
    const { c, worker } = start();
    await c.encryptName("warm up");
    worker.silent = true;
    const call = c.encryptName("a");
    setTimeout(() => c.close(), 5);
    await assert.rejects(soon(call), /closed/);
    assert.ok(worker.terminated);
    await assert.rejects(soon(c.encryptName("b")), /closed/);
  });

  it("prepares again when that failed the first time", async () => {
    const { worker, c } = start();
    const post = worker.postMessage.bind(worker);
    let failures = 1;
    worker.postMessage = (data: any, transfer?: any[]) => {
      if (data.action === "prepare" && failures-- > 0) {
        setImmediate(() =>
          worker.onmessage!({ data: { id: data.id, error: "out of memory" } })
        );
        return;
      }
      post(data, transfer);
    };
    await assert.rejects(soon(c.encryptName("a.md")), /out of memory/);
    assert.notEqual(await soon(c.encryptName("a.md")), "");
    c.close();
  });

  it("tells of a worker that broke before the first call", async () => {
    const { worker, c } = start();
    worker.silent = true;
    worker.onerror!({ message: "script failed to load" });
    await assert.rejects(soon(c.encryptName("a.md")), /script failed to load/);
    c.close();
  });
});
