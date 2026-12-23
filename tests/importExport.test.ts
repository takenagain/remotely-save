import { strict as assert } from "assert";

import type { RemotelySavePluginSettings } from "../src/baseTypes";
import {
  TRANSFERABLE_KEYS,
  TRANSFERABLE_S3_KEYS,
  applySettingsLink,
  buildSettingsLink,
  listChangedTransferableSettings,
  parseSettingsLink,
  parseSettingsLinkText,
  settingsLinkToQrCode,
} from "../src/importExport";
import { DEFAULT_SECRET_NAMES } from "../src/secrets";
import {
  DEFAULT_S3_CONFIG,
  DEFAULT_SETTINGS,
  normalizeSettings,
} from "../src/settingsModel";

// Every value is made up.
const KEY_ID = "FAKEACCESSKEYID";
const SECRET_KEY = "fake/secret+key=with%odd&chars";
const PASSWORD = "fake pass wörd + % & = ?";

const connection = {
  s3Endpoint: "s3.example.invalid",
  s3Region: "fake-region-1",
  s3BucketName: "fake-bucket",
  remotePrefix: "vault/",
};
const syncSettings = {
  protectModifyPercentage: 20,
  ignorePaths: ["^\\.obsidian/plugins/remotely-save/"],
  syncHiddenFolders: [".smart-env"],
  syncConfigDir: true,
  currLogLevel: "debug",
};

/** A device that is set up: the settings have the names of its secrets. */
const setUpDevice = () =>
  normalizeSettings({
    ...syncSettings,
    s3: { ...connection, s3KeySecretName: "my-b2-key" },
    passwordSecretName: "my-password",
  });

/** The same, with the values still in the settings (the keychain could not store them). */
const setUpDeviceWithoutKeychain = () =>
  normalizeSettings({
    ...syncSettings,
    s3: { ...connection, s3AccessKeyID: KEY_ID, s3SecretAccessKey: SECRET_KEY },
    password: PASSWORD,
  });

const parse = (link: string) => {
  const parsed = parseSettingsLinkText(link);
  if (parsed.status !== "ok") {
    throw new Error(parsed.reason);
  }
  return parsed.result;
};

const transfer = (
  from: RemotelySavePluginSettings,
  to: RemotelySavePluginSettings
) => applySettingsLink(to, parse(buildSettingsLink(from, "A")));

describe("Settings links: what is copied", () => {
  it("every setting is either copied, or known to stay on the device", () => {
    const stays = [
      // secrets, and their names in the keychain of the device
      "password",
      "passwordSecretName",
      // the device itself
      "lang",
      "enableMobileStatusBar",
      // debug options
      "currLogLevel",
      "obfuscateSettingFile",
      // there is only one value
      "serviceType",
      "encryptionMethod",
      // see the next list
      "s3",
    ];
    assert.deepEqual(
      [...TRANSFERABLE_KEYS, ...stays].sort(),
      Object.keys(DEFAULT_SETTINGS).sort()
    );
    const s3Stays = ["s3AccessKeyID", "s3SecretAccessKey", "s3KeySecretName"];
    assert.deepEqual(
      [...TRANSFERABLE_S3_KEYS, ...s3Stays].sort(),
      Object.keys(DEFAULT_S3_CONFIG).sort()
    );
  });

  it("copies every one of them", () => {
    const from = normalizeSettings({
      s3: {
        ...connection,
        forcePathStyle: true,
        reverseProxyNoSignUrl: "proxy.example.invalid",
      },
      syncDirection: "pull",
      autoRunEveryMilliseconds: 300000,
      initRunAfterMilliseconds: 10000,
      syncOnSaveAfterMilliseconds: 1000,
      enableStatusBarInfo: false,
      conflictAction: "keep_larger",
      protectModifyPercentage: 33,
      deleteToWhere: "obsidian",
      concurrency: 3,
      skipSizeLargerThan: 5000000,
      ignorePaths: ["^Archive/", "\\.mp4$"],
      syncHiddenFolders: [".smart-env"],
      syncConfigDir: true,
    });
    const newDevice = normalizeSettings({});
    const to = transfer(from, newDevice);
    assert.deepEqual(to, from);
    assert.deepEqual(
      listChangedTransferableSettings(newDevice, to).sort(),
      [
        ...TRANSFERABLE_KEYS,
        ...TRANSFERABLE_S3_KEYS.map((key) => `s3.${key}`),
      ].sort()
    );
  });

  it("a setting with its default value on the exporting device goes back to it", () => {
    const to = transfer(
      setUpDevice(),
      normalizeSettings({ syncDirection: "pull", s3: { forcePathStyle: true } })
    );
    assert.equal(to.syncDirection, "bidirectional");
    assert.equal(to.s3.forcePathStyle, false);
  });

  it("what is not copied stays as it is on this device", () => {
    const to = transfer(
      setUpDevice(),
      normalizeSettings({ currLogLevel: "info", lang: "zh_cn" })
    );
    assert.equal(to.currLogLevel, "info");
    assert.equal(to.lang, "zh_cn");
  });

  it("does not modify the settings it is applied to", () => {
    const before = setUpDevice();
    const copy = JSON.stringify(before);
    transfer(normalizeSettings({}), before);
    assert.equal(JSON.stringify(before), copy);
  });
});

describe("Settings links: secrets", () => {
  it("a link says that the vault is encrypted, and nothing else about the secrets", () => {
    const { data: withoutSecrets } = parse(
      buildSettingsLink(
        normalizeSettings({ ...syncSettings, s3: connection }),
        "A"
      )
    );
    assert.equal("encrypted" in withoutSecrets, false);
    for (const device of [setUpDevice(), setUpDeviceWithoutKeychain()]) {
      const { data } = parse(buildSettingsLink(device, "A"));
      assert.deepEqual(data, { ...withoutSecrets, encrypted: true });
    }
  });

  it("an import leaves the key and the password of this device alone", () => {
    const secretsOf = (s: RemotelySavePluginSettings) => [
      s.password,
      s.passwordSecretName,
      s.s3.s3AccessKeyID,
      s.s3.s3SecretAccessKey,
      s.s3.s3KeySecretName,
    ];
    for (const from of [setUpDevice(), normalizeSettings({})]) {
      for (const device of [setUpDevice(), setUpDeviceWithoutKeychain()]) {
        assert.deepEqual(secretsOf(transfer(from, device)), secretsOf(device));
      }
    }
  });

  it("a device without a password names the one it needs, so it cannot upload unencrypted files", () => {
    const to = transfer(setUpDevice(), normalizeSettings({}));
    assert.equal(to.passwordSecretName, DEFAULT_SECRET_NAMES.password);
    assert.equal(to.password, "");
    assert.equal(to.s3.s3KeySecretName, "");
  });

  it("without encryption on the exporting device there is no password to ask for", () => {
    const to = transfer(
      normalizeSettings({ s3: connection }),
      normalizeSettings({})
    );
    assert.equal(to.passwordSecretName, "");
  });

  it("the secrets in a link of an older version are not used", () => {
    const old = {
      s3: {
        ...connection,
        s3AccessKeyID: KEY_ID,
        s3SecretAccessKey: SECRET_KEY,
      },
      password: PASSWORD,
    };
    const links = [
      `obsidian://remotely-save?func=settings&v=2&from=A&d=${Buffer.from(
        JSON.stringify(old)
      ).toString("base64url")}`,
      `obsidian://remotely-save?func=settings&version=0.5.25&vault=A&data=${encodeURIComponent(
        JSON.stringify(old)
      )}`,
    ];
    for (const link of links) {
      const newDevice = applySettingsLink(normalizeSettings({}), parse(link));
      assert.deepEqual(
        newDevice,
        normalizeSettings({
          s3: connection,
          passwordSecretName: DEFAULT_SECRET_NAMES.password,
        })
      );
      const device = applySettingsLink(setUpDevice(), parse(link));
      assert.equal(device.passwordSecretName, "my-password");
      assert.equal(device.password, "");
      assert.deepEqual(device.s3, setUpDevice().s3);
    }
  });
});

describe("Settings links: format", () => {
  it("round-trips through the link text", () => {
    const link = buildSettingsLink(setUpDevice(), "Source Vault / ü");
    assert.ok(link.startsWith("obsidian://remotely-save?func=settings&v=3&"));
    const content = parse(`  ${link}\n`);
    assert.equal(content.version, 3);
    assert.equal(content.fromVault, "Source Vault / ü");
    const to = applySettingsLink(normalizeSettings({}), content);
    assert.deepEqual(to.ignorePaths, syncSettings.ignorePaths);
    assert.equal(to.s3.s3BucketName, "fake-bucket");
  });

  it("has no parameter that Obsidian or an older version of the plugin would act on", () => {
    // `vault` picks the vault that opens the link. Versions before 0.7.1 read
    // `d` or `data`, and would clear the password for lack of one in the link.
    const link = buildSettingsLink(setUpDevice(), "A");
    const params = new URLSearchParams(link.slice(link.indexOf("?") + 1));
    assert.deepEqual([...params.keys()], ["func", "v", "from", "s"]);
  });

  it("decodes the link parameters as Obsidian passes them", () => {
    const link = buildSettingsLink(setUpDevice(), "v");
    const params = Object.fromEntries(
      new URLSearchParams(link.slice(link.indexOf("?") + 1))
    );
    assert.equal(parseSettingsLink(params).status, "ok");
  });

  it("accepts partial links from the first versions, from any vault", () => {
    const data = encodeURIComponent(
      JSON.stringify({ s3: { s3BucketName: "old-bucket" } })
    );
    const content = parse(
      `obsidian://remotely-save?func=settings&version=0.5.25&vault=Other%20Vault&data=${data}`
    );
    assert.equal(content.version, 1);
    assert.equal(content.fromVault, "Other Vault");

    // what they do not mention is left alone
    const device = setUpDevice();
    const to = applySettingsLink(device, content);
    assert.deepEqual(to, {
      ...device,
      s3: { ...device.s3, s3BucketName: "old-bucket" },
    });
    assert.deepEqual(listChangedTransferableSettings(device, to), [
      "s3.s3BucketName",
    ]);
  });

  it("ignores keys in a link that are not transferable", () => {
    const data = JSON.stringify({
      serviceType: "dropbox",
      vaultRandomID: "x",
      pro: {},
    });
    // not decoded: Obsidian decodes the parameters, the plugin does not
    assert.equal(
      parseSettingsLink({ func: "settings", data: encodeURIComponent(data) })
        .status,
      "error"
    );
    const parsed = parseSettingsLink({ func: "settings", data });
    assert.equal(parsed.status, "ok");
    if (parsed.status !== "ok") return;
    assert.deepEqual(
      applySettingsLink(setUpDevice(), parsed.result),
      setUpDevice()
    );
  });

  it("rejects other links and damaged payloads", () => {
    const reasonOf = (text: string) => {
      const parsed = parseSettingsLinkText(text);
      return parsed.status === "error" ? parsed.reason : undefined;
    };
    const prefix = "obsidian://remotely-save?func=settings";
    assert.equal(
      reasonOf("https://example.com"),
      "settings_link_error_notlink"
    );
    assert.equal(reasonOf(prefix), "settings_link_error_notlink");
    assert.equal(
      reasonOf(`${prefix}&v=3&s=@@@`),
      "settings_link_error_damaged"
    );
    assert.equal(
      reasonOf(`${prefix}&v=2&d=@@@`),
      "settings_link_error_damaged"
    );
    // cut off, as when only a part of the link was copied
    const link = buildSettingsLink(setUpDevice(), "A");
    assert.equal(reasonOf(link.slice(0, -20)), "settings_link_error_damaged");
    assert.equal(parseSettingsLink({ func: "other" }).status, "error");
  });

  it("keeps the QR code sparse enough for a camera", async () => {
    const link = buildSettingsLink(setUpDevice(), "an example vault");
    // 77 modules wide (version 15) at error correction level L
    assert.ok(link.length <= 520, `the link has ${link.length} characters`);
    const image = await settingsLinkToQrCode(link);
    assert.ok(image.startsWith("data:image/png;base64,"));
  });
});
