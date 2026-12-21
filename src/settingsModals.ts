/**
 * Confirmation dialogs used by the settings tab.
 */

import { type App, Modal, Notice, Setting } from "obsidian";
import type { TransItemType } from "./i18n";
import type RemotelySavePlugin from "./main"; // unavoidable
import { stringToFragment } from "./misc";
import { hasEncryptionPassword } from "./secrets";

/**
 * The new password: a secret in Obsidian's keychain (its name, "" for no
 * password), or, without a keychain, the password itself.
 */
export type PasswordChange = { secretName: string } | { password: string };

export class PasswordModal extends Modal {
  plugin: RemotelySavePlugin;
  change: PasswordChange;
  encryptionMethodSetting: Setting;
  constructor(
    app: App,
    plugin: RemotelySavePlugin,
    change: PasswordChange,
    encryptionMethodSetting: Setting
  ) {
    super(app);
    this.plugin = plugin;
    this.change = change;
    this.encryptionMethodSetting = encryptionMethodSetting;
  }

  onOpen() {
    const { contentEl } = this;

    const t = (x: TransItemType, vars?: any) => {
      return this.plugin.i18n.t(x, vars);
    };

    contentEl.createEl("h2", { text: t("modal_password_title") });
    t("modal_password_shortdesc")
      .split("\n")
      .forEach((val) => {
        contentEl.createEl("p", {
          text: val,
        });
      });

    [
      t("modal_password_attn1"),
      t("modal_password_attn2"),
      t("modal_password_attn3"),
      t("modal_password_attn4"),
      t("modal_password_attn5"),
    ].forEach((val, idx) => {
      if (idx < 3) {
        contentEl.createEl("p", {
          text: val,
          cls: "password-disclaimer",
        });
      } else {
        contentEl.createEl("p", {
          text: val,
        });
      }
    });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_password_secondconfirm"));
        button.onClick(async () => {
          if ("secretName" in this.change) {
            this.plugin.settings.passwordSecretName = this.change.secretName;
            this.plugin.settings.password = "";
          } else {
            this.plugin.settings.password = this.change.password;
            this.plugin.settings.passwordSecretName = "";
          }
          this.encryptionMethodSetting.settingEl.toggleClass(
            "settings-encryption-method-hide",
            !hasEncryptionPassword(this.plugin.settings)
          );
          await this.plugin.saveSettings();
          new Notice(t("modal_password_notice"));
          this.close();
        });
        button.setClass("password-second-confirm");
      })
      .addButton((button) => {
        button.setButtonText(t("goback"));
        button.onClick(() => {
          this.close();
        });
      });
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export class EncryptionMethodModal extends Modal {
  plugin: RemotelySavePlugin;
  constructor(app: App, plugin: RemotelySavePlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;

    const t = (x: TransItemType, vars?: any) => {
      return this.plugin.i18n.t(x, vars);
    };

    contentEl.createEl("h2", { text: t("modal_encryptionmethod_title") });
    t("modal_encryptionmethod_shortdesc")
      .split("\n")
      .forEach((val) => {
        contentEl.createEl("p", {
          text: stringToFragment(val),
        });
      });

    new Setting(contentEl).addButton((button) => {
      button.setButtonText(t("confirm"));
      button.onClick(async () => {
        this.close();
      });
      button.setClass("encryptionmethod-second-confirm");
    });
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

/**
 * Confirms a change of the remote path prefix.
 *
 * Confirming also deletes this device's previous-sync records. The records
 * are kept per vault, not per prefix: syncing a new prefix against records of
 * the old one makes every file look deleted on the remote, and the sync then
 * deletes them locally.
 */
export class ChangeS3RemotePrefixModal extends Modal {
  readonly plugin: RemotelySavePlugin;
  readonly newRemotePrefix: string;
  readonly onChanged?: () => void;
  constructor(
    app: App,
    plugin: RemotelySavePlugin,
    newRemotePrefix: string,
    onChanged?: () => void
  ) {
    super(app);
    this.plugin = plugin;
    this.newRemotePrefix = newRemotePrefix;
    this.onChanged = onChanged;
  }

  onOpen() {
    const { contentEl } = this;

    const t = (x: TransItemType, vars?: any) => {
      return this.plugin.i18n.t(x, vars);
    };

    contentEl.createEl("h2", { text: t("modal_remoteprefix_s3_title") });
    t("modal_remoteprefix_s3_shortdesc")
      .split("\n")
      .forEach((val) => {
        contentEl.createEl("p", {
          text: val,
        });
      });

    contentEl.createEl("p", {
      text: t("modal_remoteprefix_s3_tosave", { prefix: this.newRemotePrefix }),
    });

    contentEl.createEl("p", {
      text: t("modal_remoteprefix_s3_clearhistory"),
      cls: "remotely-save-warning",
    });

    const isEmpty =
      this.newRemotePrefix === "" ||
      this.newRemotePrefix === this.app.vault.getName();

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(
          isEmpty
            ? t("modal_remoteprefix_s3_secondconfirm_empty")
            : t("modal_remoteprefix_s3_secondconfirm_change")
        );
        button.onClick(async () => {
          // in the settings, the value is reset to the special case ""
          this.plugin.settings.s3.remotePrefix = isEmpty
            ? ""
            : this.newRemotePrefix;
          await this.plugin.saveSettings();
          // The new prefix is a new remote identity, so the engine would start a first sync
          // anyway (S2); resetting now makes that explicit.
          await this.plugin.resetSyncHistory(false);
          new Notice(t("modal_remoteprefix_s3_notice"));
          this.close();
          this.onChanged?.();
        });
        button.setClass("remoteprefix-s3-second-confirm");
      })
      .addButton((button) => {
        button.setButtonText(t("goback"));
        button.onClick(() => {
          this.close();
        });
      });
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export class SyncConfigDirModal extends Modal {
  plugin: RemotelySavePlugin;
  saveDropdownFunc: () => void;
  constructor(
    app: App,
    plugin: RemotelySavePlugin,
    saveDropdownFunc: () => void
  ) {
    super(app);
    this.plugin = plugin;
    this.saveDropdownFunc = saveDropdownFunc;
  }

  async onOpen() {
    const { contentEl } = this;

    const t = (x: TransItemType, vars?: any) => {
      return this.plugin.i18n.t(x, vars);
    };

    t("modal_syncconfig_attn")
      .split("\n")
      .forEach((val) => {
        contentEl.createEl("p", {
          text: val,
        });
      });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_syncconfig_secondconfirm"));
        button.onClick(async () => {
          this.plugin.settings.syncConfigDir = true;
          await this.plugin.saveSettings();
          this.saveDropdownFunc();
          new Notice(t("modal_syncconfig_notice"));
          this.close();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("goback"));
        button.onClick(() => {
          this.close();
        });
      });
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}
