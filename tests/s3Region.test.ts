import { strict as assert } from "assert";

import { RegionField, regionFromEndpoint } from "../src/s3Region";

describe("S3 region", () => {
  it("is read from the endpoint of the known providers", () => {
    const cases: Record<string, string> = {
      // Backblaze B2
      "s3.eu-central-003.backblazeb2.com": "eu-central-003",
      "https://s3.us-west-004.backblazeb2.com": "us-west-004",
      "https://s3.us-east-005.backblazeb2.com/": "us-east-005",
      "  HTTPS://S3.EU-Central-003.BackblazeB2.com  ": "eu-central-003",
      // AWS
      "s3.amazonaws.com": "us-east-1",
      "s3.us-west-2.amazonaws.com": "us-west-2",
      "s3-us-west-2.amazonaws.com": "us-west-2",
      "s3.dualstack.ap-southeast-1.amazonaws.com": "ap-southeast-1",
      "s3-fips.us-gov-west-1.amazonaws.com": "us-gov-west-1",
      "s3.cn-north-1.amazonaws.com.cn": "cn-north-1",
      "my-eu-notes-1.s3.eu-west-3.amazonaws.com": "eu-west-3",
      // others that put a region of the same form in the host
      "s3.wasabisys.com": "us-east-1",
      "s3.eu-central-1.wasabisys.com": "eu-central-1",
      "us-east-1.linodeobjects.com": "us-east-1",
      "sos-ch-gva-2.exo.io": "ch-gva-2",
      "https://s3.eu-west-1.storage.example.com:9000/path": "eu-west-1",
      // and with regions of their own
      "0123456789abcdef.r2.cloudflarestorage.com": "auto",
      "0123456789abcdef.eu.r2.cloudflarestorage.com": "auto",
      "s3.fr-par.scw.cloud": "fr-par",
      "s3.gra.io.cloud.ovh.net": "gra",
      "s3.gra.perf.cloud.ovh.net": "gra",
      "https://cos.ap-guangzhou.myqcloud.com": "ap-guangzhou",
      "nyc3.digitaloceanspaces.com": "nyc3",
      "fsn1.your-objectstorage.com": "fsn1",
      "ewr1.vultrobjects.com": "ewr1",
      "gateway.storjshare.io": "global",
    };
    for (const [endpoint, region] of Object.entries(cases)) {
      assert.equal(regionFromEndpoint(endpoint), region, endpoint);
    }
  });

  it("is not guessed for anything else", () => {
    for (const endpoint of [
      "",
      "   ",
      "https://",
      "localhost:9000",
      "http://192.168.1.10:9000",
      "[::1]:9000",
      "minio.example.com",
      "https://minio.example.com/eu-central-003.x",
      "user:eu-west-1.x@minio.example.com",
      // not typed to the end yet: the last part may still grow
      "s3.eu-central-0",
      "s3.eu-central-003",
      "backblazeb2.com",
      "s3.backblazeb2.com",
      "cos.myqcloud.com",
      // no region, although it stands where others have it
      "cos.accelerate.myqcloud.com",
      "https://bucket-1250000000.cos.accelerate.myqcloud.com",
      "my-space.nyc3.cdn.digitaloceanspaces.com",
      "evil-backblazeb2.com",
    ]) {
      assert.equal(regionFromEndpoint(endpoint), "", endpoint);
    }
  });
});

describe("S3 region: filled in while the endpoint is entered", () => {
  /** What the region field shows after each new text in the endpoint field. */
  const enter = (field: RegionField, endpoints: string[]) =>
    endpoints.map((x) => field.endpointChanged(x));

  it("follows an endpoint that is pasted, typed or replaced", () => {
    const field = new RegionField("", "");
    assert.deepEqual(
      enter(field, [
        "s3.eu-central-003.backblazeb2.com",
        "s3.us-west-004.backblazeb2.com",
      ]),
      ["eu-central-003", "us-west-004"]
    );
    const text = "s3.eu-west-1.amazonaws.com";
    const typed = [...text].map((_, i) => text.slice(0, i + 1));
    assert.equal(enter(field, typed).pop(), "eu-west-1");
  });

  it("empties the region while the endpoint does not tell it", () => {
    const field = new RegionField("s3.eu-west-1.amazonaws.com", "eu-west-1");
    assert.deepEqual(
      enter(field, [
        "",
        "s3.",
        "192.168.1.10:9000",
        "s3.us-east-2.amazonaws.com",
      ]),
      ["", "", "", "us-east-2"]
    );
  });

  it("still follows after the settings are opened again", () => {
    const endpoint = "192.168.1.10:9000";
    const before = new RegionField("s3.eu-west-1.amazonaws.com", "eu-west-1");
    const again = new RegionField(endpoint, before.endpointChanged(endpoint));
    assert.equal(
      again.endpointChanged("s3.us-east-2.amazonaws.com"),
      "us-east-2"
    );
  });

  it("leaves a region alone that the user entered for this endpoint", () => {
    const text = "s3.eu-west-1.amazonaws.com";
    const field = new RegionField("", "");
    field.endpointChanged(text);
    field.regionChanged("my-region");
    // also while the endpoint is typed again
    const typed = [...text].map((_, i) => text.slice(0, i + 1));
    for (const region of enter(field, [`${text}/`, "", ...typed])) {
      assert.equal(region, "my-region");
    }
    // also one from an earlier time
    const saved = new RegionField("minio.example.com", "my-region");
    assert.equal(saved.endpointChanged("minio.example.com:9000"), "my-region");
  });

  it("takes the region of an endpoint that names another one", () => {
    const field = new RegionField("s3.eu-west-1.amazonaws.com", "my-region");
    assert.equal(
      field.endpointChanged("s3.us-east-2.amazonaws.com"),
      "us-east-2"
    );
    const minio = new RegionField("minio.example.com", "us-east-1");
    assert.equal(
      minio.endpointChanged("s3.eu-central-003.backblazeb2.com"),
      "eu-central-003"
    );
    // there and back
    minio.endpointChanged("minio.example.com");
    minio.regionChanged("us-east-1");
    assert.equal(
      minio.endpointChanged("s3.eu-central-003.backblazeb2.com"),
      "eu-central-003"
    );
  });

  it("starts again when the user empties the region, or enters the one of the endpoint", () => {
    const field = new RegionField("s3.eu-west-1.amazonaws.com", "my-region");
    field.regionChanged("");
    assert.equal(field.region, "");
    assert.equal(
      field.endpointChanged("s3.us-east-2.amazonaws.com"),
      "us-east-2"
    );
    field.regionChanged("x");
    field.regionChanged(" us-east-2 ");
    assert.equal(
      field.endpointChanged("s3.eu-west-3.amazonaws.com"),
      "eu-west-3"
    );
  });
});
