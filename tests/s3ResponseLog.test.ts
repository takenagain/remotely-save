import { strict as assert } from "assert";
import { s3ErrorLogLevel } from "../src/s3ResponseLog";

describe("S3 error response log level", () => {
  it("expected misses are debug: 404 on GET and HEAD, 412 on a conditional GET", () => {
    // GET of the encryption marker of a new remote; HEAD absence checks before uploads
    // and deletions; If-Match on a download whose object changed since the listing.
    assert.equal(s3ErrorLogLevel("GET", 404), "debug");
    assert.equal(s3ErrorLogLevel("HEAD", 404), "debug");
    assert.equal(s3ErrorLogLevel("head", 404), "debug");
    assert.equal(s3ErrorLogLevel("GET", 412), "debug");
  });

  it("everything else stays an error", () => {
    assert.equal(s3ErrorLogLevel("PUT", 404), "error");
    assert.equal(s3ErrorLogLevel("DELETE", 404), "error");
    assert.equal(s3ErrorLogLevel("GET", 403), "error");
    assert.equal(s3ErrorLogLevel("HEAD", 403), "error");
    assert.equal(s3ErrorLogLevel("GET", 500), "error");
    assert.equal(s3ErrorLogLevel("PUT", 412), "error");
  });
});
