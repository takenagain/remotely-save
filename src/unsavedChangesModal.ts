import { type App, Modal, Setting } from "obsidian";
import type { TransItemType } from "./i18n";

export type UnsavedChangesChoice = "save" | "discard" | "back";

/**
 * Shown when the settings are left with changes that are not saved. Obsidian cannot be kept from
 * closing them, so "back" (also Esc, or a click beside the dialog) has to open them again.
 */
export class UnsavedChangesModal extends Modal {
  private choice: UnsavedChangesChoice = "back";

  constructor(
    app: App,
    private readonly t: (x: TransItemType) => string,
    private readonly onChoice: (choice: UnsavedChangesChoice) => void
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, t } = this;
    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("modal_unsaved_title") });
    contentEl.createEl("p", { text: t("modal_unsaved_desc") });
    const choose = (choice: UnsavedChangesChoice) => () => {
      this.choice = choice;
      this.close();
    };
    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(t("settings_save"))
          .setCta()
          .onClick(choose("save"))
      )
      .addButton((button) =>
        button
          .setButtonText(t("modal_unsaved_discard"))
          .setWarning()
          .onClick(choose("discard"))
      )
      .addButton((button) =>
        button.setButtonText(t("goback")).onClick(choose("back"))
      );
  }

  onClose() {
    this.contentEl.empty();
    this.onChoice(this.choice);
  }
}
