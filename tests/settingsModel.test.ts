import { strict as assert } from "assert";

import {
  applySettingsLink,
  buildSettingsLink,
  listChangedTransferableSettings,
  parseSettingsLink,
  parseSettingsLinkText,
} from "../src/importExport";
import {
  DEFAULT_SETTINGS,
  asHiddenFolderList,
  normalizeSettings,
  toEngineSettings,
} from "../src/settingsModel";

/**
 * A settings object as an older version (with several remote services and
 * PRO options) could have written it. Every value is made up.
 */
const makeLegacySettings = () => ({
  s3: {
    s3Endpoint: "s3.example.invalid",
    s3Region: "fake-region-1",
    s3AccessKeyID: "FAKEACCESSKEYID",
    s3SecretAccessKey: "fake-secret-access-key",
    s3BucketName: "fake-bucket",
    partsConcurrency: 7,
    forcePathStyle: true,
    remotePrefix: "fake/",
    useAccurateMTime: true,
    someFutureS3Option: "kept",
  },
  webdav: {
    address: "https://webdav.example.invalid",
    username: "fake-user",
    password: "fake-webdav-password",
    authType: "basic",
    depth: "auto_unknown",
  },
  dropbox: { accessToken: "fake-dropbox-token", refreshToken: "fake" },
  onedrive: { accessToken: "fake-onedrive-token" },
  webdis: { address: "http://webdis.example.invalid" },
  googledrive: { refreshToken: "fake-google-token" },
  box: { refreshToken: "fake-box-token" },
  pro: { refreshToken: "", enabledProFeatures: [], email: "" },
  syncBookmarks: true,
  syncUnderscoreItems: true,
  onlyAllowPaths: ["^Notes/"],
  agreeToUseSyncV3: true,
  profiler: { enable: true },
  howToCleanEmptyFolder: "skip",
  password: "fake-encryption-password",
  serviceType: "webdav",
  conflictAction: "smart_conflict",
  syncDirection: "incremental_push_and_delete_only",
  protectModifyPercentage: 250,
  ignorePaths: ["^private/", 42, null],
  concurrency: "many",
  vaultRandomID: "fake-vault-id",
  someUnknownKey: { nested: true },
});

describe("Settings model: normalizeSettings", () => {
  it("returns the defaults for empty or broken input", () => {
    for (const raw of [undefined, null, 3, "x", [], {}]) {
      const res = normalizeSettings(raw);
      assert.equal(res.serviceType, "s3");
      assert.equal(res.syncDirection, "bidirectional");
      assert.equal(res.conflictAction, "keep_newer");
      assert.equal(res.password, "");
      assert.equal(res.encryptionMethod, "rclone-base64");
      assert.deepEqual(res.s3, DEFAULT_SETTINGS.s3);
      assert.deepEqual(res.ignorePaths, []);
    }
  });

  it("tolerates legacy settings and normalises the known keys", () => {
    const raw = makeLegacySettings();
    const res = normalizeSettings(raw) as any;

    assert.equal(res.serviceType, "s3");
    assert.equal(res.conflictAction, "keep_newer");
    assert.equal(res.syncDirection, "push");
    assert.equal(res.protectModifyPercentage, 100);
    assert.equal(res.concurrency, 5);
    assert.deepEqual(res.ignorePaths, ["^private/"]);
    // the stored method is ignored: RClone Crypt is the only method
    assert.equal(res.encryptionMethod, "rclone-base64");

    assert.equal(res.s3.s3Endpoint, "s3.example.invalid");
    assert.equal(res.s3.s3SecretAccessKey, "fake-secret-access-key");
    assert.equal(res.s3.forcePathStyle, true);
    assert.equal(res.s3.remotePrefix, "fake/");
    assert.equal(res.s3.someFutureS3Option, "kept");
    // dropped S3 keys are tolerated, kept as they were, and get no default
    assert.equal(res.s3.partsConcurrency, 7);
    assert.equal(res.s3.useAccurateMTime, true);
    assert.equal("generateFolderObject" in res.s3, false);
  });

  it("always returns rclone-base64 as the encryption method", () => {
    const cases: unknown[] = [
      // missing, with a password
      { password: "pw" },
      { password: "pw", encryptionMethod: "unknown" },
      { password: "pw", encryptionMethod: "openssl-base64" },
      // OpenSSL without a password
      { encryptionMethod: "openssl-base64" },
    ];
    for (const raw of cases) {
      assert.equal(normalizeSettings(raw).encryptionMethod, "rclone-base64");
    }
  });

  it("keeps dropped keys as they are and gives them no default (DESIGN.md 14.3)", () => {
    const res = normalizeSettings(makeLegacySettings()) as any;
    assert.equal(res.syncBookmarks, true);
    assert.deepEqual(res.onlyAllowPaths, ["^Notes/"]);
    assert.deepEqual(res.profiler, { enable: true });
    const fresh = normalizeSettings({}) as any;
    for (const k of [
      "syncBookmarks",
      "syncUnderscoreItems",
      "onlyAllowPaths",
      "agreeToUseSyncV3",
      "profiler",
      "howToCleanEmptyFolder",
      "pro",
    ]) {
      assert.equal(k in fresh, false, k);
    }
  });

  it("applies the new defaults and clamps (DESIGN.md 14.1)", () => {
    const d = normalizeSettings({});
    assert.equal(d.protectModifyPercentage, 10);
    assert.equal(d.concurrency, 5);
    assert.equal(d.syncConfigDir, false);
    assert.equal(normalizeSettings({ concurrency: 99 }).concurrency, 20);
    assert.equal(normalizeSettings({ concurrency: 0 }).concurrency, 1);
    assert.equal(normalizeSettings({ concurrency: "x" }).concurrency, 5);
    assert.equal(
      normalizeSettings({ protectModifyPercentage: -5 })
        .protectModifyPercentage,
      0
    );
    assert.equal(
      normalizeSettings({ protectModifyPercentage: "x" })
        .protectModifyPercentage,
      10
    );
  });

  it("gives the engine its nine settings", () => {
    const e = toEngineSettings(
      normalizeSettings({
        syncDirection: "incremental_pull_only",
        ignorePaths: ["^a/", "  "],
        skipSizeLargerThan: 0,
      })
    );
    assert.deepEqual(e, {
      syncDirection: "pull",
      syncConfigDir: false,
      conflictAction: "keep_newer",
      concurrency: 5,
      protectModifyPercentage: 10,
      ignorePaths: ["^a/"],
      syncHiddenFolders: [],
      skipSizeLargerThan: -1,
      deleteToWhere: "system",
    });
  });

  it("keeps unknown and removed-service keys untouched", () => {
    const raw = makeLegacySettings();
    const res = normalizeSettings(raw) as any;
    assert.deepEqual(res.webdav, raw.webdav);
    assert.deepEqual(res.dropbox, raw.dropbox);
    assert.deepEqual(res.googledrive, raw.googledrive);
    assert.deepEqual(res.pro, raw.pro);
    assert.deepEqual(res.someUnknownKey, { nested: true });
    assert.equal(res.vaultRandomID, "fake-vault-id");
  });

  it("does not modify its input", () => {
    const raw = makeLegacySettings();
    const copy = JSON.parse(JSON.stringify(raw));
    normalizeSettings(raw);
    assert.deepEqual(raw, copy);
  });

  it("maps every sync direction to one of the three modes (M8)", () => {
    const cases: [unknown, string][] = [
      ["bidirectional", "bidirectional"],
      ["pull", "pull"],
      ["push", "push"],
      ["incremental_pull_only", "pull"],
      ["incremental_push_only", "push"],
      ["incremental_pull_and_delete_only", "pull"],
      ["incremental_push_and_delete_only", "push"],
      ["something_else", "bidirectional"],
      [undefined, "bidirectional"],
      [1, "bidirectional"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(
        normalizeSettings({ syncDirection: input }).syncDirection,
        expected,
        `syncDirection=${String(input)}`
      );
    }
  });

  it("keeps the two supported conflict actions", () => {
    assert.equal(
      normalizeSettings({ conflictAction: "keep_larger" }).conflictAction,
      "keep_larger"
    );
    assert.equal(
      normalizeSettings({ conflictAction: "smart_conflict" }).conflictAction,
      "keep_newer"
    );
  });

  it("is stable: normalising twice changes nothing", () => {
    const once = normalizeSettings(makeLegacySettings());
    assert.deepEqual(normalizeSettings(once), once);
  });
});

describe("Settings model: settings links", () => {
  const source = () =>
    normalizeSettings({
      s3: {
        s3Endpoint: "s3.example.invalid",
        s3Region: "fake-region-1",
        s3AccessKeyID: "FAKEACCESSKEYID",
        s3SecretAccessKey: "fake/secret+key=with%odd&chars",
        s3BucketName: "fake-bucket",
        remotePrefix: "vault/",
      },
      password: "fake pass wörd + % & = ?",
      encryptionMethod: "rclone-base64",
      protectModifyPercentage: 10,
      ignorePaths: ["^\\.obsidian/plugins/remotely-save/"],
      syncHiddenFolders: [".smart-env"],
      syncConfigDir: true,
      currLogLevel: "debug",
    });

  it("round-trips through the link text", () => {
    const from = source();
    const link = buildSettingsLink(from, "Source Vault / ü");
    assert.ok(link.startsWith("obsidian://remotely-save?func=settings&v=2&"));
    assert.ok(!link.includes("vault="), "must not carry Obsidian's vault=");

    const parsed = parseSettingsLinkText(`  ${link}\n`);
    assert.equal(parsed.status, "ok");
    if (parsed.status !== "ok") return;
    assert.equal(parsed.result.fromVault, "Source Vault / ü");

    const target = normalizeSettings({
      syncDirection: "pull",
      currLogLevel: "info",
    });
    const res = applySettingsLink(target, parsed.result);
    assert.deepEqual(res.s3, from.s3);
    assert.equal(res.password, from.password);
    assert.equal(res.protectModifyPercentage, 10);
    assert.deepEqual(res.ignorePaths, from.ignorePaths);
    assert.deepEqual(res.syncHiddenFolders, [".smart-env"]);
    assert.equal(res.syncConfigDir, true);
    // missing from the link = default on the exporting device
    assert.equal(res.syncDirection, "bidirectional");
    // not transferable: stays as it was on this device
    assert.equal(res.currLogLevel, "info");
  });

  it("decodes the link parameters as Obsidian passes them", () => {
    const link = buildSettingsLink(source(), "v");
    const params = Object.fromEntries(
      new URLSearchParams(link.slice(link.indexOf("?") + 1))
    );
    const parsed = parseSettingsLink(params);
    assert.equal(parsed.status, "ok");
  });

  it("keeps the QR payload small", () => {
    const link = buildSettingsLink(source(), "an example vault");
    // version 19 at error correction L holds 792 bytes
    assert.ok(link.length < 700, `link is ${link.length} characters`);
  });

  it("accepts links from older versions, from any vault", () => {
    const data = encodeURIComponent(
      JSON.stringify({ s3: { s3BucketName: "old-bucket" } })
    );
    const link = `obsidian://remotely-save?func=settings&version=0.5.25&vault=Other%20Vault&data=${data}`;
    const parsed = parseSettingsLinkText(link);
    assert.equal(parsed.status, "ok");
    if (parsed.status !== "ok") return;
    assert.equal(parsed.result.version, 1);
    assert.equal(parsed.result.fromVault, "Other Vault");

    const target = source();
    const res = applySettingsLink(target, parsed.result);
    assert.equal(res.s3.s3BucketName, "old-bucket");
    // old links were partial: what they do not mention is left alone
    assert.equal(res.s3.s3Endpoint, target.s3.s3Endpoint);
    assert.equal(res.password, target.password);
    assert.deepEqual(listChangedTransferableSettings(target, res), [
      "s3.s3BucketName",
    ]);
  });

  it("ignores non-transferable keys in a link", () => {
    const data = encodeURIComponent(
      JSON.stringify({ serviceType: "dropbox", vaultRandomID: "x", pro: {} })
    );
    const parsed = parseSettingsLink({ func: "settings", data });
    assert.equal(parsed.status, "error"); // not decoded: Obsidian decodes, we do not
    const parsed2 = parseSettingsLink({
      func: "settings",
      data: decodeURIComponent(data),
    });
    assert.equal(parsed2.status, "ok");
    if (parsed2.status !== "ok") return;
    const target = source();
    const res = applySettingsLink(target, parsed2.result) as any;
    assert.equal(res.serviceType, "s3");
    assert.equal(res.vaultRandomID, undefined);
    assert.equal(res.pro, undefined);
  });

  it("rejects other links and damaged payloads", () => {
    assert.equal(parseSettingsLinkText("https://example.com").status, "error");
    assert.equal(
      parseSettingsLinkText("obsidian://remotely-save?func=settings&v=2&d=@@@")
        .status,
      "error"
    );
    assert.equal(parseSettingsLink({ func: "other" }).status, "error");
    assert.equal(parseSettingsLink({ func: "settings" }).status, "error");
  });
});

describe("Settings model: syncHiddenFolders", () => {
  it("keeps only top-level names that start with a dot", () => {
    assert.deepEqual(
      asHiddenFolderList([
        " .smart-env/ ",
        ".smart-env",
        "notes",
        ".a/b",
        ".",
        "..",
        3,
        ".trash",
      ]),
      [".smart-env", ".trash"]
    );
  });
  it("defaults to none and reaches the engine settings", () => {
    assert.deepEqual(normalizeSettings({}).syncHiddenFolders, []);
    assert.deepEqual(
      toEngineSettings(normalizeSettings({ syncHiddenFolders: [".smart-env"] }))
        .syncHiddenFolders,
      [".smart-env"]
    );
  });
});
