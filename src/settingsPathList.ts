/**
 * The path lists of the settings screen ("Ignore paths", "Hidden folders to
 * sync"): one row per entry, each with its own check and the number of files
 * it covers on this device.
 */

import {
  type App,
  ButtonComponent,
  ExtraButtonComponent,
  Modal,
  Platform,
  TFile,
  setIcon,
} from "obsidian";
import type { TransItemType } from "./i18n";
import { type PathEntryCheck, splitPastedEntries } from "./pathPatterns";

type Translate = (x: TransItemType, vars?: any) => string;

/** Rows shown in the dialog with the files of an entry. */
const MAX_LISTED_FILES = 500;
/** Wait after the last keystroke before the files are counted again. */
const RECHECK_DELAY_MS = 250;

/**
 * The files on this device that a sync looks at, loaded once and shared by the
 * lists of the group.
 */
export class LocalFileIndex {
  /** undefined until loaded, or when the files could not be listed. */
  keys: string[] | undefined;
  failed = false;
  private runs = 0;
  private readonly listeners: (() => void)[] = [];

  constructor(private readonly load: () => Promise<string[]>) {}

  onUpdate(listener: () => void) {
    this.listeners.push(listener);
  }

  async refresh() {
    const run = ++this.runs;
    let keys: string[] | undefined;
    try {
      keys = await this.load();
    } catch (e) {
      console.error(e);
    }
    if (run !== this.runs) {
      // started again since, after a change of the settings
      return;
    }
    this.keys = keys;
    this.failed = keys === undefined;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

////////////////////////////////////////////////////////////////////////////////
// The files of an entry
////////////////////////////////////////////////////////////////////////////////

/**
 * How a file can be shown outside of the note editor: the system's file
 * manager on desktop, Obsidian's own file explorer elsewhere (which has no
 * hidden files). undefined when there is no way.
 */
const getRevealer = (
  app: App,
  key: string
): { label: TransItemType; reveal: () => void } | undefined => {
  // showInFolder, internalPlugins and setting are not in the public API.
  const a = app as any;
  if (Platform.isDesktopApp && typeof a.showInFolder === "function") {
    return {
      label: Platform.isMacOS ? "pathlist_reveal_mac" : "pathlist_reveal",
      reveal: () => a.showInFolder(key),
    };
  }
  const file = app.vault.getAbstractFileByPath(key);
  const explorer = a.internalPlugins?.getEnabledPluginById?.("file-explorer");
  if (
    !(file instanceof TFile) ||
    typeof explorer?.revealInFolder !== "function"
  ) {
    return undefined;
  }
  return {
    label: "pathlist_reveal_obsidian",
    reveal: () => {
      a.setting?.close?.();
      explorer.revealInFolder(file);
    },
  };
};

class MatchingFilesModal extends Modal {
  constructor(
    app: App,
    private readonly t: Translate,
    private readonly entry: string,
    private readonly keys: string[]
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, t, keys } = this;
    contentEl.addClass("remotely-save-modal");
    contentEl.createEl("h2", { text: t("pathlist_files_title") });
    contentEl.createEl("p", { cls: "remotely-save-path-code" }, (p) => {
      p.setText(this.entry);
    });
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text:
        keys.length > MAX_LISTED_FILES
          ? t("pathlist_files_first", {
              shown: MAX_LISTED_FILES,
              total: keys.length,
            })
          : fileCountText(t, keys.length),
    });
    const list = contentEl.createEl("ul", { cls: "remotely-save-path-files" });
    for (const key of keys.slice(0, MAX_LISTED_FILES)) {
      const item = list.createEl("li");
      const revealer = getRevealer(this.app, key);
      if (revealer === undefined) {
        item.setText(key);
        continue;
      }
      item.createEl("a", {
        text: key,
        href: "#",
        attr: { "aria-label": t(revealer.label) },
      }).onclick = (evt) => {
        evt.preventDefault();
        if (!Platform.isDesktopApp) {
          this.close();
        }
        revealer.reveal();
      };
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

const fileCountText = (t: Translate, n: number) =>
  n === 1 ? t("pathlist_files_one") : t("pathlist_files", { count: n });

////////////////////////////////////////////////////////////////////////////////
// The list editor
////////////////////////////////////////////////////////////////////////////////

export interface PathListOptions {
  app: App;
  t: Translate;
  index: LocalFileIndex;
  values: string[];
  /** Name of the list, for screen readers. */
  label: string;
  placeholder: string;
  addText: string;
  emptyText: string;
  /** Checks one entry that is not empty. */
  check: (value: string, keys: string[] | undefined) => PathEntryCheck;
  /** The text shown under an entry that cannot be used. */
  describeError: (error: string) => string;
  /** A line under the list about all entries together. */
  summarize?: (checks: PathEntryCheck[], total: number) => string;
  /** Saves the entries, in order, without empty ones. */
  save: (values: string[]) => Promise<void>;
}

interface Row {
  el: HTMLElement;
  input: HTMLInputElement;
  stateEl: HTMLElement;
  countEl: HTMLElement;
  errorEl: HTMLElement;
  check: PathEntryCheck;
}

/**
 * Entries are checked while typing, but saved only when a field is left (or
 * with Enter): an automatic sync must not run with a half-typed expression,
 * which could match far more than intended.
 */
export class PathListEditor {
  private rows: Row[] = [];
  private saved: string[];
  private readonly listEl: HTMLElement;
  private readonly summaryEl: HTMLElement;
  private recheckTimer?: number;

  constructor(
    parent: HTMLElement,
    private readonly options: PathListOptions
  ) {
    const { values, index, addText, label } = options;
    this.saved = [...values];
    const el = parent.createDiv({ cls: "remotely-save-path-list" });
    this.listEl = el.createDiv({
      cls: "remotely-save-path-rows",
      attr: { role: "list", "aria-label": label },
    });
    const footer = el.createDiv({ cls: "remotely-save-path-footer" });
    new ButtonComponent(footer).setButtonText(addText).onClick(() => {
      this.addRow("").input.focus();
      this.renderSummary();
    });
    this.summaryEl = footer.createDiv({ cls: "setting-item-description" });
    for (const value of values) {
      this.addRow(value);
    }
    this.renderSummary();
    index.onUpdate(() => this.checkAll());
  }

  /** Saves what is still being edited, for when the settings are closed. */
  async flush() {
    window.clearTimeout(this.recheckTimer);
    await this.save();
  }

  private values(): string[] {
    return this.rows.map((r) => r.input.value.trim()).filter((x) => x !== "");
  }

  private async save() {
    const values = this.values();
    if (
      values.length === this.saved.length &&
      values.every((v, i) => v === this.saved[i])
    ) {
      return;
    }
    this.saved = values;
    await this.options.save(values);
  }

  private addRow(value: string, after?: Row): Row {
    const { t, placeholder, label } = this.options;
    const el = this.listEl.createDiv({
      cls: "remotely-save-path-row",
      attr: { role: "listitem" },
    });
    const stateEl = el.createSpan({ cls: "remotely-save-path-state" });
    const input = el.createEl("input", {
      type: "text",
      placeholder,
      value,
      cls: "remotely-save-path-code",
      attr: {
        "aria-label": label,
        spellcheck: "false",
        autocapitalize: "off",
        autocomplete: "off",
        autocorrect: "off",
      },
    });
    const countEl = el.createSpan({ cls: "remotely-save-path-count" });
    new ExtraButtonComponent(el)
      .setIcon("x")
      .setTooltip(t("pathlist_remove"))
      .onClick(() => {
        this.removeRow(row);
        void this.save();
      });
    const errorEl = el.createDiv({ cls: "remotely-save-path-error" });
    const row: Row = { el, input, stateEl, countEl, errorEl, check: {} };

    input.addEventListener("input", () => {
      // the syntax at once, the files after a short pause
      this.checkRow(row, undefined);
      window.clearTimeout(this.recheckTimer);
      this.recheckTimer = window.setTimeout(
        () => this.checkAll(),
        RECHECK_DELAY_MS
      );
    });
    input.addEventListener("change", () => void this.save());
    input.addEventListener("blur", () => {
      if (input.value.trim() === "") {
        this.removeRow(row);
      }
    });
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.isComposing) {
        evt.preventDefault();
        if (input.value.trim() !== "") {
          // leaves this field, which saves it
          this.addRow("", row).input.focus();
          void this.save();
        }
      }
    });
    input.addEventListener("paste", (evt) => {
      const entries = splitPastedEntries(
        evt.clipboardData?.getData("text/plain") ?? ""
      );
      if (entries === undefined) {
        return;
      }
      // several lines: one entry each, instead of one long line
      evt.preventDefault();
      let last = row;
      if (input.value.trim() === "") {
        input.value = entries.shift()!;
      }
      for (const entry of entries) {
        last = this.addRow(entry, last);
      }
      last.input.focus();
      this.checkAll();
      void this.save();
    });

    const at = after === undefined ? -1 : this.rows.indexOf(after);
    if (at < 0) {
      this.rows.push(row);
    } else {
      this.rows[at].el.insertAdjacentElement("afterend", el);
      this.rows.splice(at + 1, 0, row);
    }
    this.checkRow(row, this.options.index.keys);
    return row;
  }

  private removeRow(row: Row) {
    const at = this.rows.indexOf(row);
    if (at < 0) {
      return;
    }
    // first: removing the element can fire another blur
    this.rows.splice(at, 1);
    row.el.remove();
    this.renderSummary();
  }

  private checkAll() {
    for (const row of this.rows) {
      this.checkRow(row, this.options.index.keys);
    }
    this.renderSummary();
  }

  private checkRow(row: Row, keys: string[] | undefined) {
    const { t, check, describeError, app } = this.options;
    const value = row.input.value.trim();
    row.check = value === "" ? {} : check(value, keys);
    const { error, matches } = row.check;

    row.el.toggleClass("is-invalid", error !== undefined);
    row.input.setAttribute("aria-invalid", `${error !== undefined}`);
    row.errorEl.setText(error === undefined ? "" : describeError(error));
    row.stateEl.empty();
    row.stateEl.removeAttribute("aria-label");
    row.countEl.empty();
    row.countEl.toggleClass("is-none", matches?.length === 0);
    if (value === "") {
      return;
    }
    if (error !== undefined) {
      setIcon(row.stateEl, "circle-alert");
      row.stateEl.setAttribute("aria-label", t("pathlist_state_invalid"));
      return;
    }
    setIcon(row.stateEl, "circle-check");
    row.stateEl.setAttribute("aria-label", t("pathlist_state_ok"));
    if (matches === undefined) {
      row.countEl.setText(this.options.index.failed ? "" : "…");
    } else if (matches.length === 0) {
      row.countEl.setText(fileCountText(t, 0));
    } else {
      row.countEl.createEl("a", {
        text: fileCountText(t, matches.length),
        href: "#",
        attr: { "aria-label": t("pathlist_files_show") },
      }).onclick = (evt) => {
        evt.preventDefault();
        new MatchingFilesModal(app, t, value, matches).open();
      };
    }
  }

  private renderSummary() {
    const { t, index, emptyText, summarize } = this.options;
    const total = index.keys?.length;
    let text = "";
    if (this.rows.length === 0) {
      text = emptyText;
    } else if (index.failed) {
      text = t("pathlist_failed");
    } else if (summarize !== undefined && total !== undefined) {
      text = summarize(
        this.rows.map((r) => r.check),
        total
      );
    }
    this.summaryEl.setText(text);
  }
}
