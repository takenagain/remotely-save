/**
 * Export and import of settings between devices: the dialog opened from the
 * settings header, and the confirmation shown before any import is applied
 * (from that dialog, or from a scanned QR code / opened link).
 */

import { type App, Modal, Notice, Setting } from "obsidian";
import type { TransItemType } from "./i18n";
import {
  type SettingsLinkContent,
  applySettingsLink,
  applySettingsLinkWithSecrets,
  exportSettingsLinkAndQrCode,
  listChangedTransferableSettings,
  parseSettingsLinkText,
  settingsForImportComparison,
} from "./importExport";
import type RemotelySavePlugin from "./main"; // unavoidable

/** Label of each transferable setting, for the import summary. */
const CHANGED_SETTING_LABELS: Record<string, TransItemType> = {
  "s3.s3Endpoint": "settings_s3_endpoint",
  "s3.s3Region": "settings_s3_region",
  "s3.s3BucketName": "settings_s3_bucketname",
  // one entry for the user
  "s3.s3AccessKeyID": "settings_s3_key",
  "s3.s3SecretAccessKey": "settings_s3_key",
  "s3.remotePrefix": "settings_remoteprefix",
  "s3.forcePathStyle": "settings_s3_urlstyle",
  "s3.reverseProxyNoSignUrl": "settings_s3_reverse_proxy_no_sign_url",
  password: "settings_password",
  encryptionMethod: "settings_encryptionmethod",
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

const addSecretsWarning = (
  parent: HTMLElement,
  t: (x: TransItemType) => string
) => {
  parent.createEl("p", {
    text: t("modal_transfer_warning"),
    cls: "remotely-save-warning",
  });
};

/**
 * Asks before applying settings from a link, and lists what would change.
 * Every import goes through here: a link can be opened by any app or web page.
 */
export class ImportSettingsModal extends Modal {
  readonly plugin: RemotelySavePlugin;
  readonly link: SettingsLinkContent;
  readonly onImported?: () => void;

  constructor(
    app: App,
    plugin: RemotelySavePlugin,
    link: SettingsLinkContent,
    onImported?: () => void
  ) {
    super(app);
    this.plugin = plugin;
    this.link = link;
    this.onImported = onImported;
  }

  onOpen() {
    const { contentEl } = this;
    const t = (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars);

    // Compared by value: the secrets of both sides are read from the keychain.
    const store = this.plugin.getSecretStore();
    const changed = listChangedTransferableSettings(
      settingsForImportComparison(this.plugin.settings, store),
      settingsForImportComparison(
        applySettingsLink(this.plugin.settings, this.link),
        store
      )
    );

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

    if (changed.length === 0) {
      contentEl.createEl("p", { text: t("modal_import_nochanges") });
    } else {
      contentEl.createEl("p", { text: t("modal_import_changes") });
      const ul = contentEl.createEl("ul");
      const labels = changed.map((key) => {
        const label = CHANGED_SETTING_LABELS[key];
        return label !== undefined ? t(label) : key;
      });
      for (const text of new Set(labels)) {
        ul.createEl("li", { text });
      }
    }

    contentEl.createEl("p", { text: t("modal_import_firstsync") });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_import_confirm"));
        button.setCta();
        button.setDisabled(changed.length === 0);
        button.onClick(async () => {
          // The imported secret values go into this device's keychain.
          const { settings, failures } = applySettingsLinkWithSecrets(
            this.plugin.settings,
            this.link,
            this.plugin.getSecretStore()
          );
          this.plugin.settings = settings;
          await this.plugin.saveSettings();
          new Notice(
            t("modal_import_done", { manifestName: this.plugin.manifest.name })
          );
          this.plugin.reportSecretMigrationFailures(failures);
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
  readonly plugin: RemotelySavePlugin;
  readonly onImported: () => void;

  constructor(app: App, plugin: RemotelySavePlugin, onImported: () => void) {
    super(app);
    this.plugin = plugin;
    this.onImported = onImported;
  }

  onOpen() {
    const { contentEl } = this;
    const t = (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars);

    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("modal_transfer_title") });
    addSecretsWarning(contentEl, t);

    // Export
    new Setting(contentEl).setName(t("modal_transfer_export")).setHeading();
    contentEl.createEl("p", {
      text: t("modal_transfer_export_desc"),
      cls: "setting-item-description",
    });
    const qrDiv = contentEl.createDiv({ cls: "remotely-save-qrcode" });
    // The link carries the secret values, read from the keychain now.
    // A secret that cannot be read stops the export: a link without it
    // would clear it on the other device.
    const exportLink = async () => {
      try {
        return await exportSettingsLinkAndQrCode(
          this.plugin.settings,
          this.app.vault.getName(),
          this.plugin.getSecretStore()
        );
      } catch (e) {
        const msg = this.plugin.describeSecretError(e);
        if (msg === undefined) {
          throw e;
        }
        new Notice(msg, 15 * 1000);
        return undefined;
      }
    };
    new Setting(contentEl)
      .setClass("remotely-save-transfer-buttons")
      .addButton((button) => {
        // The QR code shows the secrets on screen: only on request.
        button.setButtonText(t("modal_transfer_show_qr"));
        button.onClick(async () => {
          const exported = await exportLink();
          if (exported === undefined) {
            return;
          }
          const { imgUri } = exported;
          qrDiv.empty();
          qrDiv.createEl("img", {
            cls: "remotely-save-qrcode-img",
            attr: { src: imgUri, alt: t("modal_transfer_qr_alt") },
          });
          button.buttonEl.hide();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("modal_transfer_copy"));
        button.onClick(async () => {
          const exported = await exportLink();
          if (exported === undefined) {
            return;
          }
          await navigator.clipboard.writeText(exported.rawUri);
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
      new ImportSettingsModal(this.app, this.plugin, parsed.result, () => {
        this.close();
        this.onImported();
      }).open();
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
