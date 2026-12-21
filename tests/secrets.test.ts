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
  SecretResolutionError,
  type SecretStore,
  getSecretStore,
  hasEncryptionPassword,
  migrateSecrets,
  resolveSecret,
  withResolvedSecrets,
} from "../src/secrets";
import { normalizeSettings } from "../src/settingsModel";

/** In-memory stand-in for Obsidian's SecretStorage. Every value is made up. */
class FakeSecretStore implements SecretStore {
  readonly map = new Map<string, string>();
  setCalls = 0;
  /** "drop": setSecret does nothing; "throw": setSecret throws; "garble": stores another value. */
  mode: "ok" | "drop" | "throw" | "garble" = "ok";

  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) {
      this.map.set(k, v);
    }
  }
  getSecret(id: string) {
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
}

const AK = "FAKEACCESSKEYID";
const SK = "fake/secret+key=with%odd&chars";
const PW = "fake pass wörd + % & = ?";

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

describe("Secrets: settings model", () => {
  it("defaults every secret name to empty", () => {
    const s = normalizeSettings({});
    assert.equal(s.s3.s3AccessKeyIDSecretName, "");
    assert.equal(s.s3.s3SecretAccessKeySecretName, "");
    assert.equal(s.passwordSecretName, "");
  });

  it("keeps secret names from disk and drops malformed ones", () => {
    const s = normalizeSettings({
      s3: { s3AccessKeyIDSecretName: "a", s3SecretAccessKeySecretName: 3 },
      passwordSecretName: "p",
    });
    assert.equal(s.s3.s3AccessKeyIDSecretName, "a");
    assert.equal(s.s3.s3SecretAccessKeySecretName, "");
    assert.equal(s.passwordSecretName, "p");
  });

  it("treats a password secret as a password when the method is unknown", () => {
    assert.equal(
      normalizeSettings({ passwordSecretName: "p" }).encryptionMethod,
      "openssl-base64"
    );
    assert.equal(normalizeSettings({}).encryptionMethod, "rclone-base64");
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

describe("Secrets: migration", () => {
  it("moves plaintext secrets into the keychain under the default names", () => {
    const store = new FakeSecretStore();
    const before = plainSettings();
    const res = migrateSecrets(before, store);

    assert.equal(res.changed, true);
    assert.deepEqual(res.failures, []);
    assert.equal(store.getSecret(DEFAULT_SECRET_NAMES.accessKeyId), AK);
    assert.equal(store.getSecret(DEFAULT_SECRET_NAMES.secretAccessKey), SK);
    assert.equal(store.getSecret(DEFAULT_SECRET_NAMES.password), PW);

    const s = res.settings;
    assert.equal(
      s.s3.s3AccessKeyIDSecretName,
      "remotely-save-s3-access-key-id"
    );
    assert.equal(
      s.s3.s3SecretAccessKeySecretName,
      "remotely-save-s3-secret-access-key"
    );
    assert.equal(s.passwordSecretName, "remotely-save-vault-password");
    assert.equal(s.s3.s3AccessKeyID, "");
    assert.equal(s.s3.s3SecretAccessKey, "");
    assert.equal(s.password, "");
    // nothing else changes, and the input is untouched
    assert.equal(s.s3.s3BucketName, "fake-bucket");
    assert.equal(s.encryptionMethod, "rclone-base64");
    assert.equal(before.password, PW);
    assert.equal(before.passwordSecretName, "");
  });

  it("is idempotent", () => {
    const store = new FakeSecretStore();
    const first = migrateSecrets(plainSettings(), store).settings;
    const calls = store.setCalls;
    const second = migrateSecrets(first, store);
    assert.equal(second.changed, false);
    assert.equal(second.settings, first);
    assert.equal(store.setCalls, calls);
    assert.equal(store.map.size, 3);
  });

  it("survives a crash before the save: the next load reuses the stored names", () => {
    const store = new FakeSecretStore();
    // the first load stored the secrets, then Obsidian quit before saving data.json
    migrateSecrets(plainSettings(), store);
    // the next load sees the plaintext again
    const res = migrateSecrets(plainSettings(), store);
    assert.equal(res.changed, true);
    assert.deepEqual(res.failures, []);
    assert.equal(store.map.size, 3);
    assert.equal(
      res.settings.passwordSecretName,
      DEFAULT_SECRET_NAMES.password
    );
    assert.equal(
      resolveSecret(res.settings, "password", store),
      PW,
      "resolves to the same value"
    );
  });

  it("never overwrites a secret of the same name with another value", () => {
    const store = new FakeSecretStore({
      "remotely-save-vault-password": "someone else's",
      "remotely-save-vault-password-2": "another one",
      "remotely-save-s3-access-key-id": AK,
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
    // same value under the default name: reused, not duplicated
    assert.equal(
      res.settings.s3.s3AccessKeyIDSecretName,
      "remotely-save-s3-access-key-id"
    );
    assert.equal(store.getSecret("remotely-save-s3-access-key-id-2"), null);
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
      assert.equal(res.failures.length, 3);
      assert.deepEqual(
        res.failures.map((f) => f.field),
        ["accessKeyId", "secretAccessKey", "password"]
      );
      assert.equal(res.settings.password, PW);
      assert.equal(res.settings.passwordSecretName, "");
      assert.equal(res.settings.s3.s3SecretAccessKey, SK);
      // still usable
      assert.equal(resolveSecret(res.settings, "password", store), PW);
    });
  }

  it("moves only what can be moved", () => {
    const store = new FakeSecretStore();
    let n = 0;
    const realSet = store.setSecret.bind(store);
    store.setSecret = (id, v) => {
      n++;
      if (n === 2) throw new Error("fails once");
      realSet(id, v);
    };
    const res = migrateSecrets(plainSettings(), store);
    assert.equal(res.changed, true);
    assert.deepEqual(
      res.failures.map((f) => f.field),
      ["secretAccessKey"]
    );
    assert.equal(res.settings.s3.s3AccessKeyID, "");
    assert.equal(res.settings.s3.s3SecretAccessKey, SK);
    assert.equal(res.settings.s3.s3SecretAccessKeySecretName, "");
    assert.equal(res.settings.password, "");
  });

  it("leaves empty secrets alone", () => {
    const store = new FakeSecretStore();
    const res = migrateSecrets(normalizeSettings({}), store);
    assert.equal(res.changed, false);
    assert.equal(store.setCalls, 0);
  });

  it("with a name already set: blanks a matching plaintext, restores a missing secret, keeps a conflict", () => {
    const store = new FakeSecretStore({ "my-key": AK, "my-pass": "different" });
    const s = plainSettings();
    s.s3.s3AccessKeyIDSecretName = "my-key";
    s.s3.s3SecretAccessKeySecretName = "my-secret";
    s.passwordSecretName = "my-pass";
    const res = migrateSecrets(s, store);
    assert.equal(res.settings.s3.s3AccessKeyID, "");
    assert.equal(res.settings.s3.s3AccessKeyIDSecretName, "my-key");
    assert.equal(store.getSecret("my-secret"), SK);
    assert.equal(res.settings.s3.s3SecretAccessKey, "");
    // conflict: nothing is overwritten or blanked
    assert.deepEqual(
      res.failures.map((f) => f.field),
      ["password"]
    );
    assert.equal(store.getSecret("my-pass"), "different");
    assert.equal(res.settings.password, PW);
    assert.equal(res.settings.passwordSecretName, "my-pass");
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
  });

  it("fails clearly on a missing secret, never with an empty password", () => {
    const store = new FakeSecretStore();
    const s = migrateSecrets(plainSettings(), store).settings;
    store.map.delete("remotely-save-vault-password");
    assert.throws(
      () => withResolvedSecrets(s, store),
      (e: unknown) =>
        e instanceof SecretResolutionError &&
        e.reason === "missing" &&
        e.field === "password" &&
        e.secretName === "remotely-save-vault-password" &&
        e.message ===
          "secret remotely-save-vault-password not found in Obsidian's keychain"
    );
  });

  it("fails on an empty secret", () => {
    const store = new FakeSecretStore({ k: "" });
    const s = normalizeSettings({ s3: { s3AccessKeyIDSecretName: "k" } });
    assert.throws(
      () => resolveSecret(s, "accessKeyId", store),
      (e: unknown) => e instanceof SecretResolutionError && e.reason === "empty"
    );
  });

  it("fails when a name is set but there is no keychain", () => {
    const s = normalizeSettings({ passwordSecretName: "p", password: "" });
    assert.throws(
      () => resolveSecret(s, "password", undefined),
      (e: unknown) =>
        e instanceof SecretResolutionError && e.reason === "no_store"
    );
  });

  it("uses the plaintext values without a keychain (fallback)", () => {
    const s = plainSettings();
    const r = withResolvedSecrets(s, undefined);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.password, PW);
    assert.equal(
      resolveSecret(normalizeSettings({}), "password", undefined),
      ""
    );
  });

  it("uses a plaintext value left by a failed migration", () => {
    const store = new FakeSecretStore();
    assert.equal(resolveSecret(plainSettings(), "password", store), PW);
  });

  it("can count unreadable secrets as empty, for comparisons only", () => {
    const s = normalizeSettings({ passwordSecretName: "gone" });
    const r = withResolvedSecrets(s, new FakeSecretStore(), "empty");
    assert.equal(r.password, "");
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

  it("exports the secret values, not the names", () => {
    const { parsed } = exportFromDeviceA();
    const data = parsed.data as any;
    assert.equal(data.password, PW);
    assert.equal(data.s3.s3AccessKeyID, AK);
    assert.equal(data.s3.s3SecretAccessKey, SK);
    assert.equal("passwordSecretName" in data, false);
    assert.equal("s3AccessKeyIDSecretName" in data.s3, false);
  });

  it("refuses to export when a secret cannot be read", () => {
    const store = new FakeSecretStore();
    const s = migrateSecrets(plainSettings(), store).settings;
    store.map.delete("remotely-save-s3-secret-access-key");
    assert.throws(
      () => getExportableSettings(s, store),
      (e: unknown) =>
        e instanceof SecretResolutionError && e.reason === "missing"
    );
  });

  it("round-trips: the receiving device stores the values in its keychain", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore();
    const current = normalizeSettings({});
    const { settings, failures } = applySettingsLinkWithSecrets(
      current,
      parsed,
      storeB
    );
    assert.deepEqual(failures, []);
    assert.equal(settings.password, "");
    assert.equal(settings.s3.s3AccessKeyID, "");
    assert.equal(settings.s3.s3SecretAccessKey, "");
    assert.equal(settings.passwordSecretName, DEFAULT_SECRET_NAMES.password);
    const r = withResolvedSecrets(settings, storeB);
    assert.equal(r.password, PW);
    assert.equal(r.s3.s3AccessKeyID, AK);
    assert.equal(r.s3.s3SecretAccessKey, SK);
    assert.equal(r.s3.s3BucketName, "fake-bucket");
  });

  it("does not overwrite a different secret on the receiving device", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore({
      "remotely-save-vault-password": "device B password",
    });
    const { settings } = applySettingsLinkWithSecrets(
      normalizeSettings({}),
      parsed,
      storeB
    );
    assert.equal(settings.passwordSecretName, "remotely-save-vault-password-2");
    assert.equal(
      storeB.getSecret("remotely-save-vault-password"),
      "device B password"
    );
    assert.equal(withResolvedSecrets(settings, storeB).password, PW);
  });

  it("keeps this device's own name when it already holds the imported value", () => {
    const { parsed } = exportFromDeviceA();
    const storeB = new FakeSecretStore({ "my-b2-key": AK });
    const current = normalizeSettings({
      s3: { s3AccessKeyIDSecretName: "my-b2-key" },
    });
    const { settings } = applySettingsLinkWithSecrets(current, parsed, storeB);
    assert.equal(settings.s3.s3AccessKeyIDSecretName, "my-b2-key");
    assert.equal(storeB.getSecret(DEFAULT_SECRET_NAMES.accessKeyId), null);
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
    assert.equal(withResolvedSecrets(settings, store).password, PW);
    assert.equal(settings.s3.s3BucketName, "old-bucket");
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
