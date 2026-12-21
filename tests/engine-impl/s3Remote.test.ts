import { strict as assert } from "assert";
import { encryptedSize } from "@fyears/rclone-crypt";
import {
  S3RemoteStore,
  type S3RemoteCipher,
  parseClientMtime,
} from "../../src/sync/adapters/s3Remote";
import type { S3Config } from "../../src/baseTypes";

const cfg = (prefix = "vault/"): S3Config => ({
  s3Endpoint: "s3.example.invalid",
  s3Region: "r",
  s3AccessKeyID: "AKFAKE",
  s3SecretAccessKey: "fake",
  s3BucketName: "bucket",
  remotePrefix: prefix,
});

/** Reversible fake cipher: names reversed, content bytes + 1. */
const stubCipher = (): S3RemoteCipher & { closed: boolean } => ({
  closed: false,
  _encryptName: async (n) => `E(${n})`,
  _decryptName: async (n) => {
    if (!n.startsWith("E(") || !n.endsWith(")")) {
      throw new Error("bad name");
    }
    return n.slice(2, -1);
  },
  _encryptContent: async (c) => new Uint8Array(c).map((x) => x + 1).buffer,
  _decryptContent: async (c) => new Uint8Array(c).map((x) => x - 1).buffer,
  closeResources() {
    this.closed = true;
  },
});

// biome-ignore lint/suspicious/noExplicitAny: mocked SDK
type Cmd = { constructor: { name: string }; input: any };

const mockClient = (handler: (name: string, input: any) => any) => {
  const sent: { name: string; input: any }[] = [];
  return {
    sent,
    send: async (cmd: Cmd) => {
      const name = cmd.constructor.name;
      sent.push({ name, input: { ...cmd.input } });
      return handler(name, cmd.input);
    },
  };
};

const obj = (Key: string, Size = 10, ETag: string | undefined = '"e"') => ({
  Key,
  Size,
  ETag,
  LastModified: new Date(1_700_000_000_500),
});

describe("Engine impl: S3 adapter", () => {
  it("pages the listing without HEAD, strips the prefix, maps sizes and tokens", async () => {
    const pages = [
      {
        Contents: [obj("vault/a.md"), obj("vault/Folder/")],
        IsTruncated: true,
        NextContinuationToken: "t1",
      },
      {
        Contents: [{ ...obj("vault/b.md", 7), ETag: undefined }],
        IsTruncated: true,
        NextContinuationToken: "t2",
      },
      { Contents: [obj("vault/")], IsTruncated: false },
    ];
    let i = 0;
    const client = mockClient((name) => {
      assert.equal(name, "ListObjectsV2Command");
      return { $metadata: { httpStatusCode: 200 }, ...pages[i++] };
    });
    const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    const l = await store.list();
    assert.equal(client.sent.length, 3);
    assert.equal(client.sent[0].input.Prefix, "vault/");
    assert.equal(client.sent[1].input.ContinuationToken, "t1");
    assert.deepEqual(l.folderMarkers, ["Folder/"]);
    assert.deepEqual(
      l.files.map((f) => [
        f.key,
        f.token,
        f.storedSize,
        f.plainSize,
        f.lastModifiedMs,
      ]),
      [
        ["a.md", "e", 10, 10, 1_700_000_000_000],
        ["b.md", "size:7;lm:1700000000000", 7, 7, 1_700_000_000_000],
      ]
    );
  });

  it("aborts on a truncated page without token, a foreign key or a missing size", async () => {
    const bad = [
      { Contents: [obj("vault/a.md")], IsTruncated: true },
      { Contents: [obj("other/a.md")], IsTruncated: false },
      {
        Contents: [{ Key: "vault/a.md", LastModified: new Date() }],
        IsTruncated: false,
      },
    ];
    for (const page of bad) {
      const client = mockClient(() => ({
        $metadata: { httpStatusCode: 200 },
        ...page,
      }));
      const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
        client,
        cipher: stubCipher(),
      });
      await assert.rejects(
        store.list(),
        (e: any) => e.syncErrorKind === "listing"
      );
    }
  });

  it("decrypts names, skips raw junk, reports duplicates, aborts on a bad name", async () => {
    const client = mockClient(() => ({
      $metadata: { httpStatusCode: 200 },
      IsTruncated: false,
      Contents: [
        obj("E(a.md)", encryptedSize(5)),
        obj(".DS_Store"),
        obj("E(a.md)x"),
      ],
    }));
    const cipher = stubCipher();
    cipher._decryptName = async (n) =>
      n.startsWith("E(a.md)") ? "a.md" : "zzz";
    const store = new S3RemoteStore(cfg(""), "pw", "rclone-base64", {
      client,
      cipher,
    });
    const l = await store.list();
    assert.deepEqual(l.skippedRaw, [{ rawKey: ".DS_Store", reason: "junk" }]);
    assert.deepEqual(l.duplicates, [
      { key: "a.md", rawKeys: ["E(a.md)", "E(a.md)x"] },
    ]);
    assert.equal(l.files[0].plainSize, 5);

    const client2 = mockClient(() => ({
      $metadata: { httpStatusCode: 200 },
      IsTruncated: false,
      Contents: [obj("garbage")],
    }));
    const store2 = new S3RemoteStore(cfg(""), "pw", "rclone-base64", {
      client: client2,
      cipher: stubCipher(),
    });
    await assert.rejects(
      store2.list(),
      (e: any) => e.syncErrorKind === "crypto"
    );

    // A3: a name that unpads but is not valid UTF-8 (decoded with U+FFFD) is undecryptable.
    const cipher3 = stubCipher();
    cipher3._decryptName = async () => "bad\uFFFDname.md";
    const store3 = new S3RemoteStore(cfg(""), "pw", "rclone-base64", {
      client: client2,
      cipher: cipher3,
    });
    await assert.rejects(
      store3.list(),
      (e: any) => e.syncErrorKind === "crypto"
    );
  });

  it("writes one PutObject with MTime/CTime metadata on the listed raw key", async () => {
    const client = mockClient((name, input) => {
      if (name === "ListObjectsV2Command") {
        return {
          $metadata: { httpStatusCode: 200 },
          IsTruncated: false,
          Contents: [obj("vault/E(a.md)")],
        };
      }
      if (name === "PutObjectCommand") {
        return { ETag: '"new"' };
      }
      throw new Error(name);
    });
    const cipher = stubCipher();
    const store = new S3RemoteStore(cfg(), "pw", "rclone-base64", {
      client,
      cipher,
    });
    await store.list();
    const meta = await store.write("a.md", new Uint8Array([1, 2, 3]).buffer, {
      mtimeMs: 1702732800123,
      ctimeMs: 1702732800000,
      expect: { kind: "token", token: '"e"' },
    });
    const put = client.sent.find((s) => s.name === "PutObjectCommand")!;
    assert.equal(put.input.Key, "vault/E(a.md)");
    assert.deepEqual(put.input.Metadata, {
      MTime: "1702732800.123",
      CTime: "1702732800",
    });
    assert.deepEqual([...put.input.Body], [2, 3, 4]);
    assert.equal(put.input.ContentType, "application/octet-stream");
    assert.equal(put.input.IfMatch, undefined);
    assert.equal(put.input.IfNoneMatch, undefined);
    assert.equal(meta.token, "new");
    assert.equal(meta.plainSize, 3);
    await store.close();
    assert.equal(cipher.closed, true);
  });

  it('A9: a PUT without an ETag gives token "" and no HEAD; tokens are normalised', async () => {
    const client = mockClient((name) => {
      if (name === "PutObjectCommand") {
        return {};
      }
      throw new Error(name);
    });
    const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    const meta = await store.write("a.md", new Uint8Array([1]).buffer, {
      mtimeMs: 1,
      ctimeMs: 1,
      expect: { kind: "absent" },
    });
    assert.equal(meta.token, "");
    assert.deepEqual(
      client.sent.map((x) => x.name),
      ["PutObjectCommand"]
    );
    const weak = mockClient(() => ({
      $metadata: { httpStatusCode: 200 },
      IsTruncated: false,
      Contents: [obj("vault/a.md", 3, 'W/"ABC"')],
    }));
    const s2 = new S3RemoteStore(cfg(), "", "rclone-base64", {
      client: weak,
      cipher: stubCipher(),
    });
    assert.equal((await s2.list()).files[0].token, "abc");
  });

  it("A3: marker next to the prefix, check from the cipher, listed marker skipped", async () => {
    const stored: Record<string, any> = {};
    const client = mockClient((name, input) => {
      if (name === "GetObjectCommand") {
        if (stored[input.Key] === undefined) {
          const e: any = new Error("NoSuchKey");
          e.name = "NoSuchKey";
          e.$metadata = { httpStatusCode: 404 };
          throw e;
        }
        return {
          Body: { transformToByteArray: async () => stored[input.Key] },
        };
      }
      if (name === "PutObjectCommand") {
        stored[input.Key] = input.Body;
        return { ETag: '"m"' };
      }
      if (name === "ListObjectsV2Command") {
        return {
          $metadata: { httpStatusCode: 200 },
          IsTruncated: false,
          Contents: Object.keys(stored).map((k) => obj(k)),
        };
      }
      throw new Error(name);
    });
    const store = new S3RemoteStore(cfg(), "pw", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    assert.equal(await store.readMarker(), null);
    await store.writeMarker();
    assert.deepEqual(Object.keys(stored), ["vault.remotely-save.json"]);
    assert.deepEqual(await store.readMarker(), {
      format: 1,
      encryption: "rclone-base64",
      check: "E(remotely-save-check)",
    });
    const plain = new S3RemoteStore(cfg(""), "", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    assert.equal((await plain.expectedMarker()).check, "remotely-save-check");
    await plain.writeMarker();
    const l = await plain.list();
    assert.deepEqual(
      l.skippedRaw.map((x) => x.rawKey),
      [".remotely-save.json"]
    );
  });

  it("reads with IfMatch, decrypts, parses metadata; HEAD 404 is null", async () => {
    const client = mockClient((name, input) => {
      if (name === "GetObjectCommand") {
        return {
          ETag: '"e"',
          ContentLength: 2,
          LastModified: new Date(1_700_000_000_000),
          Metadata: { mtime: "1702732800" },
          Body: { transformToByteArray: async () => new Uint8Array([5, 6]) },
        };
      }
      if (name === "HeadObjectCommand") {
        const e: any = new Error("NotFound");
        e.name = "NotFound";
        e.$metadata = { httpStatusCode: 404 };
        throw e;
      }
      throw new Error(name);
    });
    const store = new S3RemoteStore(cfg(), "pw", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    const r = await store.read("a.md", { expectToken: "e" });
    assert.deepEqual([...new Uint8Array(r.bytes)], [4, 5]);
    assert.equal(r.meta.clientMtimeMs, 1702732800000);
    assert.equal(client.sent[0].input.IfMatch, '"e"');
    assert.equal(await store.head("zzz.md"), null);
    await assert.rejects(
      store.read("a.md", { expectToken: '"other"' }),
      (e: any) => e.syncErrorKind === "precondition"
    );
  });

  it("no versioning request (A2); describe() validates the configuration (A14)", async () => {
    const client = mockClient(() => {
      throw new Error("no request expected");
    });
    const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    assert.deepEqual(await store.capabilities(), {
      versioning: "unknown",
      conditionalWrites: false,
    });
    assert.equal(client.sent.length, 0);
    const ok = new S3RemoteStore(cfg("/vault"), "", "x", {
      client: mockClient(() => ({})),
      cipher: stubCipher(),
    });
    assert.equal(ok.describe().prefix, "vault/");
    const bad = new S3RemoteStore(
      { ...cfg(), s3AccessKeyID: "" },
      "",
      "rclone-base64",
      {
        client: mockClient(() => ({})),
        cipher: stubCipher(),
      }
    );
    assert.throws(() => bad.describe());
    const openssl = new S3RemoteStore(cfg(), "pw", "openssl-base64", {
      client: mockClient(() => ({})),
      cipher: stubCipher(),
    });
    assert.throws(() => openssl.describe(), /openssl/);
  });

  it("A11: a request without an answer times out as a network error", async () => {
    const client = {
      send: (_cmd: unknown, opts: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.abortSignal.addEventListener("abort", () =>
            reject(new Error("aborted"))
          );
        }),
    };
    const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    const t0 = Date.now();
    const realSetTimeout = globalThis.setTimeout;
    // Run the 60 s timer at once.
    (globalThis as any).setTimeout = (fn: () => void) => realSetTimeout(fn, 1);
    try {
      await assert.rejects(
        store.head("a.md"),
        (e: any) => e.syncErrorKind === "network" && /no answer/.test(e.message)
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.ok(Date.now() - t0 < 1000);
  });

  it("parses client mtimes in seconds and milliseconds", () => {
    assert.equal(parseClientMtime("1702732800.123"), 1702732800123);
    assert.equal(parseClientMtime("1702732800"), 1702732800000);
    assert.equal(parseClientMtime("1702732800123"), 1702732800123);
    assert.equal(parseClientMtime(undefined), undefined);
    assert.equal(parseClientMtime("0"), undefined);
  });
});
