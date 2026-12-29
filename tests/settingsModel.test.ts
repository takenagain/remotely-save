import { strict as assert } from "assert";

import {
  DEFAULTS_BEFORE_0_8,
  DEFAULT_SETTINGS,
  asHiddenFolderList,
  hasRemote,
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
      assert.deepEqual(normalizeSettings(raw), DEFAULT_SETTINGS);
    }
  });

  it("a new device syncs the config folder, deletes to .trash and syncs after start-up", () => {
    const d = normalizeSettings(null);
    assert.equal(d.syncConfigDir, true);
    assert.equal(d.deleteToWhere, "obsidian");
    assert.equal(d.initRunAfterMilliseconds, 10000);
    assert.deepEqual(d.ignorePaths, ["^\\.smart-env/multi/"]);
    assert.deepEqual(d.syncHiddenFolders, [".smart-env"]);
    assert.equal(d.syncDirection, "bidirectional");
  });

  it("an update changes nothing: what older settings lack keeps its older default", () => {
    const old = normalizeSettings({ s3: { s3BucketName: "fake-bucket" } });
    assert.equal(old.syncConfigDir, false);
    assert.equal(old.deleteToWhere, "system");
    assert.equal(old.initRunAfterMilliseconds, -1);
    assert.deepEqual(old.ignorePaths, []);
    assert.deepEqual(old.syncHiddenFolders, []);
  });

  it("what is switched off stays off", () => {
    const off = {
      syncConfigDir: false,
      deleteToWhere: "system",
      initRunAfterMilliseconds: -1,
      ignorePaths: [],
      syncHiddenFolders: [],
    };
    const res = normalizeSettings({ ...DEFAULT_SETTINGS, ...off }) as any;
    for (const [key, value] of Object.entries(off)) {
      assert.deepEqual(res[key], value, key);
    }
  });

  it("the defaults are not shared: changing the settings does not change them", () => {
    const res = normalizeSettings(null);
    res.ignorePaths!.push("x");
    res.syncHiddenFolders!.push(".x");
    res.s3.s3Endpoint = "x";
    assert.deepEqual(DEFAULT_SETTINGS.ignorePaths, ["^\\.smart-env/multi/"]);
    assert.deepEqual(DEFAULT_SETTINGS.syncHiddenFolders, [".smart-env"]);
    assert.equal(DEFAULT_SETTINGS.s3.s3Endpoint, "");
    assert.deepEqual(DEFAULTS_BEFORE_0_8.ignorePaths, []);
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

  it("applies the defaults and clamps (DESIGN.md 14.1)", () => {
    const d = normalizeSettings({});
    assert.equal(d.protectModifyPercentage, 10);
    assert.equal(d.concurrency, 5);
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
    assert.deepEqual(toEngineSettings(normalizeSettings(null)), {
      ...e,
      syncDirection: "bidirectional",
      syncConfigDir: true,
      ignorePaths: ["^\\.smart-env/multi/"],
      syncHiddenFolders: [".smart-env"],
      deleteToWhere: "obsidian",
    });
  });

  it("knows whether a remote is set up at all", () => {
    const s3 = {
      s3Endpoint: "s3.example.invalid",
      s3BucketName: "b",
      s3KeySecretName: "my-key",
    };
    assert.equal(hasRemote(normalizeSettings({ s3 })), true);
    for (const missing of Object.keys(s3)) {
      for (const value of ["", "  "]) {
        const incomplete = { s3: { ...s3, [missing]: value } };
        assert.equal(hasRemote(normalizeSettings(incomplete)), false, missing);
      }
    }
    assert.equal(hasRemote(normalizeSettings(null)), false);
    // a key in an older form, which could not be moved into the keychain yet
    const { s3KeySecretName, ...noKey } = s3;
    for (const old of ["s3AccessKeyID", "s3AccessKeyIDSecretName"]) {
      const settings = normalizeSettings({ s3: { ...noKey, [old]: "x" } });
      assert.equal(hasRemote(settings), true, old);
    }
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
  it("reaches the engine settings", () => {
    assert.deepEqual(
      toEngineSettings(normalizeSettings({ syncHiddenFolders: [".smart-env"] }))
        .syncHiddenFolders,
      [".smart-env"]
    );
  });
});

describe("Settings model: delays", () => {
  // A longer delay than this makes a timer fire at once.
  const longest = 2 ** 31 - 1;
  const delays = (ms: unknown) => {
    const s = normalizeSettings({
      autoRunEveryMilliseconds: ms,
      initRunAfterMilliseconds: ms,
    });
    return [s.autoRunEveryMilliseconds, s.initRunAfterMilliseconds];
  };

  it("keeps the choices of the settings page", () => {
    for (const ms of [-1, 60000, 300000, 600000, 1800000]) {
      assert.equal(delays(ms)[0], ms);
    }
    for (const ms of [-1, 1000, 10000, 30000]) {
      assert.equal(delays(ms)[1], ms);
    }
  });

  it("never syncs more often than once a minute, or at once for a delay that is too long", () => {
    assert.deepEqual(delays(1), [60000, 1]);
    assert.deepEqual(delays(1e12), [longest, longest]);
  });

  it("is off for anything that is not a delay", () => {
    for (const x of [0, -5, Number.NaN, "60000", null, undefined]) {
      assert.deepEqual(delays(x), [-1, -1]);
    }
  });
});
