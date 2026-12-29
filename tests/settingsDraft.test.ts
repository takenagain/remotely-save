import { strict as assert } from "assert";

import { isTransferable } from "../src/importExport";
import { linkSecret } from "../src/secrets";
import { SettingsDraft } from "../src/settingsDraft";
import { normalizeSettings } from "../src/settingsModel";

// Every value is made up.
const saved = () =>
  normalizeSettings({
    s3: {
      s3Endpoint: "s3.example.invalid",
      s3BucketName: "fake-bucket",
      s3KeySecretName: "my-key",
      someFutureS3Option: { nested: [1] },
    },
    passwordSecretName: "my-password",
    ignorePaths: ["^private/"],
    someUnknownKey: { nested: true },
  });

describe("Settings draft", () => {
  it("starts as a copy of the saved settings, without changes", () => {
    const settings = saved();
    const draft = new SettingsDraft(settings);
    assert.equal(draft.isChanged, false);
    assert.deepEqual(draft.values, settings);
    draft.values.ignorePaths!.push("x");
    draft.values.s3.s3Endpoint = "other.example.invalid";
    assert.deepEqual(settings, saved());
  });

  it("knows that there are changes, until they are undone", () => {
    const draft = new SettingsDraft(saved());
    const steps: [() => void, boolean][] = [
      [() => (draft.values.syncDirection = "pull"), true],
      [() => (draft.values.syncDirection = "bidirectional"), false],
      [() => (draft.values.s3.s3Region = "x"), true],
      [() => (draft.values.s3.s3Region = ""), false],
      [() => (draft.values.ignorePaths = ["^private/", "y"]), true],
      [() => (draft.values.ignorePaths = ["^private/"]), false],
    ];
    for (const [step, expected] of steps) {
      step();
      assert.equal(draft.isChanged, expected, String(step));
    }
  });

  it("changes only what was edited, whatever happened to the settings meanwhile", () => {
    const draft = new SettingsDraft(saved());
    draft.values.syncDirection = "pull";
    draft.values.s3.s3Region = "fake-region-1";
    const now = saved();
    now.lang = "zh_cn";
    now.s3.s3BucketName = "other-bucket";

    const copy = JSON.stringify(now);
    const next = draft.applyTo(now);
    assert.equal(JSON.stringify(now), copy, "the input is not modified");
    assert.deepEqual(next, {
      ...now,
      syncDirection: "pull",
      s3: { ...now.s3, s3Region: "fake-region-1" },
    });
  });

  it("drops what the edit dropped", () => {
    const settings = saved();
    settings.s3.s3AccessKeyIDSecretName = "an-old-name";
    const draft = new SettingsDraft(settings);
    linkSecret(draft.values, "s3Key", "another-key");
    const next = draft.applyTo(settings);
    assert.equal(next.s3.s3KeySecretName, "another-key");
    assert.equal("s3AccessKeyIDSecretName" in next.s3, false);
  });

  it("goes on with the saved settings, in the same objects", () => {
    const settings = saved();
    const draft = new SettingsDraft(settings);
    const { values } = draft;
    const { s3 } = values;
    values.syncDirection = "push";
    s3.s3Region = "fake-region-1";
    const next = draft.applyTo(settings);
    next.lang = "zh_cn";
    draft.restart(next);
    assert.equal(draft.isChanged, false);
    assert.deepEqual(draft.values, next);
    // the fields on the screen still write into these
    assert.equal(draft.values, values);
    assert.equal(draft.values.s3, s3);
    s3.s3Region = "fake-region-2";
    assert.equal(draft.isChanged, true);
    assert.equal(next.s3.s3Region, "fake-region-1");
  });

  it("keeps what is edited while the changes are being saved", () => {
    const settings = saved();
    const draft = new SettingsDraft(settings);
    draft.values.syncDirection = "push";
    const saving = draft.startSaving(settings);
    assert.equal(saving.next.syncDirection, "push");
    // on their way: nothing is left to ask the user about
    assert.equal(draft.isChanged, false);

    draft.values.s3.s3Region = "fake-region-1";
    assert.equal(draft.isChanged, true);
    assert.deepEqual(draft.applyTo(saving.next), {
      ...saving.next,
      s3: { ...saving.next.s3, s3Region: "fake-region-1" },
    });
    assert.equal(saving.next.s3.s3Region, "");
  });

  it("has all changes again when saving them failed", () => {
    const settings = saved();
    const draft = new SettingsDraft(settings);
    draft.values.syncDirection = "push";
    const saving = draft.startSaving(settings);
    draft.values.s3.s3Region = "fake-region-1";
    saving.failed();
    assert.equal(draft.isChanged, true);
    assert.deepEqual(draft.applyTo(settings), {
      ...settings,
      syncDirection: "push",
      s3: { ...settings.s3, s3Region: "fake-region-1" },
    });
  });

  it("does not bring back what was discarded when saving fails afterwards", () => {
    const settings = saved();
    const draft = new SettingsDraft(settings);
    draft.values.syncDirection = "push";
    const saving = draft.startSaving(settings);
    draft.values.s3.s3Region = "fake-region-1";
    draft.restart(saving.next);
    saving.failed();
    assert.deepEqual(draft.applyTo(settings), {
      ...settings,
      syncDirection: "push",
    });
  });

  it("shows what else was changed in the settings, once they are saved", () => {
    const draft = new SettingsDraft(saved());
    draft.values.syncDirection = "push";
    const now = saved();
    now.lang = "zh_cn";
    const { next } = draft.startSaving(now);
    assert.equal(next.lang, "zh_cn");
    assert.deepEqual(draft.values, next);
    assert.equal(draft.isChanged, false);
  });

  it("an import replaces what it copies, and leaves the other changes to be saved", () => {
    const draft = new SettingsDraft(saved());
    draft.values.syncDirection = "push";
    draft.values.s3.s3Region = "fake-region-1";
    linkSecret(draft.values, "s3Key", "chosen-key");
    linkSecret(draft.values, "password", "chosen-password");
    draft.values.currLogLevel = "debug";

    const imported = saved();
    imported.syncDirection = "pull";
    imported.s3.s3Region = "fake-region-2";
    draft.restart(imported, (key) => !isTransferable(key));
    assert.equal(draft.values.syncDirection, "pull");
    assert.equal(draft.values.s3.s3Region, "fake-region-2");
    assert.equal(draft.values.s3.s3KeySecretName, "chosen-key");
    assert.equal(draft.values.passwordSecretName, "chosen-password");
    assert.equal(draft.values.currLogLevel, "debug");
    assert.equal(draft.isChanged, true);
    assert.deepEqual(draft.applyTo(imported), {
      ...imported,
      currLogLevel: "debug",
      passwordSecretName: "chosen-password",
      s3: { ...imported.s3, s3KeySecretName: "chosen-key" },
    });
  });
});
