/**
 * Export and import of settings between devices: the dialog opened from the
 * settings header, and the confirmation shown before any import is applied
 * (from that dialog, or from a scanned QR code / opened link).
 */

import isEqual from "lodash/isEqual";
import { type App, Modal, Notice, Setting } from "obsidian";
import type { TransItemType } from "./i18n";
import {
  type SettingsLinkContent,
  type TransferableSetting,
  applySettingsLink,
  buildSettingsLink,
  listChangedTransferableSettings,
  parseSettingsLinkText,
  settingsLinkToQrCode,
} from "./importExport";
import type RemotelySavePlugin from "./main"; // unavoidable
import { listMissingSecrets } from "./secrets";

/** Label of each transferable setting, for the import summary. */
const SETTING_LABELS: Record<TransferableSetting, TransItemType> = {
  "s3.s3Endpoint": "settings_s3_endpoint",
  "s3.s3Region": "settings_s3_region",
  "s3.s3BucketName": "settings_s3_bucketname",
  "s3.remotePrefix": "settings_remoteprefix",
  "s3.forcePathStyle": "settings_s3_urlstyle",
  "s3.reverseProxyNoSignUrl": "settings_s3_reverse_proxy_no_sign_url",
  syncDirection: "settings_syncmode",
  autoRunEveryMilliseconds: "settings_autorun",
  initRunAfterMilliseconds: "settings_runoncestartup",
  syncOnSaveAfterMilliseconds: "settings_synconsave",
  enableStatusBarInfo: "settings_enablestatusbar_info",
  conflictAction: "settings_conflictaction",
  protectModifyPercentage: "settings_protectmodifypercentage",
  deleteToWhere: "settings_deletetowhere",
  concurrency: "settings_concurrency",
  skipSizeLargerThan: "settings_skiplargefiles",
  ignorePaths: "settings_ignorepaths",
  syncHiddenFolders: "settings_synchiddenfolders",
  syncConfigDir: "settings_configdir",
};

/**
 * Asks before applying settings from a link, and lists what would change and
 * what this device still needs. Every import goes through here: a link can be
 * opened by any app or web page.
 */
export class ImportSettingsModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: RemotelySavePlugin,
    private readonly link: SettingsLinkContent,
    private readonly onImported?: () => void
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, plugin } = this;
    const t = (x: TransItemType, vars?: any) => plugin.i18n.t(x, vars);

    const before = plugin.shownSettings;
    const after = applySettingsLink(before, this.link);
    const changes = listChangedTransferableSettings(before, after).map((key) =>
      t(SETTING_LABELS[key])
    );
    const missingSecrets = listMissingSecrets(after, plugin.getSecretStore());
    const missing = missingSecrets.map((field) =>
      plugin.secretFieldLabel(field)
    );
    if (
      after.passwordSecretName !== before.passwordSecretName &&
      !missingSecrets.includes("password")
    ) {
      // left in the keychain from an earlier use: it may not be the right one
      changes.push(
        t("modal_import_password_found", { name: after.passwordSecretName })
      );
    }
    const addList = (intro: string, items: string[]) => {
      if (items.length === 0) {
        return;
      }
      contentEl.createEl("p", { text: intro });
      const ul = contentEl.createEl("ul");
      for (const text of items) {
        ul.createEl("li", { text });
      }
    };

    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("modal_import_title") });

    const currentVault = this.app.vault.getName();
    const fromVault = this.link.fromVault;
    if (fromVault !== undefined && fromVault !== "") {
      contentEl.createEl("p", {
        text: t("modal_import_from", { vault: fromVault }),
      });
      if (fromVault !== currentVault) {
        contentEl.createEl("p", {
          text: t("modal_import_other_vault", { vault: currentVault }),
          cls: "remotely-save-warning",
        });
      }
    }

    const isUnchanged = isEqual(before, after);
    if (isUnchanged) {
      contentEl.createEl("p", { text: t("modal_import_nochanges") });
    }
    addList(t("modal_import_changes"), changes);
    addList(t("modal_import_missing"), missing);
    contentEl.createEl("p", { text: t("modal_import_firstsync") });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_import_confirm"));
        button.setCta();
        button.setDisabled(isUnchanged);
        button.onClick(async () => {
          await plugin.importSettings(this.link);
          const manifestName = plugin.manifest.name;
          if (missing.length === 0) {
            new Notice(t("modal_import_done", { manifestName }));
          } else {
            new Notice(
              t("modal_import_done_missing", {
                manifestName,
                secrets: missing.join(", "),
              }),
              15 * 1000
            );
          }
          this.close();
          this.onImported?.();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("goback"));
        button.onClick(() => this.close());
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * The dialog behind the header icon of the settings tab:
 * export as QR code or link, and import from a pasted link.
 */
export class SettingsTransferModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: RemotelySavePlugin
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, plugin } = this;
    const t = (x: TransItemType, vars?: any) => plugin.i18n.t(x, vars);

    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("modal_transfer_title") });

    // Export
    new Setting(contentEl).setName(t("modal_transfer_export")).setHeading();
    contentEl.createEl("p", {
      text: t("modal_transfer_export_desc"),
      cls: "setting-item-description",
    });
    const getLink = () =>
      buildSettingsLink(plugin.shownSettings, this.app.vault.getName());
    const exportButtons = new Setting(contentEl).setClass(
      "remotely-save-transfer-buttons"
    );
    // under the buttons, so that the one that shows the code also hides it
    const qrDiv = contentEl.createDiv({ cls: "remotely-save-qrcode" });
    exportButtons
      .addButton((button) => {
        const update = () =>
          button.setButtonText(
            t(
              qrDiv.hasChildNodes()
                ? "modal_transfer_hide_qr"
                : "modal_transfer_show_qr"
            )
          );
        update();
        button.onClick(async () => {
          if (qrDiv.hasChildNodes()) {
            qrDiv.empty();
            update();
            return;
          }
          const src = await settingsLinkToQrCode(getLink());
          qrDiv.empty();
          const img = qrDiv.createEl("img", {
            cls: "remotely-save-qrcode-img",
            attr: { src, alt: t("modal_transfer_qr_alt") },
          });
          // it has no size before
          img.onload = () => img.scrollIntoView({ block: "nearest" });
          update();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("modal_transfer_copy"));
        button.onClick(async () => {
          await navigator.clipboard.writeText(getLink());
          new Notice(t("modal_transfer_copied"));
        });
      });

    // Import
    new Setting(contentEl).setName(t("modal_transfer_import")).setHeading();
    contentEl.createEl("p", {
      text: t("modal_transfer_import_desc"),
      cls: "setting-item-description",
    });
    const pasteArea = contentEl.createEl("textarea", {
      cls: "remotely-save-import-field",
      attr: {
        rows: "3",
        placeholder: "obsidian://remotely-save?func=settings&...",
        spellcheck: "false",
        autocapitalize: "off",
        autocomplete: "off",
      },
    });

    const startImport = (text: string) => {
      if (text.trim() === "") {
        new Notice(t("modal_transfer_empty"));
        return;
      }
      const parsed = parseSettingsLinkText(text);
      if (parsed.status === "error") {
        new Notice(t(parsed.reason));
        return;
      }
      new ImportSettingsModal(this.app, plugin, parsed.result, () =>
        this.close()
      ).open();
    };

    new Setting(contentEl)
      .setClass("remotely-save-transfer-buttons")
      .addButton((button) => {
        button.setButtonText(t("modal_transfer_import_button"));
        button.onClick(() => startImport(pasteArea.value));
      })
      .addButton((button) => {
        button.setButtonText(t("modal_transfer_import_clipboard"));
        button.onClick(async () => {
          let text = "";
          try {
            text = await navigator.clipboard.readText();
          } catch (e) {
            new Notice(t("modal_transfer_clipboard_failed"));
            return;
          }
          startImport(text);
        });
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}
