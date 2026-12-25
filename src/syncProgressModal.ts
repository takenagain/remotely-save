import { type App, Modal, Platform, Setting } from "obsidian";
import type { TransItemType } from "./i18n";
import { progressOf, type RunningSync } from "./syncProgress";

/** Shows how far a running sync is, and can stop it. It closes when the sync ends. */
export class SyncProgressModal extends Modal {
  private timer?: number;

  constructor(
    app: App,
    readonly t: (x: TransItemType, vars?: Record<string, string>) => string,
    readonly run: RunningSync,
    /** What started the sync, as in the status bar. */
    readonly source: string,
    readonly isRunning: () => boolean
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, run, t } = this;
    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("modal_progress_title") });
    const text = contentEl.createEl("p");
    const bar = contentEl.createEl("progress", {
      cls: "remotely-save-progress",
    });
    const file = contentEl.createEl("p", {
      cls: "setting-item-description remotely-save-progress-file",
    });
    contentEl.createEl("p", {
      text: t("modal_progress_since", {
        source: this.source,
        time: new Date(run.startedAtMs).toLocaleTimeString(),
      }),
    });
    contentEl.createEl("p", { text: t("modal_progress_desc") });
    if (Platform.isMobileApp) {
      contentEl.createEl("p", { text: t("modal_progress_mobile") });
    }
    const show = () => {
      if (!this.isRunning()) {
        this.close();
        return;
      }
      const now = progressOf(t, run);
      text.setText(now.text);
      if (now.total === undefined) {
        bar.removeAttribute("value"); // moves without a number
      } else {
        bar.max = Math.max(1, now.total);
        bar.value = now.done ?? 0;
      }
      file.setText(run.phase === "executing" ? (run.progress?.key ?? "") : "");
    };
    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_progress_stop"));
        button.setWarning();
        button.setDisabled(run.stopping);
        button.onClick(() => {
          run.stop();
          button.setDisabled(true);
          show();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("modal_progress_close"));
        button.onClick(() => this.close());
      });
    this.timer = window.setInterval(show, 500);
    show();
  }

  onClose() {
    window.clearInterval(this.timer);
    this.contentEl.empty();
  }
}
