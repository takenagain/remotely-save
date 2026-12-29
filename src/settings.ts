import {
  type App,
  ButtonComponent,
  ExtraButtonComponent,
  Notice,
  Platform,
  PluginSettingTab,
  SecretComponent,
  Setting,
  setIcon,
  type TextComponent,
} from "obsidian";
import type {
  ConflictActionType,
  RemotelySavePluginSettings,
  SyncModeType,
} from "./baseTypes";
import { messyConfigToNormal } from "./configPersist";
import { getClient } from "./fsGetter";
import { simpleTransRemotePrefix } from "./fsS3";
import type { TransItemType } from "./i18n";
import { isTransferable } from "./importExport";
import {
  clearAllSyncPlanRecords,
  destroyDBs,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
} from "./localdb";
import type RemotelySavePlugin from "./main"; // unavoidable
import { stringToFragment } from "./misc";
import {
  checkHiddenFolder,
  checkIgnorePattern,
  dropNeverSynced,
  unionSize,
} from "./pathPatterns";
import { S3KeyModal, type S3KeyModalView } from "./s3KeyModal";
import { RegionField } from "./s3Region";
import {
  decodeS3Key,
  hideSecretValues,
  linkSecret,
  listMissingSecrets,
  listS3Keys,
  maskKeyId,
  resolveS3Key,
  SecretResolutionError,
} from "./secrets";
import { SettingsDraft } from "./settingsDraft";
import { addHelp, addNameHelp } from "./settingsHelp";
import {
  asHiddenFolderList,
  CONFLICT_ACTIONS,
  SYNC_MODES,
  toEngineSettings,
} from "./settingsModel";
import {
  LocalFileIndex,
  PathListEditor,
  type PathListOptions,
} from "./settingsPathList";
import { SettingsTransferModal } from "./settingsTransfer";
import { ObsidianLocalStore } from "./sync/adapters/obsidianLocal";
import { errorMessage } from "./sync/errors";
import {
  type UnsavedChangesChoice,
  UnsavedChangesModal,
} from "./unsavedChangesModal";

/** What every section renderer needs. */
interface SettingsContext {
  app: App;
  plugin: RemotelySavePlugin;
  t: (x: TransItemType, vars?: any) => string;
  /**
   * The settings that the tab shows and changes. `plugin.settings` are the ones in use: they only
   * change when the user saves.
   */
  draft: RemotelySavePluginSettings;
  /** To be called after every change of the draft. */
  changed: () => void;
  /** Re-render the whole tab, e.g. after an import. */
  refresh: () => void;
  /** Applies the draft. */
  save: () => Promise<unknown>;
  /** Asks what to do with changes that are not saved. False when the user goes back to them. */
  settleChanges: () => Promise<boolean>;
  /** To be called when a setting of the connection changes: the last check says nothing any more. */
  connectionChanged: () => void;
}

/** Class for rows whose control is a text field: full width on narrow screens. */
const WIDE_ROW = "remotely-save-wide";
/** Class for rows whose control is a list: always under the label. */
const STACKED_ROW = "remotely-save-stacked";

const addSectionHeading = (parent: HTMLElement, text: string) =>
  new Setting(parent).setName(text).setHeading();

/** A setting with its explanation behind a "?" to the left of the controls added next. */
const addSetting = (parent: HTMLElement, name: string, help: string) =>
  addHelp(new Setting(parent).setName(name), help);

/**
 * A group of advanced settings that starts collapsed. Returns the element
 * the group's settings go into.
 */
const addCollapsibleGroup = (
  parent: HTMLElement,
  title: string,
  desc: string,
  cls = ""
) => {
  const details = parent.createEl("details", {
    cls: `remotely-save-group ${cls}`,
  });
  const summary = details.createEl("summary", {
    cls: "remotely-save-group-summary",
  });
  summary.createDiv({ text: title, cls: "remotely-save-group-title" });
  summary.createDiv({ text: desc, cls: "setting-item-description" });
  return details.createDiv({ cls: "remotely-save-group-body" });
};

const addEnableDisableDropdown = (
  ctx: SettingsContext,
  setting: Setting,
  key: "syncConfigDir" | "obfuscateSettingFile",
  onChanged?: () => void
) =>
  setting.addDropdown((dropdown) => {
    dropdown
      .addOption("disable", ctx.t("disable"))
      .addOption(
        "enable",
        ctx.t("settings_default_suffix", { value: ctx.t("enable") })
      )
      .setValue(ctx.draft[key] ? "enable" : "disable")
      .onChange((val) => {
        ctx.draft[key] = val === "enable";
        ctx.changed();
        onChanged?.();
      });
  });

//////////////////////////////////////////////////////////////////////////////
// Header
//////////////////////////////////////////////////////////////////////////////

const errorText = (e: unknown): string => {
  const several = (e as { errors?: unknown } | undefined)?.errors;
  if (Array.isArray(several)) {
    return several.map(errorText).join("\n");
  }
  if (e instanceof Error) {
    return e.name === "Error" ? e.message : `${e.name}: ${e.message}`;
  }
  return String(e);
};

/**
 * Lists the bucket, then writes, reads and deletes a small test file in it, with the settings as
 * they are on the screen: they can be checked before they are saved.
 * Returns what went wrong, or undefined.
 */
const checkConnectivity = async (
  ctx: SettingsContext
): Promise<string | undefined> => {
  const { plugin, app } = ctx;
  let keyId = "";
  let error: unknown;
  try {
    const resolved = plugin.getResolvedSettings(ctx.draft);
    keyId = resolved.s3.s3AccessKeyID;
    const client = getClient(resolved, app.vault.getName(), () =>
      plugin.saveSettings()
    );
    const ok = await client.checkConnect((e: unknown) => {
      error = e;
    });
    if (ok) {
      return undefined;
    }
  } catch (e) {
    const secretError = plugin.describeSecretError(e);
    if (secretError !== undefined) {
      return secretError;
    }
    error = e;
  }
  const message = errorText(error);
  // Storage services repeat the key ID in their messages, and a message like
  // this one ends up in screenshots.
  return keyId === "" ? message : message.split(keyId).join(maskKeyId(keyId));
};

/**
 * The title row: always visible (styles.css), with the button that saves the changes in the middle,
 * and the connectivity check and export/import at the end.
 */
const renderHeader = (
  ctx: SettingsContext,
  parent: HTMLElement,
  hasChanges: () => boolean
) => {
  const { t, plugin, app } = ctx;
  const header = parent.createDiv({ cls: "remotely-save-settings-header" });
  const row = header.createDiv({ cls: "remotely-save-settings-title-row" });
  const title = row.createDiv({
    text: plugin.manifest?.name ?? "Remotely Save",
    cls: "remotely-save-settings-title",
    attr: { role: "heading", "aria-level": "1", tabindex: "-1" },
  });
  const save = new ButtonComponent(row)
    .setClass("remotely-save-save")
    .setButtonText(t("settings_save"))
    .setCta();
  save.onClick(async () => {
    save.setDisabled(true);
    await ctx.save();
    save.setDisabled(false);
    // the button is gone now: the keyboard goes on from here, not from the top of the window
    const { activeElement, body } = save.buttonEl.ownerDocument;
    if (
      !hasChanges() &&
      (activeElement === save.buttonEl || activeElement === body)
    ) {
      title.focus({ preventScroll: true });
    }
  });
  // it keeps its place while there is nothing to save, or the row would move
  ctx.changed = () => save.buttonEl.toggleClass("is-hidden", !hasChanges());
  ctx.changed();

  const actions = row.createDiv({ cls: "remotely-save-settings-actions" });
  const statusEl = actions.createSpan({
    cls: "remotely-save-check-status",
    attr: { role: "status" },
  });

  const errorEl = header.createDiv({ cls: "remotely-save-check-error" });
  const errorTextEl = errorEl.createDiv({
    cls: "remotely-save-check-error-text",
  });
  new ExtraButtonComponent(errorEl)
    .setIcon("x")
    .setTooltip(t("settings_check_dismiss"))
    .onClick(() => errorEl.hide());
  errorEl.hide();

  const check = new ExtraButtonComponent(actions)
    .setIcon("plug-zap")
    .setTooltip(t("settings_check_tooltip"));
  const checkEl = check.extraSettingsEl;
  checkEl.addClass("remotely-save-check");
  const showState = (
    state: "running" | "ok" | "failed",
    icon: string,
    text: TransItemType
  ) => {
    check.setIcon(icon).setDisabled(state === "running");
    checkEl.dataset.state = state;
    statusEl.dataset.state = state;
    statusEl.setText(t(text));
  };
  let runs = 0;
  ctx.connectionChanged = () => {
    runs++; // a check that is still running says nothing either
    errorEl.hide();
    check.setIcon("plug-zap").setDisabled(false);
    delete checkEl.dataset.state;
    delete statusEl.dataset.state;
    statusEl.setText("");
  };
  check.onClick(async () => {
    const run = ++runs;
    errorEl.hide();
    showState("running", "loader-circle", "settings_check_running");
    const error = await checkConnectivity(ctx);
    if (run !== runs) {
      return;
    }
    if (error === undefined) {
      showState("ok", "circle-check", "settings_check_ok");
    } else {
      showState("failed", "circle-alert", "settings_check_failed");
      errorTextEl.setText(error);
      errorEl.show();
    }
  });

  new ExtraButtonComponent(actions)
    .setIcon("share")
    .setTooltip(t("settings_transfer_tooltip"))
    .onClick(() => {
      new SettingsTransferModal(app, plugin).open();
    });
};

//////////////////////////////////////////////////////////////////////////////
// S3 connection
//////////////////////////////////////////////////////////////////////////////

const renderS3ConnectionSection = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t } = ctx;
  const { s3 } = ctx.draft;

  // DESIGN.md 14.2: endpoint, bucket and prefix make up the remote identity.
  addNameHelp(
    addSectionHeading(parent, t("settings_section_s3")),
    t("settings_s3_intro")
  );

  const addS3Text = (
    name: string,
    help: string,
    placeholder: string,
    key: "s3Endpoint" | "s3Region" | "s3BucketName",
    onChanged?: (value: string) => void
  ) => {
    let field!: TextComponent;
    addSetting(parent, name, help)
      .setClass(WIDE_ROW)
      .addText((text) => {
        field = text;
        text.inputEl.setAttribute("autocapitalize", "off");
        text.inputEl.setAttribute("autocomplete", "off");
        text.inputEl.setAttribute("spellcheck", "false");
        text
          .setPlaceholder(placeholder)
          .setValue(s3[key])
          .onChange((value) => {
            s3[key] = value.trim();
            onChanged?.(s3[key]);
            ctx.connectionChanged();
            ctx.changed();
          });
      });
    return field;
  };

  const region = new RegionField(s3.s3Endpoint, s3.s3Region);
  addS3Text(
    t("settings_s3_endpoint"),
    t("settings_s3_endpoint_desc"),
    "s3.example.com",
    "s3Endpoint",
    (endpoint) => {
      s3.s3Region = region.endpointChanged(endpoint);
      regionText.setValue(s3.s3Region);
    }
  );
  const regionText = addS3Text(
    t("settings_s3_region"),
    t("settings_s3_region_desc"),
    "us-east-1",
    "s3Region",
    (value) => region.regionChanged(value)
  );
  addS3Text(
    t("settings_s3_bucketname"),
    t("settings_s3_bucketname_desc"),
    "",
    "s3BucketName"
  );
  renderS3KeySetting(ctx, parent);
};

/** The one keychain entry with the key ID and the secret access key. */
const renderS3KeySetting = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app, draft } = ctx;
  const setting = addSetting(
    parent,
    t("settings_s3_key"),
    t("settings_s3_key_desc")
  );
  setting.settingEl.addClass("remotely-save-s3-key");
  const store = plugin.getSecretStore();
  if (store === undefined) {
    setting.setDesc(t("settings_keychain_unavailable"));
    return;
  }
  const open = (view: S3KeyModalView) =>
    new S3KeyModal(app, t, store, view, draft, ctx.refresh).open();

  const name = draft.s3.s3KeySecretName ?? "";
  if (name !== "") {
    const current = setting.controlEl.createDiv({
      cls: "remotely-save-s3-key-current",
    });
    current.createDiv({ text: name });
    let detail: string;
    try {
      detail = maskKeyId(resolveS3Key(draft, store).accessKeyId);
      setting.addButton((button) =>
        button
          .setButtonText(t("s3key_edit"))
          .onClick(() => open({ kind: "edit", name }))
      );
    } catch (e) {
      if (!(e instanceof SecretResolutionError)) {
        throw e;
      }
      detail = t(
        e.reason === "missing"
          ? "settings_s3_key_missing"
          : "settings_s3_key_invalid"
      );
      current.addClass("is-invalid");
    }
    current.createDiv({
      text: detail,
      cls: "remotely-save-s3-key-detail",
    });
  }
  const hasSaved = listS3Keys(store).length > 0;
  setting.addButton((button) => {
    button
      .setButtonText(
        t(
          name !== ""
            ? "settings_s3_key_change"
            : hasSaved
              ? "settings_s3_key_choose"
              : "s3key_add"
        )
      )
      .onClick(() => open({ kind: hasSaved ? "choose" : "add" }));
    if (name === "") {
      button.setCta();
    }
  });
};

//////////////////////////////////////////////////////////////////////////////
// Sync basics
//////////////////////////////////////////////////////////////////////////////

const SYNC_MODE_LABELS: Record<SyncModeType, TransItemType> = {
  bidirectional: "settings_syncmode_bidirectional",
  pull: "settings_syncmode_pull",
  push: "settings_syncmode_push",
};

/** What a mode overwrites without asking. Always on the screen, not behind the "?". */
const SYNC_MODE_WARNINGS: Partial<Record<SyncModeType, TransItemType>> = {
  pull: "settings_syncmode_pull_warning",
  push: "settings_syncmode_push_warning",
};

/** Engine setting: the sync mode. */
const renderSyncModeSetting = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, draft } = ctx;
  const setting = addSetting(
    parent,
    t("settings_syncmode"),
    t("settings_syncmode_desc")
  );
  setting.settingEl.addClass("remotely-save-syncmode");
  const warningEl = setting.settingEl.createDiv({
    cls: "remotely-save-mode-warning",
    attr: { role: "status" },
  });
  const showWarning = () => {
    const warning = SYNC_MODE_WARNINGS[draft.syncDirection!];
    warningEl.empty();
    if (warning !== undefined) {
      setIcon(warningEl.createSpan(), "triangle-alert");
      warningEl.createDiv({ text: t(warning) });
    }
  };
  setting.addDropdown((dropdown) => {
    for (const mode of SYNC_MODES) {
      dropdown.addOption(mode, t(SYNC_MODE_LABELS[mode]));
    }
    dropdown.setValue(draft.syncDirection!).onChange((val) => {
      draft.syncDirection = val as SyncModeType;
      showWarning();
      ctx.changed();
    });
  });
  showWarning();
};

/** Why the chosen encryption password cannot be used, if it is another one than now. */
const passwordProblem = (
  plugin: RemotelySavePlugin,
  draft: RemotelySavePluginSettings
): string | undefined => {
  const name = draft.passwordSecretName ?? "";
  if (name === "" || name === plugin.settings.passwordSecretName) {
    return undefined;
  }
  const value = plugin.getSecretStore()?.getSecret(name) ?? null;
  const problem: TransItemType | undefined =
    value === null
      ? "secrets_error_missing"
      : value === ""
        ? "secrets_error_empty"
        : decodeS3Key(value) !== undefined
          ? "settings_password_is_s3_key"
          : undefined;
  return (
    problem &&
    plugin.i18n.t(problem, {
      pluginName: plugin.manifest.name,
      field: plugin.i18n.t("settings_password"),
      name,
    })
  );
};

/** The encryption password: an entry in Obsidian's keychain. */
const renderEncryptionPasswordSetting = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t, plugin, app, draft } = ctx;
  const setting = addSetting(
    parent,
    t("settings_password"),
    t("settings_password_secret_desc")
  );
  const store = plugin.getSecretStore();
  if (store === undefined) {
    setting.setDesc(t("settings_keychain_unavailable"));
    return;
  }
  const showMissing = () =>
    setting.setDesc(
      listMissingSecrets(draft, store).includes("password")
        ? t("settings_password_missing", {
            name: draft.passwordSecretName ?? "",
          })
        : ""
    );
  new SecretComponent(app, setting.controlEl)
    .setValue(draft.passwordSecretName ?? "")
    .onChange((value) => {
      linkSecret(draft, "password", value ?? "");
      showMissing();
      ctx.connectionChanged();
      ctx.changed();
    });
  showMissing();
};

const renderStatusBarSettings = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, draft } = ctx;

  // custom status bar items are not supported on mobile
  if (!Platform.isMobileApp) {
    addSetting(
      parent,
      t("settings_enablestatusbar_info"),
      t("settings_enablestatusbar_info_desc")
    ).addToggle((toggle) => {
      toggle.setValue(draft.enableStatusBarInfo ?? false).onChange((val) => {
        draft.enableStatusBarInfo = val;
        ctx.changed();
      });
    });
  }

  if (Platform.isMobile) {
    addSetting(
      parent,
      t("settings_enablemobilestatusbar"),
      t("settings_enablemobilestatusbar_desc")
    ).addToggle((toggle) => {
      toggle.setValue(draft.enableMobileStatusBar ?? false).onChange((val) => {
        draft.enableMobileStatusBar = val;
        ctx.changed();
      });
    });
  }
};

const renderSyncSection = (ctx: SettingsContext, parent: HTMLElement) => {
  addSectionHeading(parent, ctx.t("settings_section_sync"));
  renderSyncModeSetting(ctx, parent);
  renderEncryptionPasswordSetting(ctx, parent);
  renderStatusBarSettings(ctx, parent);
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: when to sync without being asked
//////////////////////////////////////////////////////////////////////////////

const renderAutomaticSyncGroup = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t, draft } = ctx;

  addSetting(
    parent,
    t("settings_autorun"),
    t("settings_autorun_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_autorun_notset"));
    dropdown.addOption(`${1000 * 60 * 1}`, t("settings_autorun_1min"));
    dropdown.addOption(`${1000 * 60 * 5}`, t("settings_autorun_5min"));
    dropdown.addOption(`${1000 * 60 * 10}`, t("settings_autorun_10min"));
    dropdown.addOption(`${1000 * 60 * 30}`, t("settings_autorun_30min"));

    dropdown.setValue(`${draft.autoRunEveryMilliseconds}`).onChange((val) => {
      draft.autoRunEveryMilliseconds = Number.parseInt(val);
      ctx.changed();
    });
  });

  addSetting(
    parent,
    t("settings_runoncestartup"),
    t("settings_runoncestartup_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_runoncestartup_notset"));
    dropdown.addOption(`${1000 * 1 * 1}`, t("settings_runoncestartup_1sec"));
    dropdown.addOption(
      `${1000 * 10 * 1}`,
      t("settings_default_suffix", {
        value: t("settings_runoncestartup_10sec"),
      })
    );
    dropdown.addOption(`${1000 * 30 * 1}`, t("settings_runoncestartup_30sec"));
    dropdown.setValue(`${draft.initRunAfterMilliseconds}`).onChange((val) => {
      draft.initRunAfterMilliseconds = Number.parseInt(val);
      ctx.changed();
    });
  });

  addSetting(
    parent,
    t("settings_synconsave"),
    t("settings_synconsave_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_synconsave_disable"));
    dropdown.addOption("1000", t("settings_synconsave_enable"));
    // for backward compatibility, we need to use a number representing seconds
    const syncOnSaveEnabled = (draft.syncOnSaveAfterMilliseconds ?? -1) > 0;
    dropdown
      .setValue(`${syncOnSaveEnabled ? "1000" : "-1"}`)
      .onChange((val) => {
        draft.syncOnSaveAfterMilliseconds = Number.parseInt(val);
        ctx.changed();
      });
  });
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: S3 storage and requests
//////////////////////////////////////////////////////////////////////////////

const renderRemoteStorageGroup = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t } = ctx;
  const { s3 } = ctx.draft;

  addSetting(
    parent,
    t("settings_remoteprefix"),
    t("settings_remoteprefix_desc")
  )
    .setClass(WIDE_ROW)
    .addText((text) => {
      text.inputEl.setAttribute("autocapitalize", "off");
      text.inputEl.setAttribute("spellcheck", "false");
      text
        .setPlaceholder("vault/")
        .setValue(s3.remotePrefix ?? "")
        .onChange((value) => {
          s3.remotePrefix = simpleTransRemotePrefix(value);
          ctx.connectionChanged();
          ctx.changed();
        });
      // the way it is going to be used
      text.inputEl.addEventListener("change", () =>
        text.setValue(s3.remotePrefix ?? "")
      );
    });

  // RClone Crypt is the only method: shown so that it can be looked up.
  addSetting(
    parent,
    t("settings_encryptionmethod"),
    t("settings_encryptionmethod_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("rclone-base64", t("settings_encryptionmethod_rclone"));
  });
};

const renderS3RequestGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t } = ctx;
  const { s3 } = ctx.draft;

  addSetting(
    parent,
    t("settings_s3_urlstyle"),
    t("settings_s3_urlstyle_desc")
  ).addDropdown((dropdown) => {
    dropdown
      .addOption("virtualHostedStyle", t("settings_s3_urlstyle_virtual"))
      .addOption("pathStyle", t("settings_s3_urlstyle_path"))
      .setValue(s3.forcePathStyle ? "pathStyle" : "virtualHostedStyle")
      .onChange((val) => {
        s3.forcePathStyle = val === "pathStyle";
        ctx.connectionChanged();
        ctx.changed();
      });
  });

  addSetting(
    parent,
    t("settings_s3_reverse_proxy_no_sign_url"),
    t("settings_s3_reverse_proxy_no_sign_url_desc")
  )
    .setClass(WIDE_ROW)
    .addText((text) =>
      text
        .setPlaceholder("")
        .setValue(s3.reverseProxyNoSignUrl ?? "")
        .onChange((value) => {
          s3.reverseProxyNoSignUrl = value.trim();
          ctx.connectionChanged();
          ctx.changed();
        })
    );
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: engine settings.
// Each group is rendered by its own function, so that a change in the sync
// engine's options (added, renamed or dropped) stays local to one function.
//////////////////////////////////////////////////////////////////////////////

const CONFLICT_ACTION_LABELS: Partial<
  Record<ConflictActionType, TransItemType>
> = {
  keep_newer: "settings_conflictaction_keep_newer",
  keep_larger: "settings_conflictaction_keep_larger",
};

/** Engine settings: conflicts, the mass-change guard, deletion, concurrency. */
const renderSyncBehaviourGroup = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t, draft } = ctx;

  addSetting(
    parent,
    t("settings_conflictaction"),
    t("settings_conflictaction_desc")
  ).addDropdown((dropdown) => {
    for (const action of CONFLICT_ACTIONS) {
      dropdown.addOption(action, t(CONFLICT_ACTION_LABELS[action]!));
    }
    dropdown.setValue(draft.conflictAction ?? "keep_newer").onChange((val) => {
      draft.conflictAction = val as ConflictActionType;
      ctx.changed();
    });
  });

  const guardSetting = addSetting(
    parent,
    t("settings_protectmodifypercentage"),
    t("settings_protectmodifypercentage_desc")
  );
  const guardCustomSetting = addSetting(
    parent,
    t("settings_protectmodifypercentage_customfield"),
    t("settings_protectmodifypercentage_customfield_desc")
  );

  const current = draft.protectModifyPercentage ?? 10;
  const isPreset = current % 10 === 0;
  guardCustomSetting.settingEl.toggleClass(
    "settings-percentage-custom-hide",
    isPreset
  );

  let guardCustomText: TextComponent | undefined;
  guardCustomSetting.addText((text) => {
    text.inputEl.type = "number";
    guardCustomText = text;
    text
      .setPlaceholder("0 ~ 100")
      .setValue(`${current}`)
      .onChange((val) => {
        const k = Number.parseFloat(val.trim());
        if (!Number.isNaN(k)) {
          draft.protectModifyPercentage = Math.min(100, Math.max(0, k));
          ctx.changed();
        }
      });
  });

  guardSetting.addDropdown((dropdown) => {
    for (let i = 0; i <= 100; i += 10) {
      let desc = `${i}`;
      if (i === 0) {
        desc = t("settings_protectmodifypercentage_000_desc");
      } else if (i === 10) {
        desc = t("settings_protectmodifypercentage_010_desc");
      } else if (i === 100) {
        desc = t("settings_protectmodifypercentage_100_desc");
      }
      dropdown.addOption(`${i}`, desc);
    }
    dropdown.addOption(
      "custom",
      t("settings_protectmodifypercentage_custom_desc")
    );
    dropdown.setValue(isPreset ? `${current}` : "custom").onChange((val) => {
      const k = Number.parseInt(val);
      if (val === "custom" || Number.isNaN(k)) {
        // nothing changes until the custom field does
        guardCustomSetting.settingEl.removeClass(
          "settings-percentage-custom-hide"
        );
      } else {
        draft.protectModifyPercentage = k;
        guardCustomSetting.settingEl.addClass(
          "settings-percentage-custom-hide"
        );
        (guardCustomText as TextComponent | undefined)?.setValue(`${k}`);
        ctx.changed();
      }
    });
  });

  addSetting(
    parent,
    t("settings_deletetowhere"),
    t("settings_deletetowhere_desc")
  ).addDropdown((dropdown) => {
    dropdown
      .addOption("system", t("settings_deletetowhere_system_trash"))
      .addOption(
        "obsidian",
        t("settings_default_suffix", {
          value: t("settings_deletetowhere_obsidian_trash"),
        })
      )
      .setValue(draft.deleteToWhere!)
      .onChange((val) => {
        draft.deleteToWhere = val as "system" | "obsidian";
        ctx.changed();
      });
  });

  addSetting(
    parent,
    t("settings_concurrency"),
    t("settings_concurrency_desc")
  ).addDropdown((dropdown) => {
    for (const n of [1, 2, 3, 5, 10, 15, 20]) {
      dropdown.addOption(
        `${n}`,
        n === 5 ? t("settings_default_suffix", { value: `${n}` }) : `${n}`
      );
    }
    dropdown.setValue(`${draft.concurrency}`).onChange((val) => {
      draft.concurrency = Number.parseInt(val);
      ctx.changed();
    });
  });
};

/** Engine settings: which files take part in the sync. */
const renderSyncScopeGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app, draft } = ctx;
  const configDir = app.vault.configDir;
  const where = { configDir, pluginId: plugin.manifest.id };

  // for the path lists below
  let indexed: string[] = [];
  const index = new LocalFileIndex(async () => {
    const settings = toEngineSettings(draft);
    indexed = settings.syncHiddenFolders ?? [];
    const store = new ObsidianLocalStore(app.vault, { ...settings, ...where });
    return dropNeverSynced(await store.listKeys(), settings, where);
  });
  // the files are only listed when someone looks
  parent.closest("details")?.addEventListener("toggle", (evt) => {
    if ((evt.target as HTMLDetailsElement).open) {
      void index.refresh();
    }
  });

  addEnableDisableDropdown(
    ctx,
    addSetting(
      parent,
      t("settings_configdir"),
      t("settings_configdir_desc", { configDir })
    ),
    "syncConfigDir",
    () => void index.refresh()
  );

  addSetting(
    parent,
    t("settings_skiplargefiles"),
    t("settings_skiplargefiles_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_skiplargefiles_notset"));
    for (const mb of [1, 5, 10, 20, 50, 100, 200, 500, 1000]) {
      dropdown.addOption(`${mb * 1000 * 1000}`, `${mb} MB`);
    }
    dropdown.setValue(`${draft.skipSizeLargerThan}`).onChange((val) => {
      draft.skipSizeLargerThan = Number.parseInt(val);
      ctx.changed();
    });
  });

  const addPathList = (
    name: string,
    help: string,
    list: Pick<
      PathListOptions,
      | "values"
      | "placeholder"
      | "addText"
      | "emptyText"
      | "check"
      | "describeError"
      | "summarize"
      | "onChange"
      | "onEntered"
    >
  ) => {
    const setting = addNameHelp(new Setting(parent).setName(name), help)
      .setClass(WIDE_ROW)
      .setClass(STACKED_ROW);
    new PathListEditor(setting.controlEl, {
      app,
      t,
      index,
      label: name,
      ...list,
    });
  };

  addPathList(t("settings_ignorepaths"), t("settings_ignorepaths_desc"), {
    values: draft.ignorePaths ?? [],
    placeholder: "^Archive/",
    addText: t("settings_ignorepaths_add"),
    emptyText: t("settings_ignorepaths_empty"),
    check: checkIgnorePattern,
    // Saved anyway: the engine refuses to sync with an invalid expression,
    // which is safer than syncing files that were meant to be ignored.
    describeError: (reason) => t("settings_ignorepaths_invalid", { reason }),
    summarize: (checks, total) =>
      t("settings_ignorepaths_summary", { count: unionSize(checks), total }),
    onChange: (values) => {
      draft.ignorePaths = values;
      ctx.changed();
    },
  });

  addPathList(
    t("settings_synchiddenfolders"),
    t("settings_synchiddenfolders_desc"),
    {
      values: draft.syncHiddenFolders ?? [],
      placeholder: ".folder",
      addText: t("settings_synchiddenfolders_add"),
      emptyText: t("settings_synchiddenfolders_empty"),
      check: (name, keys) =>
        checkHiddenFolder(
          name,
          // the files of a folder are only known once the index has it
          indexed.includes(asHiddenFolderList([name])[0]) ? keys : undefined
        ),
      describeError: () => t("settings_synchiddenfolders_invalid"),
      onChange: (values) => {
        draft.syncHiddenFolders = asHiddenFolderList(values);
        ctx.changed();
      },
      // the files of a new folder are not in the list yet
      onEntered: () => void index.refresh(),
    }
  );
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: debug tools
//////////////////////////////////////////////////////////////////////////////

const renderDebugGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, draft } = ctx;

  addSetting(
    parent,
    t("settings_debuglevel"),
    t("settings_debuglevel_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("info", "info");
    dropdown.addOption("debug", "debug");
    dropdown.setValue(draft.currLogLevel ?? "info").onChange((val) => {
      draft.currLogLevel = val;
      ctx.changed();
    });
  });

  addSetting(
    parent,
    t("settings_outputsettingsconsole"),
    t("settings_outputsettingsconsole_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_outputsettingsconsole_button"));
    button.onClick(async () => {
      const c = messyConfigToNormal(await plugin.loadData());
      console.info(hideSecretValues(c));
      new Notice(t("settings_outputsettingsconsole_notice"));
    });
  });

  addEnableDisableDropdown(
    ctx,
    addSetting(
      parent,
      t("settings_obfuscatesettingfile"),
      t("settings_obfuscatesettingfile_desc")
    ),
    "obfuscateSettingFile"
  );

  new Setting(parent)
    .setName(t("settings_viewconsolelog"))
    .setDesc(stringToFragment(t("settings_viewconsolelog_desc")));

  const syncPlansSetting = addNameHelp(
    new Setting(parent).setName(t("settings_syncplans")),
    t("settings_syncplans_desc")
  );
  syncPlansSetting.settingEl.addClass("setting-need-wrapping");
  const syncPlanButtons: [TransItemType, number, boolean][] = [
    ["settings_syncplans_button_5_only_change", 5, true],
    ["settings_syncplans_button_5", 5, false],
    ["settings_syncplans_button_all", -1, false],
  ];
  for (const [label, howMany, onlyChange] of syncPlanButtons) {
    syncPlansSetting.addButton((button) => {
      button.setButtonText(t(label));
      button.onClick(() => plugin.exportSyncPlans(howMany, onlyChange));
    });
  }

  addSetting(
    parent,
    t("settings_outputbasepathvaultid"),
    t("settings_outputbasepathvaultid_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_outputbasepathvaultid_button"));
    button.onClick(async () => {
      new Notice(plugin.getVaultBasePath());
      new Notice(plugin.vaultRandomID);
    });
  });
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: what deletes or resets something, at once
//////////////////////////////////////////////////////////////////////////////

const renderDangerGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;

  addSetting(
    parent,
    t("settings_delsyncplans"),
    t("settings_delsyncplans_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_delsyncplans_button"));
    button.setWarning();
    button.onClick(async () => {
      await clearAllSyncPlanRecords(plugin.db);
      new Notice(t("settings_delsyncplans_notice"));
    });
  });

  addSetting(
    parent,
    t("settings_resethistory"),
    t("settings_resethistory_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_resethistory_button"));
    button.setWarning();
    button.onClick(async () => {
      await plugin.resetSyncHistory();
    });
  });

  if (!Platform.isMobileApp) {
    addSetting(
      parent,
      t("settings_resetstatusbar_time"),
      t("settings_resetstatusbar_time_desc")
    ).addButton((button) => {
      button.setButtonText(t("settings_resetstatusbar_button"));
      button.setWarning();
      button.onClick(async () => {
        // reset last sync time
        await upsertLastSuccessSyncTimeByVault(
          plugin.db,
          plugin.vaultRandomID,
          -1
        );
        await upsertLastFailedSyncTimeByVault(
          plugin.db,
          plugin.vaultRandomID,
          -1
        );
        plugin.updateLastSyncMsg(null, null);
        new Notice(t("settings_resetstatusbar_notice"));
      });
    });
  }

  addSetting(
    parent,
    t("settings_resetcache"),
    t("settings_resetcache_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_resetcache_button"));
    button.setWarning();
    button.onClick(async () => {
      // the plugin stops here, and could not ask about them when the settings are closed
      if (!(await ctx.settleChanges())) {
        return;
      }
      await destroyDBs();
      new Notice(t("settings_resetcache_notice"));
      plugin.unload();
    });
  });
};

const renderAdvancedSection = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t } = ctx;
  addNameHelp(
    addSectionHeading(parent, t("settings_section_advanced")),
    t("settings_section_advanced_desc")
  );

  renderAutomaticSyncGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_automatic_sync"),
      t("settings_group_automatic_sync_desc")
    )
  );
  renderRemoteStorageGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_remote_storage"),
      t("settings_group_remote_storage_desc")
    )
  );
  renderS3RequestGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_s3_requests"),
      t("settings_group_s3_requests_desc")
    )
  );
  renderSyncBehaviourGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_sync_behaviour"),
      t("settings_group_sync_behaviour_desc")
    )
  );
  renderSyncScopeGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_sync_scope"),
      t("settings_group_sync_scope_desc")
    )
  );
  renderDebugGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_debug"),
      t("settings_group_debug_desc")
    )
  );
  renderDangerGroup(
    ctx,
    addCollapsibleGroup(
      parent,
      t("settings_group_danger"),
      t("settings_group_danger_desc"),
      "remotely-save-danger"
    )
  );
};

export class RemotelySaveSettingTab extends PluginSettingTab {
  readonly plugin: RemotelySavePlugin;
  /** The changes that are not saved yet. Kept while the user is asked what to do with them. */
  private draft?: SettingsDraft;

  constructor(app: App, plugin: RemotelySavePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /** The settings as they are on the screen, if there are changes that are not saved. */
  get editedSettings() {
    return this.draft?.isChanged ? this.draft.values : undefined;
  }

  display(): void {
    const { containerEl, plugin } = this;
    containerEl.empty();
    containerEl.addClass("remotely-save-settings");

    if (!this.draft?.isChanged) {
      this.draft = new SettingsDraft(plugin.settings);
    }
    const { draft } = this;
    const ctx: SettingsContext = {
      app: this.app,
      plugin,
      t: (x: TransItemType, vars?: any) => plugin.i18n.t(x, vars),
      draft: draft.values,
      changed: () => {}, // set by renderHeader()
      refresh: () => this.display(),
      save: async () => {
        await this.save();
        ctx.changed();
      },
      settleChanges: async () => {
        if (!draft.isChanged) {
          return true;
        }
        const settled = await this.settleChanges();
        if (settled) {
          this.display();
        }
        return settled;
      },
      connectionChanged: () => {}, // set by renderHeader()
    };

    renderHeader(ctx, containerEl, () => draft.isChanged);
    renderS3ConnectionSection(ctx, containerEl);
    renderSyncSection(ctx, containerEl);
    renderAdvancedSection(ctx, containerEl);
  }

  /** Applies the changes. False when that failed; they are still there then. */
  private async save(): Promise<boolean> {
    const { plugin, draft } = this;
    if (draft === undefined) {
      return true;
    }
    let problem = passwordProblem(plugin, draft.values);
    if (problem === undefined) {
      const { next, failed } = draft.startSaving(plugin.settings);
      try {
        await plugin.changeSettings(next);
        return true;
      } catch (e) {
        console.error(e);
        failed();
        problem = plugin.i18n.t("settings_save_failed", {
          pluginName: plugin.manifest.name,
          message: errorMessage(e),
        });
        if (this.draft !== draft && !this.draft?.isChanged) {
          // the page was left in the meantime
          this.draft = draft;
          this.reopen();
        }
      }
    }
    new Notice(problem, 15 * 1000);
    return false;
  }

  /** Asks what to do with the changes. False when they are still there: "go back", or not saved. */
  private async settleChanges(): Promise<boolean> {
    const choice = await new Promise<UnsavedChangesChoice>((resolve) => {
      new UnsavedChangesModal(
        this.app,
        (x) => this.plugin.i18n.t(x),
        resolve
      ).open();
    });
    if (choice === "discard") {
      // when a save is still running and fails, only its changes come back
      this.draft?.restart(this.plugin.settings);
    } else if (choice === "back" || !(await this.save())) {
      return false;
    }
    this.draft = undefined;
    return true;
  }

  /** Shows the settings after an import. It replaces the changes to the settings it brought. */
  showImported() {
    this.draft?.restart(this.plugin.settings, (key) => !isTransferable(key));
    if (this.containerEl.isConnected) {
      this.display();
    }
  }

  hide() {
    this.containerEl.empty();
    super.hide();
    // an update or the reset of the cache unloads the plugin: it can save nothing any more
    const isUnloaded = (this.plugin as any)._loaded === false;
    if (!this.draft?.isChanged || isUnloaded) {
      this.draft = undefined;
      return;
    }
    void this.settleChanges().then((settled) => {
      if (!settled) {
        this.reopen();
      }
    });
  }

  /** Back to this tab, whether the settings were closed or show another tab. */
  private reopen() {
    // not in the public API
    const { setting } = this.app as any;
    if (!setting.modalEl.isConnected) {
      setting.open();
    }
    if (setting.activeTab === this) {
      this.display();
    } else {
      setting.openTabById(this.plugin.manifest.id);
    }
  }
}
