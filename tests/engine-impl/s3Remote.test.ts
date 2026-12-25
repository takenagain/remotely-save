import { Cipher, encryptedSize } from "@fyears/rclone-crypt";
import { strict as assert } from "assert";
import { randomBytes } from "crypto";
import type { S3Config } from "../../src/baseTypes";
import {
  parseClientMtime,
  type S3RemoteCipher,
  S3RemoteStore,
} from "../../src/sync/adapters/s3Remote";

const cfg = (prefix = "vault/"): S3Config => ({
  s3Endpoint: "s3.example.invalid",
  s3Region: "r",
  s3AccessKeyID: "AKFAKE",
  s3SecretAccessKey: "fake",
  s3BucketName: "bucket",
  remotePrefix: prefix,
});

/** Takes over a buffer as the real cipher does: the caller's copy is empty afterwards. */
const takeOver = (c: ArrayBuffer) =>
  new Uint8Array(structuredClone(c, { transfer: [c] }));

/** Reversible fake cipher: names wrapped in E(), content bytes + 1. */
const stubCipher = (): S3RemoteCipher & { closed: boolean } => ({
  closed: false,
  _encryptName: async (n) => `E(${n})`,
  _decryptName: async (n) => {
    if (!n.startsWith("E(") || !n.endsWith(")")) {
      throw new Error("bad name");
    }
    return n.slice(2, -1);
  },
  _encryptContent: async (c) => takeOver(c).map((x) => x + 1).buffer,
  _decryptContent: async (c) => takeOver(c).map((x) => x - 1).buffer,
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

  it("counts the files while it lists", async () => {
    let i = 0;
    const client = mockClient(() => ({
      $metadata: { httpStatusCode: 200 },
      Contents: [obj(`vault/E(a${i})`), obj(`vault/E(b${i})`)],
      IsTruncated: ++i < 3,
      NextContinuationToken: `t${i}`,
    }));
    const store = new S3RemoteStore(cfg(), "pw", "rclone-base64", {
      client,
      cipher: stubCipher(),
    });
    const seen: number[] = [];
    await store.list(undefined, (n) => seen.push(n));
    assert.deepEqual([...new Set(seen)], [2, 4, 6]);
  });

  describe("findExisting (A19)", () => {
    const pages = (last: object = {}) => {
      let i = 0;
      return mockClient((name) => {
        assert.equal(name, "ListObjectsV2Command");
        return {
          $metadata: { httpStatusCode: 200 },
          ...[
            {
              Contents: [obj("vault/E(a.md)"), obj("vault/E(new.md)")],
              IsTruncated: true,
              NextContinuationToken: "t1",
            },
            { Contents: [obj("vault/E(b.md)")], IsTruncated: false, ...last },
          ][i++],
        };
      });
    };
    const make = (client: ReturnType<typeof mockClient>) =>
      new S3RemoteStore(cfg(), "pw", "rclone-base64", {
        client,
        cipher: stubCipher(),
      });

    it("tells which files are there, from one listing", async () => {
      const client = pages();
      const seen: number[] = [];
      const found = await make(client).findExisting(
        ["a.md", "b.md", "gone.md", "gone too.md"],
        { onProgress: (n) => seen.push(n) }
      );
      assert.deepEqual([...found].sort(), ["a.md", "b.md"]);
      assert.equal(client.sent.length, 2);
      assert.equal(client.sent[1].input.ContinuationToken, "t1");
      assert.deepEqual(seen, [2, 3]);
    });

    it("an incomplete listing is an error, not a missing file", async () => {
      await assert.rejects(
        make(pages({ IsTruncated: true })).findExisting(["b.md"]),
        (e: any) => e.syncErrorKind === "listing"
      );
      await assert.rejects(
        make(
          mockClient(() => ({ $metadata: { httpStatusCode: 200 } }))
        ).findExisting(["b.md"]),
        (e: any) => e.syncErrorKind === "listing"
      );
    });

    it("leaves what the first listing told about the files alone", async () => {
      let etag = '"first"';
      const client = mockClient((name) =>
        name === "GetObjectCommand"
          ? { Body: new Uint8Array([2]), ETag: '"first"' }
          : {
              $metadata: { httpStatusCode: 200 },
              Contents: [obj("vault/E(a.md)", 33, etag)],
              IsTruncated: false,
            }
      );
      const store = make(client);
      await store.list();
      etag = '"second"';
      await store.findExisting(["a.md"]);
      await store.read("a.md", { expectToken: "first" });
      assert.equal(
        client.sent[client.sent.length - 1].input.IfMatch,
        '"first"'
      );
    });

    it("stops with the run", async () => {
      const stop = new AbortController();
      stop.abort();
      await assert.rejects(
        make(pages()).findExisting(["a.md"], { signal: stop.signal }),
        (e: any) => e.syncErrorKind === "cancelled"
      );
    });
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

  it("does not read an answer that is no bucket list as an empty bucket", async () => {
    // The SDK gives an empty object for a 200 answer without a body or with another XML document.
    const answers: [object, boolean][] = [
      [{}, false],
      [{ Name: "bucket", KeyCount: 0, IsTruncated: false }, true],
      [{ IsTruncated: false }, true],
      [{ Name: "bucket" }, true],
    ];
    for (const [page, isList] of answers) {
      const store = new S3RemoteStore(cfg(), "", "rclone-base64", {
        client: mockClient(() => ({
          $metadata: { httpStatusCode: 200 },
          ...page,
        })),
        cipher: stubCipher(),
      });
      if (isList) {
        assert.deepEqual((await store.list()).files, []);
      } else {
        await assert.rejects(
          store.list(),
          (e: any) => e.syncErrorKind === "listing"
        );
      }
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

  describe("large objects", () => {
    const MIB = 1024 * 1024;
    const library = new Cipher("base64");
    const realCipher: S3RemoteCipher = {
      ...stubCipher(),
      _decryptContent: async (c) =>
        (await library.decryptData(takeOver(c))).buffer as ArrayBuffer,
    };
    const etag = '"e"';

    /** A bucket with one object that answers range requests as S3 does. */
    const bucketWith = (
      stored: Uint8Array,
      change: (rsp: any, start: number) => any = (rsp) => rsp
    ) =>
      mockClient((name, input) => {
        assert.equal(name, "GetObjectCommand");
        const range = /^bytes=(\d+)-(\d+)$/.exec(input.Range ?? "");
        const start = Number(range?.[1] ?? 0);
        const end = Math.min(
          Number(range?.[2] ?? Number.POSITIVE_INFINITY) + 1,
          stored.byteLength
        );
        const body = stored.slice(start, end);
        return change(
          {
            ETag: etag,
            ContentLength: body.byteLength,
            ContentRange:
              range === null
                ? undefined
                : `bytes ${start}-${end - 1}/${stored.byteLength}`,
            LastModified: new Date(1_700_000_000_000),
            Metadata: { mtime: "1702732800" },
            Body: { transformToByteArray: async () => body },
          },
          start
        );
      });

    const storeOn = (client: ReturnType<typeof mockClient>, password = "pw") =>
      new S3RemoteStore(cfg(), password, "rclone-base64", {
        client,
        cipher: realCipher,
      });

    const collect = async (parts: AsyncIterable<ArrayBuffer>) => {
      const got: Buffer[] = [];
      for await (const p of parts) {
        got.push(Buffer.from(p));
      }
      return got;
    };

    for (const [what, size, count] of [
      ["one byte over a part", 8 * MIB + 1, 2],
      ["exactly two parts", 16 * MIB, 2],
      ["a part and some blocks", 8 * MIB + 200_000, 2],
      ["less than a part", 70_000, 1],
    ] as const) {
      it(`come in parts of 8 MiB, decrypted: ${what}`, async () => {
        const plain = randomBytes(size);
        // The largest nonce: counting on from it must carry over every byte.
        const stored = await library.encryptData(
          plain,
          new Uint8Array(24).fill(255)
        );
        const client = bucketWith(stored);
        const r = await storeOn(client).readParts!("a.pdf", {
          expectToken: "e",
        });
        assert.equal(r.meta.storedSize, stored.byteLength);
        assert.equal(r.meta.plainSize, size);
        assert.equal(r.meta.token, "e");
        assert.equal(r.meta.clientMtimeMs, 1702732800000);
        const parts = await collect(r.parts);
        assert.equal(parts.length, count);
        assert.ok(parts.every((p) => p.byteLength <= 8 * MIB));
        assert.ok(Buffer.concat(parts).equals(plain));
        assert.ok(client.sent.every((c) => c.input.IfMatch === etag));
      });
    }

    it("come in parts without encryption too", async () => {
      const plain = randomBytes(20 * MIB);
      const client = bucketWith(plain);
      const r = await storeOn(client, "").readParts!("a.pdf");
      const parts = await collect(r.parts);
      assert.deepEqual(
        parts.map((p) => p.byteLength / MIB),
        [8, 8, 4]
      );
      assert.ok(Buffer.concat(parts).equals(plain));
      assert.equal(client.sent[2].input.IfMatch, etag, "one version only");
    });

    for (const [what, answer] of [
      [
        "ignores the range",
        (rsp: any, stored: Uint8Array) => ({
          ...rsp,
          ContentLength: stored.byteLength,
          ContentRange: undefined,
          Body: { transformToByteArray: async () => stored.slice() },
        }),
      ],
      [
        "does not tell which part it sends",
        (rsp: any) => ({ ...rsp, ContentRange: undefined }),
      ],
    ] as const) {
      it(`a server that ${what} is asked for whole files from then on`, async () => {
        const plain = randomBytes(20 * MIB);
        const stored = await library.encryptData(plain, undefined);
        const client = bucketWith(stored, (rsp) => answer(rsp, stored));
        const store = storeOn(client);
        const r = await store.readParts!("a.pdf");
        assert.ok(Buffer.concat(await collect(r.parts)).equals(plain));
        assert.equal(r.meta.storedSize, stored.byteLength);
        assert.equal(r.meta.plainSize, plain.byteLength);
        assert.equal(client.sent.length, 2);
        assert.equal(client.sent[1].input.Range, undefined);
        assert.equal(client.sent[1].input.IfMatch, etag, "the same version");
        assert.equal(store.readParts, undefined);
      });
    }

    it("an object that changes between two parts is a remote change", async () => {
      const client = bucketWith(
        await library.encryptData(randomBytes(9 * MIB), undefined),
        (rsp, start) => {
          if (start > 0) {
            const e: any = new Error("PreconditionFailed");
            e.$metadata = { httpStatusCode: 412 };
            throw e;
          }
          return rsp;
        }
      );
      const r = await storeOn(client).readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "precondition"
      );
    });

    it("a part of another version is refused by a server without If-Match too", async () => {
      const client = bucketWith(randomBytes(9 * MIB), (rsp, start) =>
        start === 0 ? rsp : { ...rsp, ETag: '"other"' }
      );
      const r = await storeOn(client, "").readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "precondition"
      );
    });

    it("the whole object in place of a later part is an error, not content", async () => {
      const plain = randomBytes(20 * MIB);
      const client = bucketWith(plain, (rsp, start) =>
        start === 0
          ? rsp
          : {
              ...rsp,
              ContentLength: plain.byteLength,
              ContentRange: undefined,
              Body: { transformToByteArray: async () => plain.slice() },
            }
      );
      const r = await storeOn(client, "").readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "network"
      );
    });

    it("an incomplete part is an error, not a shorter file", async () => {
      const client = bucketWith(randomBytes(9 * MIB), (rsp, start) =>
        start === 0
          ? rsp
          : {
              ...rsp,
              Body: { transformToByteArray: async () => new Uint8Array(5) },
            }
      );
      const r = await storeOn(client, "").readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "network"
      );
    });

    it("another part than the requested one is an error, not content", async () => {
      const client = bucketWith(randomBytes(24 * MIB), (rsp, start) =>
        start === 0
          ? rsp
          : {
              ...rsp,
              ContentRange: `bytes 0-${8 * MIB - 1}/${24 * MIB}`,
            }
      );
      const r = await storeOn(client, "").readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "network"
      );
    });

    /** Damages the byte `at` in the first `times` answers that start at or after `from`. */
    const damaged = (from: number, times: number, at = 5000) => {
      let left = times;
      return (rsp: any, start: number) => {
        if (start < from || left === 0) {
          return rsp;
        }
        left--;
        return {
          ...rsp,
          Body: {
            transformToByteArray: async () => {
              const body = await rsp.Body.transformToByteArray();
              body[at] ^= 1;
              return body;
            },
          },
        };
      };
    };

    for (const [what, from, at] of [
      ["the first part", 0, 5000],
      ["the header of the file", 0, 10],
      ["a later part", 1, 5000],
    ] as const) {
      it(`a part that does not decrypt is read once more: ${what}`, async () => {
        const plain = randomBytes(20 * MIB);
        const stored = await library.encryptData(plain, undefined);
        const client = bucketWith(stored, damaged(from, 1, at));
        const r = await storeOn(client).readParts!("a.pdf");
        assert.ok(Buffer.concat(await collect(r.parts)).equals(plain));
        assert.equal(client.sent.length, 4, "three parts and one repeated");
      });
    }

    it("a part that never decrypts is a crypto error after the second try", async () => {
      const stored = await library.encryptData(
        randomBytes(20 * MIB),
        undefined
      );
      const client = bucketWith(stored, damaged(1, Number.POSITIVE_INFINITY));
      const r = await storeOn(client).readParts!("a.pdf");
      await assert.rejects(
        collect(r.parts),
        (e: any) => e.syncErrorKind === "crypto"
      );
      assert.equal(client.sent.length, 3);
    });

    /** An answer as the SDK gives it: a web stream with a method that copies the content. */
    const streamed = (...chunks: Uint8Array[]) => ({
      ETag: etag,
      LastModified: new Date(1_700_000_000_000),
      Body: Object.assign(
        new ReadableStream({
          start(controller) {
            chunks.forEach((c) => controller.enqueue(c));
            controller.close();
          },
        }),
        {
          transformToByteArray: async () => {
            throw new Error("this would copy the content");
          },
        }
      ),
    });

    it("a whole file that arrives incomplete is an error, not a shorter file", async () => {
      const client = bucketWith(randomBytes(70_000), (rsp) => ({
        ...rsp,
        Body: { transformToByteArray: async () => new Uint8Array(65_536) },
      }));
      await assert.rejects(
        storeOn(client, "").read("a.pdf"),
        (e: any) => e.syncErrorKind === "network"
      );
    });

    it("the size of a compressed answer is not the size of the file", async () => {
      const client = bucketWith(randomBytes(70_000), (rsp) => ({
        ...rsp,
        ContentEncoding: "gzip",
        ContentLength: 5,
      }));
      const { bytes } = await storeOn(client, "").read("a.pdf");
      assert.equal(bytes.byteLength, 70_000);
    });

    it("content that arrives as one buffer is not copied", async () => {
      const content = new Uint8Array(70_000).fill(7);
      const client = mockClient(() => streamed(content));
      const r = await storeOn(client, "").read("a.pdf");
      assert.equal(r.bytes, content.buffer);
    });

    it("content that arrives in chunks is joined", async () => {
      const content = randomBytes(70_000);
      const client = mockClient(() =>
        streamed(content.subarray(0, 100), content.subarray(100))
      );
      const r = await storeOn(client, "").read("a.pdf");
      assert.ok(Buffer.from(r.bytes).equals(content));
    });

    it("a whole file that does not decrypt is read once more", async () => {
      const plain = randomBytes(70_000);
      const stored = await library.encryptData(plain, undefined);
      let answers = 0;
      const client = mockClient(() => {
        const body = stored.slice();
        if (answers++ === 0) {
          body[5000] ^= 1;
        }
        return {
          ETag: etag,
          LastModified: new Date(1_700_000_000_000),
          Body: { transformToByteArray: async () => body },
        };
      });
      const r = await storeOn(client).read("a.pdf");
      assert.ok(Buffer.from(r.bytes).equals(plain));
      assert.equal(client.sent.length, 2);
    });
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
