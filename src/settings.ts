import {
  type App,
  ExtraButtonComponent,
  Notice,
  Platform,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type TextComponent,
} from "obsidian";
import type { ConflictActionType, SyncModeType } from "./baseTypes";
import { messyConfigToNormal } from "./configPersist";
import { exportVaultSyncPlansToFiles } from "./debugMode";
import { getClient } from "./fsGetter";
import { simpleTransRemotePrefix } from "./fsS3";
import type { TransItemType } from "./i18n";
import {
  clearAllSyncPlanRecords,
  destroyDBs,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
} from "./localdb";
import type RemotelySavePlugin from "./main"; // unavoidable
import { changeMobileStatusBar, stringToFragment } from "./misc";
import {
  checkHiddenFolder,
  checkIgnorePattern,
  dropNeverSynced,
  unionSize,
} from "./pathPatterns";
import { S3KeyModal, type S3KeyModalView } from "./s3KeyModal";
import {
  SecretResolutionError,
  decodeS3Key,
  hideSecretValues,
  listMissingSecrets,
  listS3Keys,
  maskKeyId,
  resolveS3Key,
} from "./secrets";
import { addHelp, addNameHelp } from "./settingsHelp";
import {
  ChangeS3RemotePrefixModal,
  PasswordModal,
  SyncConfigDirModal,
} from "./settingsModals";
import {
  CONFLICT_ACTIONS,
  SYNC_MODES,
  asHiddenFolderList,
  toEngineSettings,
} from "./settingsModel";
import {
  LocalFileIndex,
  PathListEditor,
  type PathListOptions,
} from "./settingsPathList";
import { SettingsTransferModal } from "./settingsTransfer";
import { ObsidianLocalStore } from "./sync/adapters/obsidianLocal";

/** What every section renderer needs. */
interface SettingsContext {
  app: App;
  plugin: RemotelySavePlugin;
  t: (x: TransItemType, vars?: any) => string;
  /** Re-render the whole tab, e.g. after an import. */
  refresh: () => void;
  /** Run when the tab is closed or rendered again, to save what is still being edited. */
  onLeave: (callback: () => void) => void;
  /** To be called when a setting of the connection changes: the last check says nothing any more. */
  connectionChanged: () => void;
  /** Another encryption password is chosen, but not confirmed: it is not in use yet. */
  isPasswordUnconfirmed: boolean;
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
  desc: string
) => {
  const details = parent.createEl("details", { cls: "remotely-save-group" });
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
  get: () => boolean,
  set: (val: boolean) => Promise<void> | void
) =>
  setting.addDropdown((dropdown) => {
    dropdown
      .addOption("disable", ctx.t("disable"))
      .addOption("enable", ctx.t("enable"))
      .setValue(get() ? "enable" : "disable")
      .onChange(async (val) => {
        await set(val === "enable");
        await ctx.plugin.saveSettings();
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
 * Lists the bucket, then writes, reads and deletes a small test file in it.
 * Returns what went wrong, or undefined.
 */
const checkConnectivity = async (
  ctx: SettingsContext
): Promise<string | undefined> => {
  const { plugin, app } = ctx;
  let keyId = "";
  let error: unknown;
  try {
    const resolved = plugin.getResolvedSettings();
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
    if (
      ctx.isPasswordUnconfirmed &&
      e instanceof SecretResolutionError &&
      e.field === "password"
    ) {
      // not about the password in use, which is about to be replaced
      return ctx.t("settings_check_password_unconfirmed");
    }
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

/** The title row: always visible (styles.css), with the connectivity check and export/import. */
const renderHeader = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app } = ctx;
  const header = parent.createDiv({ cls: "remotely-save-settings-header" });
  const row = header.createDiv({ cls: "remotely-save-settings-title-row" });
  row.createDiv({
    text: plugin.manifest?.name ?? "Remotely Save",
    cls: "remotely-save-settings-title",
    attr: { role: "heading", "aria-level": "1" },
  });
  const statusEl = row.createSpan({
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

  const check = new ExtraButtonComponent(row)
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

  new ExtraButtonComponent(row)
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
  const { t, plugin } = ctx;
  const s3 = plugin.settings.s3;

  // DESIGN.md 14.2: endpoint, bucket and prefix make up the remote identity.
  addNameHelp(
    addSectionHeading(parent, t("settings_section_s3")),
    t("settings_s3_intro")
  );

  const addS3Text = (
    name: string,
    help: string,
    placeholder: string,
    get: () => string,
    set: (val: string) => void
  ) =>
    addSetting(parent, name, help)
      .setClass(WIDE_ROW)
      .addText((text) => {
        text.inputEl.setAttribute("autocapitalize", "off");
        text.inputEl.setAttribute("autocomplete", "off");
        text.inputEl.setAttribute("spellcheck", "false");
        text
          .setPlaceholder(placeholder)
          .setValue(get())
          .onChange(async (value) => {
            set(value.trim());
            ctx.connectionChanged();
            await plugin.saveSettings();
          });
      });

  addS3Text(
    t("settings_s3_endpoint"),
    t("settings_s3_endpoint_desc"),
    "s3.example.com",
    () => s3.s3Endpoint,
    (v) => {
      s3.s3Endpoint = v;
    }
  );
  addS3Text(
    t("settings_s3_region"),
    t("settings_s3_region_desc"),
    "us-east-1",
    () => s3.s3Region,
    (v) => {
      s3.s3Region = v;
    }
  );
  addS3Text(
    t("settings_s3_bucketname"),
    t("settings_s3_bucketname_desc"),
    "",
    () => s3.s3BucketName,
    (v) => {
      s3.s3BucketName = v;
    }
  );
  renderS3KeySetting(ctx, parent);
};

/** The one keychain entry with the key ID and the secret access key. */
const renderS3KeySetting = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app } = ctx;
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
    new S3KeyModal(app, plugin, store, view, ctx.refresh).open();

  const name = plugin.settings.s3.s3KeySecretName ?? "";
  if (name !== "") {
    const current = setting.controlEl.createDiv({
      cls: "remotely-save-s3-key-current",
    });
    current.createDiv({ text: name });
    let detail: string;
    try {
      detail = maskKeyId(resolveS3Key(plugin.settings, store).accessKeyId);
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

/** Engine setting: the sync mode. */
const renderSyncModeSetting = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;
  addSetting(
    parent,
    t("settings_syncmode"),
    t("settings_syncmode_desc")
  ).addDropdown((dropdown) => {
    for (const mode of SYNC_MODES) {
      dropdown.addOption(mode, t(SYNC_MODE_LABELS[mode]));
    }
    dropdown
      .setValue(plugin.settings.syncDirection ?? "bidirectional")
      .onChange(async (val) => {
        plugin.settings.syncDirection = val as SyncModeType;
        await plugin.saveSettings();
      });
  });
};

/**
 * The encryption password: an entry in Obsidian's keychain. Choosing another
 * one, or none, changes the password, so it is applied only after a
 * confirmation.
 */
const renderEncryptionPasswordSetting = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t, plugin, app } = ctx;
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

  const savedName = plugin.settings.passwordSecretName ?? "";
  let newSecretName = savedName;
  const confirmNewSecret = () => {
    if (newSecretName !== "") {
      const value = store.getSecret(newSecretName);
      const problem: TransItemType | undefined =
        value === null
          ? "secrets_error_missing"
          : value === ""
            ? "secrets_error_empty"
            : decodeS3Key(value) !== undefined
              ? "settings_password_is_s3_key"
              : undefined;
      if (problem !== undefined) {
        new Notice(
          t(problem, {
            pluginName: plugin.manifest.name,
            field: t("settings_password"),
            name: newSecretName,
          }),
          15 * 1000
        );
        return;
      }
    }
    new PasswordModal(app, plugin, newSecretName, ctx.refresh).open();
  };

  const secret = new SecretComponent(app, setting.controlEl).setValue(
    newSecretName
  );
  setting.addButton((button) => {
    const update = () => {
      ctx.isPasswordUnconfirmed = newSecretName !== savedName;
      // there is something to confirm only after another choice
      button.buttonEl.toggle(
        ctx.isPasswordUnconfirmed || plugin.settings.password !== ""
      );
      setting.setDesc(
        ctx.isPasswordUnconfirmed
          ? t("settings_password_unconfirmed")
          : listMissingSecrets(plugin.settings, store).includes("password")
            ? t("settings_password_missing", { name: savedName })
            : ""
      );
    };
    button.setButtonText(t("confirm")).setCta().onClick(confirmNewSecret);
    update();
    secret.onChange((value) => {
      newSecretName = value ?? "";
      update();
    });
  });
};

const renderStatusBarSettings = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;

  // custom status bar items are not supported on mobile
  if (!Platform.isMobileApp) {
    addSetting(
      parent,
      t("settings_enablestatusbar_info"),
      t("settings_enablestatusbar_info_desc")
    ).addToggle((toggle) => {
      toggle
        .setValue(plugin.settings.enableStatusBarInfo ?? false)
        .onChange(async (val) => {
          plugin.settings.enableStatusBarInfo = val;
          await plugin.saveSettings();
          new Notice(t("settings_enablestatusbar_reloadrequired_notice"));
        });
    });
  }

  if (Platform.isMobile) {
    addSetting(
      parent,
      t("settings_enablemobilestatusbar"),
      t("settings_enablemobilestatusbar_desc")
    ).addToggle((toggle) => {
      toggle
        .setValue(plugin.settings.enableMobileStatusBar ?? false)
        .onChange(async (val) => {
          plugin.settings.enableMobileStatusBar = val;
          if (val) {
            plugin.appContainerObserver = changeMobileStatusBar("enable");
          } else {
            changeMobileStatusBar("disable", plugin.appContainerObserver);
            plugin.appContainerObserver?.disconnect();
            plugin.appContainerObserver = undefined;
          }
          await plugin.saveSettings();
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
  const { t, plugin } = ctx;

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

    dropdown
      .setValue(`${plugin.settings.autoRunEveryMilliseconds}`)
      .onChange(async (val: string) => {
        plugin.settings.autoRunEveryMilliseconds = Number.parseInt(val);
        await plugin.saveSettings();
        plugin.enableAutoSyncIfSet();
      });
  });

  addSetting(
    parent,
    t("settings_runoncestartup"),
    t("settings_runoncestartup_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_runoncestartup_notset"));
    dropdown.addOption(`${1000 * 1 * 1}`, t("settings_runoncestartup_1sec"));
    dropdown.addOption(`${1000 * 10 * 1}`, t("settings_runoncestartup_10sec"));
    dropdown.addOption(`${1000 * 30 * 1}`, t("settings_runoncestartup_30sec"));
    dropdown
      .setValue(`${plugin.settings.initRunAfterMilliseconds}`)
      .onChange(async (val: string) => {
        plugin.settings.initRunAfterMilliseconds = Number.parseInt(val);
        await plugin.saveSettings();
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
    const syncOnSaveEnabled =
      (plugin.settings.syncOnSaveAfterMilliseconds ?? -1) > 0;
    dropdown
      .setValue(`${syncOnSaveEnabled ? "1000" : "-1"}`)
      .onChange(async (val: string) => {
        plugin.settings.syncOnSaveAfterMilliseconds = Number.parseInt(val);
        await plugin.saveSettings();
        plugin.toggleSyncOnSaveIfSet();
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
  const { t, plugin, app } = ctx;
  const s3 = plugin.settings.s3;

  let newRemotePrefix = s3.remotePrefix ?? "";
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
        .setValue(newRemotePrefix)
        .onChange((value) => {
          newRemotePrefix = value;
        });
    })
    .addButton((button) => {
      button.setButtonText(t("settings_remoteprefix_button"));
      button.onClick(() => {
        const prefix = simpleTransRemotePrefix(newRemotePrefix.trim());
        if (prefix === (s3.remotePrefix ?? "")) {
          new Notice(t("settings_remoteprefix_unchanged"));
          return;
        }
        new ChangeS3RemotePrefixModal(app, plugin, prefix, ctx.refresh).open();
      });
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
  const { t, plugin } = ctx;
  const s3 = plugin.settings.s3;

  addSetting(
    parent,
    t("settings_s3_urlstyle"),
    t("settings_s3_urlstyle_desc")
  ).addDropdown((dropdown) => {
    dropdown
      .addOption("virtualHostedStyle", t("settings_s3_urlstyle_virtual"))
      .addOption("pathStyle", t("settings_s3_urlstyle_path"))
      .setValue(s3.forcePathStyle ? "pathStyle" : "virtualHostedStyle")
      .onChange(async (val: string) => {
        s3.forcePathStyle = val === "pathStyle";
        ctx.connectionChanged();
        await plugin.saveSettings();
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
        .onChange(async (value) => {
          s3.reverseProxyNoSignUrl = value.trim();
          ctx.connectionChanged();
          await plugin.saveSettings();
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
  const { t, plugin } = ctx;

  addSetting(
    parent,
    t("settings_conflictaction"),
    t("settings_conflictaction_desc")
  ).addDropdown((dropdown) => {
    for (const action of CONFLICT_ACTIONS) {
      dropdown.addOption(action, t(CONFLICT_ACTION_LABELS[action]!));
    }
    dropdown
      .setValue(plugin.settings.conflictAction ?? "keep_newer")
      .onChange(async (val) => {
        plugin.settings.conflictAction = val as ConflictActionType;
        await plugin.saveSettings();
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

  const current = plugin.settings.protectModifyPercentage ?? 10;
  const isPreset = current % 10 === 0;
  guardCustomSetting.settingEl.toggleClass(
    "settings-percentage-custom-hide",
    isPreset
  );

  let guardCustomText: TextComponent | undefined = undefined;
  guardCustomSetting.addText((text) => {
    text.inputEl.type = "number";
    guardCustomText = text;
    text
      .setPlaceholder("0 ~ 100")
      .setValue(`${current}`)
      .onChange(async (val) => {
        const k = Number.parseFloat(val.trim());
        if (!Number.isNaN(k)) {
          plugin.settings.protectModifyPercentage = Math.min(
            100,
            Math.max(0, k)
          );
          await plugin.saveSettings();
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
    dropdown
      .setValue(isPreset ? `${current}` : "custom")
      .onChange(async (val) => {
        const k = Number.parseInt(val);
        if (val === "custom" || Number.isNaN(k)) {
          // nothing is saved until the custom field changes
          guardCustomSetting.settingEl.removeClass(
            "settings-percentage-custom-hide"
          );
        } else {
          plugin.settings.protectModifyPercentage = k;
          guardCustomSetting.settingEl.addClass(
            "settings-percentage-custom-hide"
          );
          (guardCustomText as TextComponent | undefined)?.setValue(`${k}`);
          await plugin.saveSettings();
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
      .addOption("obsidian", t("settings_deletetowhere_obsidian_trash"))
      .setValue(plugin.settings.deleteToWhere ?? "system")
      .onChange(async (val) => {
        plugin.settings.deleteToWhere = val as "system" | "obsidian";
        await plugin.saveSettings();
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
    dropdown
      .setValue(`${plugin.settings.concurrency}`)
      .onChange(async (val) => {
        plugin.settings.concurrency = Number.parseInt(val);
        await plugin.saveSettings();
      });
  });
};

/** Engine settings: which files take part in the sync. */
const renderSyncScopeGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app } = ctx;
  const configDir = app.vault.configDir;
  const where = { configDir, pluginId: plugin.manifest.id };

  // for the path lists below
  const index = new LocalFileIndex(async () => {
    const settings = toEngineSettings(plugin.settings);
    const store = new ObsidianLocalStore(app.vault, { ...settings, ...where });
    return dropNeverSynced(await store.listKeys(), settings, where);
  });
  // the files are only listed when someone looks
  parent.closest("details")?.addEventListener("toggle", (evt) => {
    if ((evt.target as HTMLDetailsElement).open) {
      void index.refresh();
    }
  });

  addSetting(
    parent,
    t("settings_configdir"),
    t("settings_configdir_desc", { configDir })
  ).addDropdown((dropdown) => {
    dropdown.addOption("disable", t("disable"));
    dropdown.addOption("enable", t("enable"));

    const bridge = {
      secondConfirm: false,
    };
    dropdown
      .setValue(`${plugin.settings.syncConfigDir ? "enable" : "disable"}`)
      .onChange(async (val) => {
        if (val === "enable" && !bridge.secondConfirm) {
          dropdown.setValue("disable");
          new SyncConfigDirModal(app, plugin, () => {
            bridge.secondConfirm = true;
            dropdown.setValue("enable");
            void index.refresh();
          }).open();
        } else {
          bridge.secondConfirm = false;
          plugin.settings.syncConfigDir = false;
          await plugin.saveSettings();
          void index.refresh();
        }
      });
  });

  addSetting(
    parent,
    t("settings_skiplargefiles"),
    t("settings_skiplargefiles_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("-1", t("settings_skiplargefiles_notset"));
    for (const mb of [1, 5, 10, 20, 50, 100, 200, 500, 1000]) {
      dropdown.addOption(`${mb * 1000 * 1000}`, `${mb} MB`);
    }
    dropdown
      .setValue(`${plugin.settings.skipSizeLargerThan}`)
      .onChange(async (val) => {
        plugin.settings.skipSizeLargerThan = Number.parseInt(val);
        await plugin.saveSettings();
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
      | "save"
    >
  ) => {
    const setting = addNameHelp(new Setting(parent).setName(name), help)
      .setClass(WIDE_ROW)
      .setClass(STACKED_ROW);
    const editor = new PathListEditor(setting.controlEl, {
      app,
      t,
      index,
      label: name,
      ...list,
    });
    ctx.onLeave(() => void editor.flush());
  };

  addPathList(t("settings_ignorepaths"), t("settings_ignorepaths_desc"), {
    values: plugin.settings.ignorePaths ?? [],
    placeholder: "^Archive/",
    addText: t("settings_ignorepaths_add"),
    emptyText: t("settings_ignorepaths_empty"),
    check: checkIgnorePattern,
    // Saved anyway: the engine refuses to sync with an invalid expression,
    // which is safer than syncing files that were meant to be ignored.
    describeError: (reason) => t("settings_ignorepaths_invalid", { reason }),
    summarize: (checks, total) =>
      t("settings_ignorepaths_summary", { count: unionSize(checks), total }),
    save: async (values) => {
      plugin.settings.ignorePaths = values;
      await plugin.saveSettings();
    },
  });

  addPathList(
    t("settings_synchiddenfolders"),
    t("settings_synchiddenfolders_desc"),
    {
      values: plugin.settings.syncHiddenFolders ?? [],
      placeholder: ".folder",
      addText: t("settings_synchiddenfolders_add"),
      emptyText: t("settings_synchiddenfolders_empty"),
      check: (name, keys) =>
        checkHiddenFolder(
          name,
          // the files of a folder are only known once it is saved
          asHiddenFolderList(plugin.settings.syncHiddenFolders).includes(
            asHiddenFolderList([name])[0]
          )
            ? keys
            : undefined
        ),
      describeError: () => t("settings_synchiddenfolders_invalid"),
      save: async (values) => {
        plugin.settings.syncHiddenFolders = asHiddenFolderList(values);
        await plugin.saveSettings();
        // the files of a new folder are not in the list yet
        await index.refresh();
      },
    }
  );
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: debug tools
//////////////////////////////////////////////////////////////////////////////

const renderDebugGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app } = ctx;

  addSetting(
    parent,
    t("settings_debuglevel"),
    t("settings_debuglevel_desc")
  ).addDropdown((dropdown) => {
    dropdown.addOption("info", "info");
    dropdown.addOption("debug", "debug");
    dropdown
      .setValue(plugin.settings.currLogLevel ?? "info")
      .onChange(async (val: string) => {
        plugin.settings.currLogLevel = val;
        await plugin.saveSettings();
        console.info(`the log level is changed to ${val}`);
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
    () => plugin.settings.obfuscateSettingFile ?? true,
    (val) => {
      plugin.settings.obfuscateSettingFile = val;
    }
  );

  new Setting(parent)
    .setName(t("settings_viewconsolelog"))
    .setDesc(stringToFragment(t("settings_viewconsolelog_desc")));

  const exportSyncPlans = async (howMany: number, onlyChange: boolean) => {
    const exported = await exportVaultSyncPlansToFiles(
      plugin.db,
      app.vault,
      plugin.vaultRandomID,
      howMany,
      onlyChange,
      `${plugin.manifest.dir}/debug/`
    );
    new Notice(t("settings_syncplans_notice", { path: exported }));
  };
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
      button.onClick(() => exportSyncPlans(howMany, onlyChange));
    });
  }

  addSetting(
    parent,
    t("settings_delsyncplans"),
    t("settings_delsyncplans_desc")
  ).addButton((button) => {
    button.setButtonText(t("settings_delsyncplans_button"));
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

  if (!Platform.isMobileApp) {
    addSetting(
      parent,
      t("settings_resetstatusbar_time"),
      t("settings_resetstatusbar_time_desc")
    ).addButton((button) => {
      button.setButtonText(t("settings_resetstatusbar_button"));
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
        plugin.updateLastSyncMsg(undefined, "not_syncing", null, null);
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
};

export class RemotelySaveSettingTab extends PluginSettingTab {
  readonly plugin: RemotelySavePlugin;

  constructor(app: App, plugin: RemotelySavePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private leaveCallbacks: (() => void)[] = [];

  private leave() {
    const callbacks = this.leaveCallbacks;
    this.leaveCallbacks = [];
    for (const callback of callbacks) {
      callback();
    }
  }

  display(): void {
    const { containerEl } = this;
    this.leave();
    containerEl.empty();
    containerEl.addClass("remotely-save-settings");

    const ctx: SettingsContext = {
      app: this.app,
      plugin: this.plugin,
      t: (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars),
      refresh: () => this.display(),
      onLeave: (callback) => this.leaveCallbacks.push(callback),
      connectionChanged: () => {}, // set by renderHeader()
      isPasswordUnconfirmed: false,
    };

    renderHeader(ctx, containerEl);
    renderS3ConnectionSection(ctx, containerEl);
    renderSyncSection(ctx, containerEl);
    renderAdvancedSection(ctx, containerEl);
  }

  /** Shows the settings as they are now, if the tab is open. */
  refresh() {
    if (this.containerEl.isConnected) {
      this.display();
    }
  }

  hide() {
    const { containerEl } = this;
    this.leave();
    containerEl.empty();
    super.hide();
  }
}
