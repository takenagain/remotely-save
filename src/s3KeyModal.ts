/**
 * The dialog behind the "S3 key" setting: add, edit or choose the one entry in
 * Obsidian's keychain that holds the key ID and the secret access key.
 *
 * Obsidian's own dialog for secrets can only hold a single value.
 */

import { type App, Modal, Setting, type TextComponent } from "obsidian";
import type { TransItemType } from "./i18n";
import type RemotelySavePlugin from "./main"; // unavoidable
import {
  DEFAULT_SECRET_NAMES,
  type SecretStore,
  chooseSecretName,
  decodeS3Key,
  encodeS3Key,
  freeSecretName,
  isValidSecretName,
  linkSecret,
  listS3Keys,
  maskKeyId,
  writeS3Key,
} from "./secrets";
import { hideTextValue } from "./settingsPasswordField";

/** "choose": the saved S3 keys; "add": a new one; "edit": the one with this name. */
export type S3KeyModalView =
  | { kind: "choose" }
  | { kind: "add" }
  | { kind: "edit"; name: string };

export class S3KeyModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: RemotelySavePlugin,
    private readonly store: SecretStore,
    private readonly start: S3KeyModalView,
    /** Called after another key was chosen, or the chosen one was changed. */
    private readonly onChanged: () => void
  ) {
    super(app);
  }

  onOpen() {
    this.contentEl.addClass("remotely-save-modal");
    this.show(this.start);
  }

  onClose() {
    this.contentEl.empty();
  }

  private t(x: TransItemType, vars?: any) {
    return this.plugin.i18n.t(x, vars);
  }

  private get currentName() {
    return this.plugin.settings.s3.s3KeySecretName ?? "";
  }

  private show(view: S3KeyModalView) {
    this.contentEl.empty();
    if (view.kind === "choose") {
      this.renderChoice();
    } else {
      this.renderForm(view.kind === "edit" ? view.name : undefined);
    }
  }

  /** Back to the list, if that is where the user came from. */
  private leaveForm() {
    if (this.start.kind === "choose") {
      this.show(this.start);
    } else {
      this.close();
    }
  }

  private async use(name: string) {
    linkSecret(this.plugin.settings, "s3Key", name);
    await this.plugin.saveSettings();
    this.close();
    this.onChanged();
  }

  private renderChoice() {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: this.t("s3key_title_choose") });
    for (const { name, accessKeyId } of listS3Keys(this.store)) {
      const isCurrent = name === this.currentName;
      new Setting(contentEl)
        .setName(name)
        .setDesc(`${this.t("s3key_keyid")}: ${maskKeyId(accessKeyId)}`)
        .addButton((button) =>
          button
            .setButtonText(this.t("s3key_edit"))
            .onClick(() => this.show({ kind: "edit", name }))
        )
        .addButton((button) => {
          button
            .setButtonText(this.t(isCurrent ? "s3key_in_use" : "s3key_use"))
            .setDisabled(isCurrent)
            .onClick(() => this.use(name));
          if (!isCurrent) {
            button.setCta();
          }
        });
    }
    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(this.t("s3key_add"))
          .onClick(() => this.show({ kind: "add" }))
      )
      .addButton((button) =>
        button.setButtonText(this.t("goback")).onClick(() => this.close())
      );
  }

  /** `editName` undefined adds a new key. */
  private renderForm(editName: string | undefined) {
    const { contentEl, store } = this;
    const before =
      editName === undefined
        ? undefined
        : decodeS3Key(store.getSecret(editName));

    contentEl.createEl("h2", {
      text: this.t(
        editName === undefined ? "s3key_title_add" : "s3key_title_edit"
      ),
    });
    contentEl.createEl("p", {
      text: this.t("s3key_intro"),
      cls: "setting-item-description",
    });

    let name = editName ?? freeSecretName(store, DEFAULT_SECRET_NAMES.s3Key);
    let keyId = before?.accessKeyId ?? "";
    let secret = "";

    // filled in by save(), and moved under the fields below
    const errorEl = contentEl.createEl("p", {
      cls: "remotely-save-form-error",
      attr: { role: "alert" },
    });

    const problem = (): string | undefined => {
      if (editName === undefined) {
        if (!isValidSecretName(name)) {
          return this.t("s3key_error_name");
        }
        // Not taken when it holds this very key: Save was clicked twice.
        const value = encodeS3Key({
          accessKeyId: keyId,
          secretAccessKey: secret,
        });
        if (chooseSecretName(store, name, value).name !== name) {
          return this.t("s3key_error_taken", { name });
        }
      }
      if (keyId === "") {
        return this.t("s3key_error_keyid");
      }
      if (secret === "" && keyId !== before?.accessKeyId) {
        return this.t("s3key_error_secret");
      }
      return undefined;
    };

    const save = async () => {
      let error = problem();
      if (error === undefined) {
        try {
          writeS3Key(store, name, {
            accessKeyId: keyId,
            secretAccessKey:
              secret !== "" ? secret : before?.secretAccessKey ?? "",
          });
        } catch (e) {
          error = this.t("s3key_error_store", {
            message: (e as Error)?.message ?? String(e),
          });
        }
      }
      if (error !== undefined) {
        errorEl.setText(error);
        return;
      }
      if (editName !== undefined && editName !== this.currentName) {
        // changed another key than the one in use
        this.leaveForm();
        return;
      }
      await this.use(name);
    };

    const setUpField = (text: TextComponent, set: (val: string) => void) => {
      text.inputEl.setAttribute("autocapitalize", "off");
      text.inputEl.setAttribute("autocomplete", "off");
      text.inputEl.setAttribute("autocorrect", "off");
      text.inputEl.setAttribute("spellcheck", "false");
      text.onChange((value) => {
        set(value.trim());
        errorEl.setText("");
      });
      text.inputEl.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter" && !evt.isComposing) {
          evt.preventDefault();
          void save();
        }
      });
    };

    const nameSetting = new Setting(contentEl).setName(this.t("s3key_name"));
    if (editName === undefined) {
      nameSetting
        .setDesc(this.t("s3key_name_desc"))
        .setClass("remotely-save-wide")
        .addText((text) => {
          text.setValue(name);
          setUpField(text, (value) => {
            name = value;
          });
        });
    } else {
      nameSetting.controlEl.createSpan({
        text: editName,
        cls: "remotely-save-s3-key-current",
      });
    }

    new Setting(contentEl)
      .setName(this.t("s3key_keyid"))
      .setDesc(this.t("s3key_keyid_desc"))
      .setClass("remotely-save-wide")
      .addText((text) => {
        text.setValue(keyId);
        setUpField(text, (value) => {
          keyId = value;
        });
        window.setTimeout(() => text.inputEl.focus(), 0);
      });

    new Setting(contentEl)
      .setName(this.t("s3key_secret"))
      .setDesc(this.t("s3key_secret_desc"))
      .setClass("remotely-save-wide")
      .addText((text) => {
        hideTextValue(text, {
          show: this.t("s3key_secret_show"),
          hide: this.t("s3key_secret_hide"),
        });
        if (before !== undefined) {
          text.setPlaceholder(this.t("s3key_secret_unchanged"));
        }
        setUpField(text, (value) => {
          secret = value;
        });
      });

    contentEl.appendChild(errorEl);
    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(this.t("s3key_save")).setCta().onClick(save)
      )
      .addButton((button) =>
        button.setButtonText(this.t("goback")).onClick(() => this.leaveForm())
      );
  }
}
