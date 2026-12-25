import { strict as assert } from "assert";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { ObsHttpHandler } from "../src/obsHttpHandler";

const answer = (status: number, body: string): RequestUrlResponse =>
  ({
    status,
    headers: { "Content-Type": "application/xml", ETag: '"abc"' },
    arrayBuffer: new TextEncoder().encode(body).buffer,
  }) as unknown as RequestUrlResponse;

/** An S3 client as the plugin builds it, with `reply` in place of Obsidian's network call. */
const clientWith = (
  reply: (request: RequestUrlParam) => Promise<RequestUrlResponse>,
  proxy?: string
) => {
  const sent: RequestUrlParam[] = [];
  const client = new S3Client({
    region: "us-test-1",
    endpoint: "https://s3.example.com",
    forcePathStyle: true,
    credentials: { accessKeyId: "FAKE", secretAccessKey: "fake" },
    requestHandler: new ObsHttpHandler((request) => {
      sent.push(request);
      return reply(request);
    }, proxy),
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 2,
  });
  return { client, sent };
};

const LIST = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><KeyCount>1</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>notes/a &amp; b.md</Key><LastModified>2026-12-25T10:00:00.000Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>5</Size></Contents></ListBucketResult>`;

describe("S3 requests through Obsidian's requestUrl", () => {
  it("wait for the answer and give it to the S3 client", async () => {
    const { client, sent } = clientWith(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return answer(200, LIST);
    });
    const list = await client.send(
      new ListObjectsV2Command({ Bucket: "b", Prefix: "notes/a b" })
    );
    assert.equal(list.$metadata.httpStatusCode, 200);
    assert.equal(list.Contents?.[0].Key, "notes/a & b.md");
    assert.equal(list.Contents?.[0].Size, 5);
    assert.equal(
      sent[0].url,
      "https://s3.example.com/b/?list-type=2&prefix=notes%2Fa%20b"
    );
    assert.equal(sent[0].throw, false);
  });

  it("give back the bytes of a download", async () => {
    const { client } = clientWith(async () => answer(200, "hello"));
    const rsp = await client.send(
      new GetObjectCommand({ Bucket: "b", Key: "k" })
    );
    assert.equal(await rsp.Body?.transformToString(), "hello");
  });

  it("send an upload as plain bytes, with no added checksum and no forbidden header", async () => {
    const { client, sent } = clientWith(async () => answer(200, ""));
    await client.send(
      new PutObjectCommand({
        Bucket: "b",
        Key: "k",
        Body: new TextEncoder().encode("hello"),
        ContentType: "text/markdown; charset=utf-8",
        Metadata: { MTime: "1.5" },
      })
    );
    const { headers = {}, body, contentType } = sent[0];
    assert.ok(body instanceof ArrayBuffer);
    assert.equal(new TextDecoder().decode(body), "hello");
    assert.equal(contentType, "text/markdown; charset=utf-8");
    assert.equal(headers["x-amz-meta-mtime"], "1.5");
    const names = Object.keys(headers);
    assert.deepEqual(
      names.filter((n) =>
        /^(host|content-length|expect|content-encoding|transfer-encoding|x-amz-checksum-.*|x-amz-sdk-checksum-.*|x-amz-trailer|x-amz-decoded-content-length)$/.test(
          n
        )
      ),
      []
    );
  });

  it("keep the error name and status of the service", async () => {
    const { client } = clientWith(async () =>
      answer(
        404,
        `<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>gone</Message></Error>`
      )
    );
    await assert.rejects(
      client.send(new GetObjectCommand({ Bucket: "b", Key: "k" })),
      (e: any) => {
        assert.equal(e.name, "NoSuchKey");
        assert.equal(e.$metadata.httpStatusCode, 404);
        return true;
      }
    );
  });

  it("are repeated by the S3 client after a server error", async () => {
    let calls = 0;
    const { client } = clientWith(async () => {
      calls++;
      return calls === 1 ? answer(503, "") : answer(200, LIST);
    });
    const list = await client.send(new ListObjectsV2Command({ Bucket: "b" }));
    assert.equal(list.KeyCount, 1);
    assert.equal(calls, 2);
  });

  it("stop when the caller cancels", async () => {
    const { client } = clientWith(() => new Promise(() => {}));
    const cancel = new AbortController();
    const run = client.send(new GetObjectCommand({ Bucket: "b", Key: "k" }), {
      abortSignal: cancel.signal,
    });
    setTimeout(() => cancel.abort(), 10);
    await assert.rejects(run, { name: "AbortError" });
  });

  it("go to the reverse proxy, but stay signed for the service", async () => {
    const { client, sent } = clientWith(
      async () => answer(200, LIST),
      "proxy.example.org"
    );
    await client.send(new ListObjectsV2Command({ Bucket: "b" }));
    assert.equal(sent[0].url, "https://proxy.example.org/b/?list-type=2");
  });
});
