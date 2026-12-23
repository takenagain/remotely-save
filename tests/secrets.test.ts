import { strict as assert } from "assert";

import {
  applySettingsLink,
  applySettingsLinkWithSecrets,
  buildSettingsLink,
  getExportableSettings,
  listChangedTransferableSettings,
  parseSettingsLinkText,
  settingsForImportComparison,
} from "../src/importExport";
import {
  DEFAULT_SECRET_NAMES,
  LEGACY_S3_SECRET_NAMES,
  type S3Key,
  SecretResolutionError,
  type SecretStore,
  assertS3KeySet,
  decodeS3Key,
  encodeS3Key,
  freeSecretName,
  getSecretStore,
  hasEncryptionPassword,
  hideSecretValues,
  isValidSecretName,
  linkSecret,
  listS3Keys,
  maskKeyId,
  migrateSecrets,
  removeLegacyS3Secrets,
  resolvePassword,
  resolveS3Key,
  withResolvedSecrets,
  writeS3Key,
} from "../src/secrets";
import { normalizeSettings } from "../src/settingsModel";

/** In-memory stand-in for Obsidian's SecretStorage. Every value is made up. */
class FakeSecretStore implements SecretStore {
  readonly map = new Map<string, string>();
  setCalls = 0;
  /** Names read with getSecret (which records an access in Obsidian). */
  readonly accessed: string[] = [];
  /** "drop": setSecret does nothing; "throw": setSecret throws; "garble": stores another value. */
  mode: "ok" | "drop" | "throw" | "garble" = "ok";

  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) {
      this.map.set(k, v);
    }
  }
  getSecret(id: string) {
    this.accessed.push(id);
    return this.peekSecret(id);
  }
  peekSecret(id: string) {
    return this.map.has(id) ? this.map.get(id)! : null;
  }
  setSecret(id: string, secret: string) {
    this.setCalls++;
    if (!/^[a-z0-9-]+$/.test(id)) {
      throw new Error(`invalid id ${id}`);
    }
    if (this.mode === "throw") {
      throw new Error("keychain unavailable");
    }
    if (this.mode === "drop") {
      return;
    }
    this.map.set(id, this.mode === "garble" ? `${secret}x` : secret);
  }
  listSecrets() {
    return [...this.map.keys()];
  }
  deleteSecret(id: string) {
    return this.map.delete(id);
  }
}

const AK = "FAKEACCESSKEYID";
const SK = 'fake/secret+key=with%odd&chars"and\\quotes';
const KEY: S3Key = { accessKeyId: AK, secretAccessKey: SK };
const PW = "fake pass wörd + % & = ?";
const [OLD_ID, OLD_SECRET] = LEGACY_S3_SECRET_NAMES;

const plainSettings = () =>
  normalizeSettings({
    s3: {
      s3Endpoint: "s3.example.invalid",
      s3Region: "fake-region-1",
      s3AccessKeyID: AK,
      s3SecretAccessKey: SK,
      s3BucketName: "fake-bucket",
      remotePrefix: "vault/",
    },
    password: PW,
    encryptionMethod: "rclone-base64",
  });

/** Settings as version 0.6.x left them: two secrets for the S3 key. */
const legacySettings = (id: string = OLD_ID, secret: string = OLD_SECRET) =>
  normalizeSettings({
    s3: {
      s3Endpoint: "s3.example.invalid",
      s3BucketName: "fake-bucket",
      s3AccessKeyID: "",
      s3SecretAccessKey: "",
      s3AccessKeyIDSecretName: id,
      s3SecretAccessKeySecretName: secret,
    },
    password: "",
    passwordSecretName: DEFAULT_SECRET_NAMES.password,
    encryptionMethod: "rclone-base64",
  });

const legacyStore = () =>
  new FakeSecretStore({
    [OLD_ID]: AK,
    [OLD_SECRET]: SK,
    [DEFAULT_SECRET_NAMES.password]: PW,
  });

const reasonIs =
  (reason: string, field = "s3Key") =>
  (e: unknown) =>
    e instanceof SecretResolutionError &&
    e.reason === reason &&
    e.field === field;

describe("Secrets: settings model", () => {
  it("defaults every secret name to empty", () => {
    const s = normalizeSettings({});
    assert.equal(s.s3.s3KeySecretName, "");
    assert.equal(s.passwordSecretName, "");
    // the names of version 0.6.x are not added to settings that never had them
    assert.equal("s3AccessKeyIDSecretName" in s.s3, false);
  });

  it("keeps secret names from disk and drops malformed ones", () => {
    const s = normalizeSettings({
      s3: { s3KeySecretName: "a", s3AccessKeyIDSecretName: "old" },
      passwordSecretName: "p",
    });
    assert.equal(s.s3.s3KeySecretName, "a");
    assert.equal(s.s3.s3AccessKeyIDSecretName, "old");
    assert.equal(s.passwordSecretName, "p");
    assert.equal(
      normalizeSettings({ s3: { s3KeySecretName: 3 } }).s3.s3KeySecretName,
      ""
    );
  });

  it("knows a password from its secret name", () => {
    assert.equal(hasEncryptionPassword(normalizeSettings({})), false);
    assert.equal(
      hasEncryptionPassword(normalizeSettings({ passwordSecretName: "p" })),
      true
    );
  });

  it("finds the keychain only when it has the three methods", () => {
    assert.equal(getSecretStore(undefined), undefined);
    assert.equal(getSecretStore({}), undefined);
    assert.equal(
      getSecretStore({ secretStorage: { getSecret: () => null } }),
      undefined
    );
    const store = new FakeSecretStore();
    assert.equal(getSecretStore({ secretStorage: store }), store);
  });
});

describe("Secrets: the S3 key as one secret", () => {
  it("round-trips the key ID and the secret access key", () => {
    assert.deepEqual(decodeS3Key(encodeS3Key(KEY)), KEY);
    assert.equal(JSON.parse(encodeS3Key(KEY)).type, "s3");
  });

  it("does not take anything else for an S3 key", () => {
    for (const v of [
      null,
      undefined,
      "",
      "just a password",
      "{not json",
      "[]",
      "null",
      "{}",
      JSON.stringify({ accessKeyId: AK, secretAccessKey: SK }),
      JSON.stringify({ type: "other", accessKeyId: AK, secretAccessKey: SK }),
      JSON.stringify({ type: "s3", accessKeyId: AK }),
      JSON.stringify({ type: "s3", accessKeyId: AK, secretAccessKey: "" }),
      JSON.stringify({ type: "s3", accessKeyId: 1, secretAccessKey: SK }),
    ]) {
      assert.equal(decodeS3Key(v), undefined, String(v));
    }
  });

  it("lists only the S3 keys, without recording an access to other secrets", () => {
    const store = new FakeSecretStore({
      "other-plugin": "token",
      "z-key": encodeS3Key({ accessKeyId: "Z1", secretAccessKey: "z" }),
      "a-key": encodeS3Key(KEY),
    });
    assert.deepEqual(listS3Keys(store), [
      { name: "a-key", accessKeyId: AK },
      { name: "z-key", accessKeyId: "Z1" },
    ]);
    assert.deepEqual(store.accessed, []);
  });

  it("masks a key ID", () => {
    assert.equal(maskKeyId("0051234567890abcd0000000001"), "0051…0001");
    // too short to show both ends
    assert.equal(maskKeyId("abcdefgh"), "ab…");
    assert.equal(maskKeyId(""), "");
  });

  it("suggests a free name and checks names like Obsidian does", () => {
    const store = new FakeSecretStore({ "remotely-save-s3": "x" });
    assert.equal(
      freeSecretName(store, "remotely-save-s3"),
      "remotely-save-s3-2"
    );
    assert.equal(freeSecretName(store, "b2"), "b2");
    for (const ok of ["a", "backblaze-b2", "0", "a".repeat(64)]) {
      assert.equal(isValidSecretName(ok), true, ok);
    }
    for (const bad of ["", "A", "a b", "a_b", "é", "a".repeat(65)]) {
      assert.equal(isValidSecretName(bad), false, bad);
    }
  });

  it("writes a key and reads it back", () => {
    const store = new FakeSecretStore();
    writeS3Key(store, "k", KEY);
    assert.deepEqual(decodeS3Key(store.getSecret("k")), KEY);
    // replaces: this is how a rotated key is entered
    const next = { accessKeyId: "NEW", secretAccessKey: "new" };
    writeS3Key(store, "k", next);
    assert.deepEqual(decodeS3Key(store.getSecret("k")), next);
    store.mode = "drop";
    assert.throws(() => writeS3Key(store, "k2", KEY), /did not read back/);
  });

  it("linking a key drops the plaintext and the names of version 0.6.x", () => {
    const s = legacySettings();
    s.s3.s3AccessKeyID = "leftover";
    linkSecret(s, "s3Key", "k");
    assert.equal(s.s3.s3KeySecretName, "k");
    assert.equal(s.s3.s3AccessKeyID, "");
    assert.equal(s.s3.s3SecretAccessKey, "");
    assert.equal("s3AccessKeyIDSecretName" in s.s3, false);
    assert.equal("s3SecretAccessKeySecretName" in s.s3, false);
  });
});

describe("Secrets: migration of plaintext values", () => {
  it("moves them into the keychain under the default names", () => {
    const store = new FakeSecretStore();
    const before = plainSettings();
    const res = migrateSecrets(before, store);

    assert.equal(res.changed, true);
    assert.deepEqual(res.failures, []);
    assert.deepEqual(decodeS3Key(store.getSecret("remotely-save-s3")), KEY);
    assert.equal(store.getSecret("remotely-save-vault-password"), PW);
    assert.equal(store.map.size, 2);

    const s = res.settings;
    assert.equal(s.s3.s3KeySecretName, "remotely-save-s3");
    assert.equal(s.passwordSecretName, "remotely-save-vault-password");
    assert.equal(s.s3.s3AccessKeyID, "");
    assert.equal(s.s3.s3SecretAccessKey, "");
    assert.equal(s.password, "");
    // nothing else changes, and the input is untouched
    assert.equal(s.s3.s3BucketName, "fake-bucket");
    assert.equal(s.encryptionMethod, "rclone-base64");
    assert.equal(before.password, PW);
    assert.equal(before.passwordSecretName, "");
    assert.equal(before.s3.s3AccessKeyID, AK);
  });

  it("is idempotent", () => {
    const store = new FakeSecretStore();
    const first = migrateSecrets(plainSettings(), store).settings;
    const calls = store.setCalls;
    const second = migrateSecrets(first, store);
    assert.equal(second.changed, false);
    assert.equal(second.settings, first);
    assert.equal(store.setCalls, calls);
    assert.equal(store.map.size, 2);
  });

  it("survives a crash before the save: the next load reuses the stored names", () => {
    const store = new FakeSecretStore();
    // the first load stored the secrets, then Obsidian quit before saving data.json
    migrateSecrets(plainSettings(), store);
    // the next load sees the plaintext again
    const res = migrateSecrets(plainSettings(), store);
    assert.equal(res.changed, true);
    assert.deepEqual(res.failures, []);
    assert.equal(store.map.size, 2);
    assert.equal(resolvePassword(res.settings, store), PW);
    assert.deepEqual(resolveS3Key(res.settings, store), KEY);
  });

  it("never overwrites a secret of the same name with another value", () => {
    const store = new FakeSecretStore({
      "remotely-save-vault-password": "someone else's",
      "remotely-save-vault-password-2": "another one",
      "remotely-save-s3": encodeS3Key(KEY),
    });
    const res = migrateSecrets(plainSettings(), store);
    assert.deepEqual(res.failures, []);
    assert.equal(
      res.settings.passwordSecretName,
      "remotely-save-vault-password-3"
    );
    assert.equal(
      store.getSecret("remotely-save-vault-password"),
      "someone else's"
    );
    assert.equal(
      store.getSecret("remotely-save-vault-password-2"),
      "another one"
    );
    assert.equal(store.getSecret("remotely-save-vault-password-3"), PW);
    // same key under the default name: reused, not duplicated
    assert.equal(res.settings.s3.s3KeySecretName, "remotely-save-s3");
    assert.equal(store.getSecret("remotely-save-s3-2"), null);
  });

  it("treats a listed secret without a readable value as taken", () => {
    const store = new FakeSecretStore();
    store.listSecrets = () => ["remotely-save-vault-password"];
    const res = migrateSecrets(plainSettings(), store);
    assert.equal(
      res.settings.passwordSecretName,
      "remotely-save-vault-password-2"
    );
  });

  for (const mode of ["drop", "garble", "throw"] as const) {
    it(`keeps the plaintext when the read-back fails (${mode})`, () => {
      const store = new FakeSecretStore();
      store.mode = mode;
      const before = plainSettings();
      const res = migrateSecrets(before, store);
      assert.equal(res.changed, false);
      assert.equal(res.settings, before);
      assert.deepEqual(
        res.failures.map((f) => f.field),
        ["s3Key", "password"]
      );
      assert.equal(res.settings.password, PW);
      assert.equal(res.settings.passwordSecretName, "");
      assert.equal(res.settings.s3.s3SecretAccessKey, SK);
      // still usable
      assert.equal(resolvePassword(res.settings, store), PW);
      assert.deepEqual(resolveS3Key(res.settings, store), KEY);
    });
  }

  it("moves only what can be moved", () => {
    const store = new FakeSecretStore();
    const realSet = store.setSecret.bind(store);
    store.setSecret = (id, v) => {
      if (id.includes("s3")) throw new Error("fails");
      realSet(id, v);
    };
    const res = migrateSecrets(plainSettings(), store);
    assert.equal(res.changed, true);
    assert.deepEqual(
      res.failures.map((f) => f.field),
      ["s3Key"]
    );
    assert.equal(res.settings.s3.s3AccessKeyID, AK);
    assert.equal(res.settings.s3.s3SecretAccessKey, SK);
    assert.equal(res.settings.s3.s3KeySecretName, "");
    assert.equal(res.settings.password, "");
  });

  it("leaves empty and half-entered keys alone", () => {
    const store = new FakeSecretStore();
    assert.equal(migrateSecrets(normalizeSettings({}), store).changed, false);
    const half = normalizeSettings({ s3: { s3AccessKeyID: AK } });
    const res = migrateSecrets(half, store);
    assert.equal(res.changed, false);
    assert.deepEqual(res.failures, []);
    assert.equal(store.setCalls, 0);
  });

  it("with a name already set: blanks a matching plaintext, restores a missing secret, keeps a conflict", () => {
    const store = new FakeSecretStore({
      "my-key": encodeS3Key(KEY),
      "my-pass": "different",
    });
    const s = plainSettings();
    s.s3.s3KeySecretName = "my-key";
    s.passwordSecretName = "my-pass";
    const res = migrateSecrets(s, store);
    assert.equal(res.settings.s3.s3AccessKeyID, "");
    assert.equal(res.settings.s3.s3KeySecretName, "my-key");
    // conflict: nothing is overwritten or blanked
    assert.deepEqual(
      res.failures.map((f) => f.field),
      ["password"]
    );
    assert.equal(store.getSecret("my-pass"), "different");
    assert.equal(res.settings.password, PW);
    assert.equal(res.settings.passwordSecretName, "my-pass");

    store.map.delete("my-key");
    const restored = migrateSecrets(s, store);
    assert.deepEqual(decodeS3Key(store.getSecret("my-key")), KEY);
    assert.equal(restored.settings.s3.s3SecretAccessKey, "");
  });
});

describe("Secrets: from two S3 secrets (0.6.x) to one", () => {
  it("combines them, and keeps the old ones until the new one survived a restart", () => {
    const store = legacyStore();

    // first load of the new version
    const first = migrateSecrets(
      removeLegacyS3Secrets(legacySettings(), store).settings,
      store
    );
    assert.equal(first.changed, true);
    assert.deepEqual(first.failures, []);
    assert.equal(first.settings.s3.s3KeySecretName, "remotely-save-s3");
    assert.deepEqual(resolveS3Key(first.settings, store), KEY);
    // no value ever reaches the settings
    assert.equal(first.settings.s3.s3AccessKeyID, "");
    assert.equal(first.settings.s3.s3SecretAccessKey, "");
    // the old secrets and their names are still there
    assert.equal(store.peekSecret(OLD_ID), AK);
    assert.equal(first.settings.s3.s3AccessKeyIDSecretName, OLD_ID);

    // second load: the new secret is readable, the old ones go
    const second = removeLegacyS3Secrets(first.settings, store);
    assert.equal(second.changed, true);
    assert.equal(store.peekSecret(OLD_ID), null);
    assert.equal(store.peekSecret(OLD_SECRET), null);
    assert.equal("s3AccessKeyIDSecretName" in second.settings.s3, false);
    assert.equal("s3SecretAccessKeySecretName" in second.settings.s3, false);
    assert.deepEqual(resolveS3Key(second.settings, store), KEY);
    assert.equal(store.peekSecret(DEFAULT_SECRET_NAMES.password), PW);

    // third load: nothing left to do
    const third = removeLegacyS3Secrets(second.settings, store);
    assert.equal(third.changed, false);
    assert.equal(third.settings, second.settings);
    assert.equal(migrateSecrets(third.settings, store).changed, false);
  });

  it("starts over when the keychain lost the new secret", () => {
    const store = legacyStore();
    const s = migrateSecrets(legacySettings(), store).settings;
    store.map.delete("remotely-save-s3");
    const cleaned = removeLegacyS3Secrets(s, store);
    assert.equal(cleaned.changed, false);
    assert.equal(store.peekSecret(OLD_ID), AK);
    const again = migrateSecrets(cleaned.settings, store);
    assert.deepEqual(again.failures, []);
    assert.deepEqual(resolveS3Key(again.settings, store), KEY);
  });

  it("does nothing while one half is missing, and reports the key as not set", () => {
    const store = legacyStore();
    // the key ID was unlinked in the settings
    const s = legacySettings("");
    const res = migrateSecrets(removeLegacyS3Secrets(s, store).settings, store);
    assert.equal(res.changed, false);
    assert.deepEqual(res.failures, []);
    assert.equal(store.map.size, 3);
    assert.throws(() => assertS3KeySet(res.settings, store), reasonIs("unset"));

    // linked, but gone from the keychain
    store.map.delete(OLD_SECRET);
    const gone = migrateSecrets(legacySettings(), store);
    assert.equal(gone.changed, false);
    assert.throws(
      () => assertS3KeySet(gone.settings, store),
      reasonIs("unset")
    );
  });

  it("removes the leftovers once a new key was entered and survived a restart", () => {
    const store = legacyStore();
    const s = legacySettings("");
    writeS3Key(store, "remotely-save-s3", KEY);
    linkSecret(s, "s3Key", "remotely-save-s3");
    const res = removeLegacyS3Secrets(s, store);
    assert.equal(store.peekSecret(OLD_ID), null);
    assert.equal(store.peekSecret(OLD_SECRET), null);
    assert.deepEqual(resolveS3Key(res.settings, store), KEY);
  });

  it("never deletes a secret the user named, or one the settings still use", () => {
    const store = new FakeSecretStore({
      "my-id": AK,
      "my-secret": SK,
      [OLD_SECRET]: PW,
    });
    const s = legacySettings("my-id", "my-secret");
    // odd, but possible: the password was put into an entry with the old name
    s.passwordSecretName = OLD_SECRET;
    const first = migrateSecrets(s, store).settings;
    const second = removeLegacyS3Secrets(first, store);
    assert.deepEqual(resolveS3Key(second.settings, store), KEY);
    assert.equal(store.peekSecret("my-id"), AK);
    assert.equal(store.peekSecret("my-secret"), SK);
    assert.equal(resolvePassword(second.settings, store), PW);
  });

  it("copes with a keychain that cannot delete", () => {
    const store = legacyStore();
    const s = migrateSecrets(legacySettings(), store).settings;
    const { getSecret, setSecret, listSecrets } = store;
    const bare: SecretStore = {
      getSecret: getSecret.bind(store),
      setSecret: setSecret.bind(store),
      listSecrets: listSecrets.bind(store),
    };
    const res = removeLegacyS3Secrets(s, bare);
    // the names go, so this is not tried again and again
    assert.equal("s3AccessKeyIDSecretName" in res.settings.s3, false);
    assert.equal(store.peekSecret(OLD_ID), AK);
    assert.equal(removeLegacyS3Secrets(res.settings, bare).changed, false);
  });

  it("still syncs with the two old secrets when the new one cannot be stored", () => {
    const store = legacyStore();
    store.mode = "throw";
    const res = migrateSecrets(legacySettings(), store);
    assert.equal(res.changed, false);
    assert.deepEqual(
      res.failures.map((f) => f.field),
      ["s3Key"]
    );
    assertS3KeySet(res.settings, store);
    const r = withResolvedSecrets(res.settings, store);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.s3.s3SecretAccessKey, SK);
    // the values are not written into the settings
    assert.equal(res.settings.s3.s3AccessKeyID, "");
  });
});

describe("Secrets: resolution", () => {
  it("reads named secrets from the keychain", () => {
    const store = new FakeSecretStore();
    const s = migrateSecrets(plainSettings(), store).settings;
    const r = withResolvedSecrets(s, store);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.s3.s3SecretAccessKey, SK);
    assert.equal(r.password, PW);
    // the settings themselves still hold no value
    assert.equal(s.password, "");
    assert.equal(s.s3.s3SecretAccessKey, "");
  });

  it("fails clearly on a missing secret, never with an empty password", () => {
    const store = new FakeSecretStore();
    const s = migrateSecrets(plainSettings(), store).settings;
    store.map.delete("remotely-save-vault-password");
    assert.throws(
      () => withResolvedSecrets(s, store),
      (e: unknown) =>
        reasonIs("missing", "password")(e) &&
        (e as SecretResolutionError).secretName ===
          "remotely-save-vault-password"
    );
    store.map.delete("remotely-save-s3");
    assert.throws(() => resolveS3Key(s, store), reasonIs("missing"));
  });

  it("fails on an empty secret, and on one that is not an S3 key", () => {
    const store = new FakeSecretStore({ k: "", p: "just a password" });
    const s = normalizeSettings({ s3: { s3KeySecretName: "k" } });
    assert.throws(() => resolveS3Key(s, store), reasonIs("empty"));
    s.s3.s3KeySecretName = "p";
    assert.throws(() => resolveS3Key(s, store), reasonIs("not_s3_key"));
  });

  it("never puts a secret value into an error message", () => {
    const store = new FakeSecretStore({ p: "do-not-show-me" });
    const s = normalizeSettings({ s3: { s3KeySecretName: "p" } });
    try {
      resolveS3Key(s, store);
      assert.fail("should throw");
    } catch (e) {
      assert.equal(String(e).includes("do-not-show-me"), false);
    }
  });

  it("fails when a name is set but there is no keychain", () => {
    const s = normalizeSettings({ passwordSecretName: "p", password: "" });
    assert.throws(
      () => resolvePassword(s, undefined),
      reasonIs("no_store", "password")
    );
  });

  it("uses the plaintext values without a keychain", () => {
    const s = plainSettings();
    const r = withResolvedSecrets(s, undefined);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.password, PW);
    assert.equal(resolvePassword(normalizeSettings({}), undefined), "");
  });

  it("can count unreadable secrets as empty, for comparisons only", () => {
    const s = normalizeSettings({
      passwordSecretName: "gone",
      s3: { s3KeySecretName: "gone-too" },
    });
    const r = withResolvedSecrets(s, new FakeSecretStore(), "empty");
    assert.equal(r.password, "");
    assert.equal(r.s3.s3AccessKeyID, "");
  });

  it("tells a key that was never set from one that cannot be read", () => {
    const store = new FakeSecretStore();
    const s = normalizeSettings({});
    assert.throws(() => assertS3KeySet(s, store), reasonIs("unset"));
    s.s3.s3AccessKeyID = AK;
    assert.throws(() => assertS3KeySet(s, store), reasonIs("unset"));
    // a named one is left to resolveS3Key(), which says what is wrong with it
    s.s3.s3KeySecretName = "gone";
    assertS3KeySet(s, store);
  });
});

describe("Secrets: export and import", () => {
  const exportFromDeviceA = () => {
    const storeA = new FakeSecretStore();
    const settingsA = migrateSecrets(plainSettings(), storeA).settings;
    const link = buildSettingsLink(
      getExportableSettings(settingsA, storeA),
      "Vault A"
    );
    const parsed = parseSettingsLinkText(link);
    assert.equal(parsed.status, "ok");
    if (parsed.status !== "ok") throw new Error("unreachable");
    return { storeA, settingsA, link, parsed: parsed.result };
  };

  it("exports the secret values, not the names, in the format of version 0.6", () => {
    const { parsed } = exportFromDeviceA();
    const data = parsed.data as any;
    assert.equal(data.password, PW);
    assert.equal(data.s3.s3AccessKeyID, AK);
    assert.equal(data.s3.s3SecretAccessKey, SK);
    assert.equal("passwordSecretName" in data, false);
    assert.equal("s3KeySecretName" in data.s3, false);
  });

  it("refuses to export when a secret cannot be read", () => {
    const store = new FakeSecretStore();
    const s = migrateSecrets(plainSettings(), store).settings;
    store.map.delete("remotely-save-s3");
    assert.throws(() => getExportableSettings(s, store), reasonIs("missing"));
  });

  it("round-trips: the receiving device stores the values in its keychain", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore();
    const { settings, failures } = applySettingsLinkWithSecrets(
      normalizeSettings({}),
      parsed,
      storeB
    );
    assert.deepEqual(failures, []);
    assert.equal(settings.password, "");
    assert.equal(settings.s3.s3AccessKeyID, "");
    assert.equal(settings.s3.s3SecretAccessKey, "");
    assert.equal(settings.passwordSecretName, DEFAULT_SECRET_NAMES.password);
    assert.equal(settings.s3.s3KeySecretName, DEFAULT_SECRET_NAMES.s3Key);
    const r = withResolvedSecrets(settings, storeB);
    assert.equal(r.password, PW);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.s3.s3SecretAccessKey, SK);
    assert.equal(r.s3.s3BucketName, "fake-bucket");
  });

  it("does not overwrite a different secret on the receiving device", () => {
    const { parsed } = exportFromDeviceA();
    const other = encodeS3Key({ accessKeyId: "B", secretAccessKey: "b" });
    const storeB = new FakeSecretStore({
      "remotely-save-vault-password": "device B password",
      "remotely-save-s3": other,
    });
    const { settings } = applySettingsLinkWithSecrets(
      normalizeSettings({ s3: { s3KeySecretName: "remotely-save-s3" } }),
      parsed,
      storeB
    );
    assert.equal(settings.passwordSecretName, "remotely-save-vault-password-2");
    assert.equal(settings.s3.s3KeySecretName, "remotely-save-s3-2");
    assert.equal(
      storeB.getSecret("remotely-save-vault-password"),
      "device B password"
    );
    assert.equal(storeB.getSecret("remotely-save-s3"), other);
    assert.equal(withResolvedSecrets(settings, storeB).password, PW);
    assert.deepEqual(resolveS3Key(settings, storeB), KEY);
  });

  it("keeps this device's own name when it already holds the imported key", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore({ "my-b2-key": encodeS3Key(KEY) });
    const current = normalizeSettings({ s3: { s3KeySecretName: "my-b2-key" } });
    const { settings } = applySettingsLinkWithSecrets(current, parsed, storeB);
    assert.equal(settings.s3.s3KeySecretName, "my-b2-key");
    assert.equal(storeB.getSecret(DEFAULT_SECRET_NAMES.s3Key), null);
  });

  it("an import replaces the two secrets of version 0.6.x", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore({ [OLD_ID]: "OLD", [OLD_SECRET]: "x" });
    const { settings } = applySettingsLinkWithSecrets(
      legacySettings(),
      parsed,
      storeB
    );
    assert.deepEqual(resolveS3Key(settings, storeB), KEY);
    assert.equal("s3AccessKeyIDSecretName" in settings.s3, false);
  });

  it("lists no secret change when the values are the same", () => {
    const { parsed, storeA, settingsA } = exportFromDeviceA();
    const before = settingsForImportComparison(settingsA, storeA);
    const after = settingsForImportComparison(
      applySettingsLink(settingsA, parsed),
      storeA
    );
    assert.deepEqual(listChangedTransferableSettings(before, after), []);
  });

  it("lists a secret change when the values differ", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore({ "b-pass": "other" });
    const current = normalizeSettings({
      passwordSecretName: "b-pass",
      encryptionMethod: "rclone-base64",
      s3: {
        s3Endpoint: "s3.example.invalid",
        s3Region: "fake-region-1",
        s3AccessKeyID: AK,
        s3SecretAccessKey: SK,
        s3BucketName: "fake-bucket",
        remotePrefix: "vault/",
      },
    });
    const changed = listChangedTransferableSettings(
      settingsForImportComparison(current, storeB),
      settingsForImportComparison(applySettingsLink(current, parsed), storeB)
    );
    assert.deepEqual(changed, ["password"]);
  });

  it("an old partial link leaves the keychain names alone", () => {
    const store = new FakeSecretStore();
    const current = migrateSecrets(plainSettings(), store).settings;
    const data = encodeURIComponent(
      JSON.stringify({ s3: { s3BucketName: "old-bucket" } })
    );
    const parsed = parseSettingsLinkText(
      `obsidian://remotely-save?func=settings&vault=V&data=${data}`
    );
    assert.equal(parsed.status, "ok");
    if (parsed.status !== "ok") return;
    const { settings } = applySettingsLinkWithSecrets(
      current,
      parsed.result,
      store
    );
    assert.equal(settings.passwordSecretName, DEFAULT_SECRET_NAMES.password);
    const r = withResolvedSecrets(settings, store);
    assert.equal(r.password, PW);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(settings.s3.s3BucketName, "old-bucket");
  });

  it("a link without a complete S3 key leaves the key of this device alone", () => {
    for (const s3 of [
      {},
      { s3AccessKeyID: "OTHERKEYID" },
      { s3SecretAccessKey: "other secret" },
    ]) {
      const link = buildSettingsLink(
        normalizeSettings({ s3: { s3BucketName: "b", ...s3 } }),
        "A"
      );
      const parsed = parseSettingsLinkText(link);
      if (parsed.status !== "ok") throw new Error("unreachable");
      const store = new FakeSecretStore();
      const current = migrateSecrets(plainSettings(), store).settings;
      const { settings, failures } = applySettingsLinkWithSecrets(
        current,
        parsed.result,
        store
      );
      assert.deepEqual(failures, []);
      assert.equal(settings.s3.s3KeySecretName, DEFAULT_SECRET_NAMES.s3Key);
      const r = withResolvedSecrets(settings, store);
      assert.equal(r.s3.s3AccessKeyID, AK);
      assert.equal(r.s3.s3SecretAccessKey, SK);
      assert.equal(settings.s3.s3BucketName, "b");
      const changed = listChangedTransferableSettings(
        settingsForImportComparison(current, store),
        settingsForImportComparison(settings, store)
      );
      assert.equal(changed.includes("s3.s3AccessKeyID"), false);
      assert.equal(changed.includes("s3.s3SecretAccessKey"), false);
    }
  });

  it("a link without a password removes it, as on the exporting device", () => {
    const storeA = new FakeSecretStore();
    const noPw = normalizeSettings({ s3: { s3BucketName: "b" } });
    const link = buildSettingsLink(getExportableSettings(noPw, storeA), "A");
    const parsed = parseSettingsLinkText(link);
    if (parsed.status !== "ok") throw new Error("unreachable");
    const storeB = new FakeSecretStore();
    const currentB = migrateSecrets(plainSettings(), storeB).settings;
    const { settings } = applySettingsLinkWithSecrets(
      currentB,
      parsed.result,
      storeB
    );
    assert.equal(settings.passwordSecretName, "");
    assert.equal(settings.password, "");
    assert.equal(hasEncryptionPassword(settings), false);
    // the old secret itself is not deleted
    assert.equal(storeB.getSecret(DEFAULT_SECRET_NAMES.password), PW);
  });

  it("without a keychain, the import keeps the values in the settings", () => {
    const { parsed } = exportFromDeviceA();
    const current = normalizeSettings({ passwordSecretName: "stale" });
    const { settings, failures } = applySettingsLinkWithSecrets(
      current,
      parsed,
      undefined
    );
    assert.deepEqual(failures, []);
    assert.equal(settings.password, PW);
    assert.equal(settings.passwordSecretName, "");
    assert.equal(settings.s3.s3SecretAccessKey, SK);
    assert.equal(withResolvedSecrets(settings, undefined).password, PW);
  });
});

describe("Secrets: settings shown for debugging", () => {
  it("hides every secret value and keeps the rest", () => {
    const raw = {
      s3: {
        s3Endpoint: "s3.example.invalid",
        s3AccessKeyID: AK,
        s3SecretAccessKey: SK,
        s3KeySecretName: "remotely-save-s3",
      },
      password: PW,
      passwordSecretName: "remotely-save-vault-password",
      // kept from upstream's settings file
      dropbox: { accessToken: "t1", refreshToken: "t2", accountID: "me" },
      webdav: { username: "me", password: "t3" },
      pro: [{ refreshToken: "t4" }],
      concurrency: 5,
      syncOnSaveAfterMilliseconds: null,
    };
    const before = JSON.stringify(raw);
    const shown = hideSecretValues(raw) as any;
    assert.equal(JSON.stringify(raw), before, "must not change its input");
    const text = JSON.stringify(shown);
    for (const value of [AK, SK, PW, "t1", "t2", "t3", "t4"]) {
      assert.equal(text.includes(JSON.stringify(value)), false, value);
    }
    assert.equal(shown.s3.s3Endpoint, "s3.example.invalid");
    assert.equal(shown.s3.s3KeySecretName, "remotely-save-s3");
    assert.equal(shown.passwordSecretName, "remotely-save-vault-password");
    assert.equal(shown.dropbox.accountID, "me");
    assert.equal(shown.concurrency, 5);
    assert.equal(shown.syncOnSaveAfterMilliseconds, null);
  });

  it("shows that a secret is not set", () => {
    assert.deepEqual(hideSecretValues({ password: "", s3AccessKeyID: "" }), {
      password: "",
      s3AccessKeyID: "",
    });
    assert.equal(hideSecretValues(undefined), undefined);
    assert.equal(hideSecretValues(null), null);
  });
});
