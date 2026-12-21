import { Eye, EyeOff, createElement } from "lucide";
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
import type {
  CipherMethodType,
  ConflictActionType,
  SyncModeType,
} from "./baseTypes";
import { VALID_REQURL } from "./baseTypesObs";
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
import { hasEncryptionPassword } from "./secrets";
import {
  ChangeS3RemotePrefixModal,
  EncryptionMethodModal,
  PasswordModal,
  SyncConfigDirModal,
} from "./settingsModals";
import {
  CONFLICT_ACTIONS,
  SYNC_MODES,
  asHiddenFolderList,
} from "./settingsModel";
import { SettingsTransferModal } from "./settingsTransfer";

const getEyesElements = () => {
  const eyeEl = createElement(Eye);
  const eyeOffEl = createElement(EyeOff);
  return {
    eye: eyeEl.outerHTML,
    eyeOff: eyeOffEl.outerHTML,
  };
};

export const wrapTextWithPasswordHide = (text: TextComponent) => {
  const { eye, eyeOff } = getEyesElements();
  const hider = text.inputEl.insertAdjacentElement("afterend", createSpan())!;
  hider.addClass("remotely-save-password-toggle");
  // the init type of hider is "hidden" === eyeOff === password
  hider.innerHTML = eyeOff;
  hider.addEventListener("click", (e) => {
    const isText = text.inputEl.getAttribute("type") === "text";
    hider.innerHTML = isText ? eyeOff : eye;
    text.inputEl.setAttribute("type", isText ? "password" : "text");
    text.inputEl.focus();
  });

  // the init type of text el is password
  text.inputEl.setAttribute("type", "password");
  return text;
};

/** What every section renderer needs. */
interface SettingsContext {
  app: App;
  plugin: RemotelySavePlugin;
  t: (x: TransItemType, vars?: any) => string;
  /** Re-render the whole tab, e.g. after an import. */
  refresh: () => void;
}

/** Class for rows whose control is a text field: full width on narrow screens. */
const WIDE_ROW = "remotely-save-wide";
/** Class for rows whose control is a text area: always under the label. */
const STACKED_ROW = "remotely-save-stacked";

const addSectionHeading = (parent: HTMLElement, text: string) =>
  new Setting(parent).setName(text).setHeading();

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

const renderHeader = (ctx: SettingsContext, parent: HTMLElement) => {
  const header = parent.createDiv({ cls: "remotely-save-settings-header" });
  header.createEl("h1", {
    text: ctx.plugin.manifest?.name ?? "Remotely Save",
    cls: "remotely-save-settings-title",
  });
  new ExtraButtonComponent(header)
    .setIcon("share")
    .setTooltip(ctx.t("settings_transfer_tooltip"))
    .onClick(() => {
      new SettingsTransferModal(ctx.app, ctx.plugin, ctx.refresh).open();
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
  // Obsidian's keychain (1.11.4+): the access keys are chosen as named secrets.
  const store = plugin.getSecretStore();

  addSectionHeading(parent, t("settings_section_s3"));
  parent.createEl("p", {
    text: t("settings_s3_intro"),
    cls: "setting-item-description",
  });
  // DESIGN.md 14.2: these settings make up the remote identity.
  parent.createEl("p", {
    text: t("settings_identity_change_warning"),
    cls: "setting-item-description",
  });
  if (!VALID_REQURL) {
    parent.createEl("p", {
      text: t("settings_s3_cors"),
      cls: "setting-item-description",
    });
  }
  if (store === undefined) {
    parent.createEl("p", {
      text: t("settings_secrets_fallback"),
      cls: "setting-item-description",
    });
  }

  const addS3Text = (
    name: string,
    desc: string,
    placeholder: string,
    get: () => string,
    set: (val: string) => void,
    secret = false
  ) =>
    new Setting(parent)
      .setName(name)
      .setDesc(desc)
      .setClass(WIDE_ROW)
      .addText((text) => {
        if (secret) {
          wrapTextWithPasswordHide(text);
        }
        text.inputEl.setAttribute("autocapitalize", "off");
        text.inputEl.setAttribute("autocomplete", "off");
        text.inputEl.setAttribute("spellcheck", "false");
        text
          .setPlaceholder(placeholder)
          .setValue(get())
          .onChange(async (value) => {
            set(value.trim());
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
  /** A secret chosen (or created) in Obsidian's keychain; the setting keeps its name. */
  const addS3Secret = (
    name: string,
    desc: string,
    get: () => string,
    set: (secretName: string) => void
  ) =>
    new Setting(parent)
      .setName(name)
      .setDesc(desc)
      .addComponent((el) =>
        new SecretComponent(ctx.app, el).setValue(get()).onChange(async (v) => {
          set(v ?? "");
          await plugin.saveSettings();
        })
      );

  if (store !== undefined) {
    // Choosing a secret also drops a plaintext value left in data.json
    // (one the load could not move to the keychain).
    addS3Secret(
      t("settings_s3_accesskeyid"),
      t("settings_s3_accesskeyid_secret_desc"),
      () => s3.s3AccessKeyIDSecretName ?? "",
      (v) => {
        s3.s3AccessKeyIDSecretName = v;
        s3.s3AccessKeyID = "";
      }
    );
    addS3Secret(
      t("settings_s3_secretaccesskey"),
      t("settings_s3_secretaccesskey_secret_desc"),
      () => s3.s3SecretAccessKeySecretName ?? "",
      (v) => {
        s3.s3SecretAccessKeySecretName = v;
        s3.s3SecretAccessKey = "";
      }
    );
  } else {
    // No keychain: the values are kept in data.json, as before.
    addS3Text(
      t("settings_s3_accesskeyid"),
      t("settings_s3_accesskeyid_desc"),
      "",
      () => s3.s3AccessKeyID,
      (v) => {
        s3.s3AccessKeyID = v;
        s3.s3AccessKeyIDSecretName = "";
      },
      true
    );
    addS3Text(
      t("settings_s3_secretaccesskey"),
      t("settings_s3_secretaccesskey_desc"),
      "",
      () => s3.s3SecretAccessKey,
      (v) => {
        s3.s3SecretAccessKey = v;
        s3.s3SecretAccessKeySecretName = "";
      },
      true
    );
  }

  new Setting(parent)
    .setName(t("settings_checkonnectivity"))
    .setDesc(t("settings_checkonnectivity_desc"))
    .addButton((button) => {
      button.setButtonText(t("settings_checkonnectivity_button"));
      button.onClick(async () => {
        let resolved: ReturnType<typeof plugin.getResolvedSettings>;
        try {
          resolved = plugin.getResolvedSettings();
        } catch (e) {
          const msg = plugin.describeSecretError(e);
          if (msg === undefined) {
            throw e;
          }
          new Notice(msg, 15 * 1000);
          return;
        }
        new Notice(t("settings_checkonnectivity_checking"));
        const client = getClient(resolved, ctx.app.vault.getName(), () =>
          plugin.saveSettings()
        );
        const errors = { msg: "" };
        const res = await client.checkConnect((err: any) => {
          errors.msg = err;
        });
        if (res) {
          new Notice(t("settings_s3_connect_succ"));
        } else {
          new Notice(t("settings_s3_connect_fail"));
          new Notice(errors.msg);
        }
      });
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
  new Setting(parent)
    .setName(t("settings_syncmode"))
    .setDesc(t("settings_syncmode_desc"))
    .addDropdown((dropdown) => {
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

const renderEncryptionSettings = (
  ctx: SettingsContext,
  parent: HTMLElement
) => {
  const { t, plugin, app } = ctx;
  const passwordSetting = new Setting(parent);
  const encryptionMethodSetting = new Setting(parent);
  const store = plugin.getSecretStore();

  if (store !== undefined) {
    // The password is a secret in Obsidian's keychain. Choosing another one
    // changes the password: it is applied only after the PasswordModal
    // confirmation, as before.
    let newSecretName = plugin.settings.passwordSecretName ?? "";
    const confirmSecret = (secretName: string) => {
      if (
        secretName === (plugin.settings.passwordSecretName ?? "") &&
        plugin.settings.password === ""
      ) {
        new Notice(t("settings_password_unchanged"));
        return;
      }
      if (secretName !== "") {
        const value = store.getSecret(secretName);
        if (value === null || value === "") {
          new Notice(
            t(
              value === null ? "secrets_error_missing" : "secrets_error_empty",
              {
                pluginName: plugin.manifest.name,
                field: t("settings_password"),
                name: secretName,
              }
            ),
            15 * 1000
          );
          return;
        }
      }
      new PasswordModal(
        app,
        plugin,
        { secretName },
        encryptionMethodSetting
      ).open();
    };
    passwordSetting
      .setName(t("settings_password"))
      .setDesc(t("settings_password_secret_desc"))
      .addComponent((el) =>
        new SecretComponent(app, el).setValue(newSecretName).onChange((v) => {
          newSecretName = v ?? "";
        })
      )
      .addExtraButton((button) => {
        button
          .setIcon("x")
          .setTooltip(t("settings_password_secret_none"))
          .onClick(() => confirmSecret(""));
      })
      .addButton((button) => {
        button.setButtonText(t("confirm"));
        button.onClick(() => confirmSecret(newSecretName));
      });
  } else {
    // No keychain: the password is kept in data.json, as before.
    let newPassword = `${plugin.settings.password}`;
    passwordSetting
      .setName(t("settings_password"))
      .setDesc(t("settings_password_desc"))
      .setClass(WIDE_ROW)
      .addText((text) => {
        wrapTextWithPasswordHide(text);
        text.inputEl.setAttribute("autocomplete", "off");
        text
          .setPlaceholder("")
          .setValue(`${plugin.settings.password}`)
          .onChange(async (value) => {
            newPassword = value.trim();
          });
      })
      .addButton((button) => {
        button.setButtonText(t("confirm"));
        button.onClick(async () => {
          new PasswordModal(
            app,
            plugin,
            { password: newPassword },
            encryptionMethodSetting
          ).open();
        });
      });
  }

  encryptionMethodSetting.settingEl.toggleClass(
    "settings-encryption-method-hide",
    !hasEncryptionPassword(plugin.settings)
  );
  encryptionMethodSetting
    .setName(t("settings_encryptionmethod"))
    .setDesc(stringToFragment(t("settings_encryptionmethod_desc")))
    .addDropdown((dropdown) => {
      dropdown
        .addOption("rclone-base64", t("settings_encryptionmethod_rclone"))
        .addOption(
          "openssl-base64",
          t("settings_encryptionmethod_openssl_unsupported")
        )
        .setValue(plugin.settings.encryptionMethod ?? "rclone-base64")
        .onChange(async (val: string) => {
          plugin.settings.encryptionMethod = val as CipherMethodType;
          await plugin.saveSettings();
          if (hasEncryptionPassword(plugin.settings)) {
            new EncryptionMethodModal(app, plugin).open();
          }
        });
    });
};

const renderScheduleSettings = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;

  new Setting(parent)
    .setName(t("settings_autorun"))
    .setDesc(t("settings_autorun_desc"))
    .addDropdown((dropdown) => {
      dropdown.addOption("-1", t("settings_autorun_notset"));
      dropdown.addOption(`${1000 * 60 * 1}`, t("settings_autorun_1min"));
      dropdown.addOption(`${1000 * 60 * 5}`, t("settings_autorun_5min"));
      dropdown.addOption(`${1000 * 60 * 10}`, t("settings_autorun_10min"));
      dropdown.addOption(`${1000 * 60 * 30}`, t("settings_autorun_30min"));

      dropdown
        .setValue(`${plugin.settings.autoRunEveryMilliseconds}`)
        .onChange(async (val: string) => {
          const realVal = Number.parseInt(val);
          plugin.settings.autoRunEveryMilliseconds = realVal;
          await plugin.saveSettings();
          if (
            (realVal === undefined || realVal === null || realVal <= 0) &&
            plugin.autoRunIntervalID !== undefined
          ) {
            // clear
            window.clearInterval(plugin.autoRunIntervalID);
            plugin.autoRunIntervalID = undefined;
          } else if (realVal !== undefined && realVal !== null && realVal > 0) {
            const intervalID = window.setInterval(() => {
              console.info("auto run from settings.ts");
              plugin.syncRun("auto");
            }, realVal);
            plugin.autoRunIntervalID = intervalID;
            plugin.registerInterval(intervalID);
          }
        });
    });

  new Setting(parent)
    .setName(t("settings_runoncestartup"))
    .setDesc(t("settings_runoncestartup_desc"))
    .addDropdown((dropdown) => {
      dropdown.addOption("-1", t("settings_runoncestartup_notset"));
      dropdown.addOption(`${1000 * 1 * 1}`, t("settings_runoncestartup_1sec"));
      dropdown.addOption(
        `${1000 * 10 * 1}`,
        t("settings_runoncestartup_10sec")
      );
      dropdown.addOption(
        `${1000 * 30 * 1}`,
        t("settings_runoncestartup_30sec")
      );
      dropdown
        .setValue(`${plugin.settings.initRunAfterMilliseconds}`)
        .onChange(async (val: string) => {
          plugin.settings.initRunAfterMilliseconds = Number.parseInt(val);
          await plugin.saveSettings();
        });
    });

  new Setting(parent)
    .setName(t("settings_synconsave"))
    .setDesc(t("settings_synconsave_desc"))
    .addDropdown((dropdown) => {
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

const renderStatusBarSettings = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;

  // custom status bar items are not supported on mobile
  if (!Platform.isMobileApp) {
    new Setting(parent)
      .setName(t("settings_enablestatusbar_info"))
      .setDesc(t("settings_enablestatusbar_info_desc"))
      .addToggle((toggle) => {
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
    new Setting(parent)
      .setName(t("settings_enablemobilestatusbar"))
      .setDesc(t("settings_enablemobilestatusbar_desc"))
      .addToggle((toggle) => {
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
  renderEncryptionSettings(ctx, parent);
  renderScheduleSettings(ctx, parent);
  renderStatusBarSettings(ctx, parent);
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
  new Setting(parent)
    .setName(t("settings_remoteprefix"))
    .setDesc(t("settings_remoteprefix_desc"))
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
};

const renderS3RequestGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin } = ctx;
  const s3 = plugin.settings.s3;

  new Setting(parent)
    .setName(t("settings_s3_urlstyle"))
    .setDesc(t("settings_s3_urlstyle_desc"))
    .addDropdown((dropdown) => {
      dropdown
        .addOption("virtualHostedStyle", t("settings_s3_urlstyle_virtual"))
        .addOption("pathStyle", t("settings_s3_urlstyle_path"))
        .setValue(s3.forcePathStyle ? "pathStyle" : "virtualHostedStyle")
        .onChange(async (val: string) => {
          s3.forcePathStyle = val === "pathStyle";
          await plugin.saveSettings();
        });
    });

  new Setting(parent)
    .setName(t("settings_s3_reverse_proxy_no_sign_url"))
    .setDesc(t("settings_s3_reverse_proxy_no_sign_url_desc"))
    .setClass(WIDE_ROW)
    .addText((text) =>
      text
        .setPlaceholder("")
        .setValue(s3.reverseProxyNoSignUrl ?? "")
        .onChange(async (value) => {
          s3.reverseProxyNoSignUrl = value.trim();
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

  new Setting(parent)
    .setName(t("settings_conflictaction"))
    .setDesc(stringToFragment(t("settings_conflictaction_desc")))
    .addDropdown((dropdown) => {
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

  const guardSetting = new Setting(parent)
    .setName(t("settings_protectmodifypercentage"))
    .setDesc(t("settings_protectmodifypercentage_desc"));
  const guardCustomSetting = new Setting(parent)
    .setName(t("settings_protectmodifypercentage_customfield"))
    .setDesc(t("settings_protectmodifypercentage_customfield_desc"));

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

  new Setting(parent)
    .setName(t("settings_deletetowhere"))
    .setDesc(t("settings_deletetowhere_desc"))
    .addDropdown((dropdown) => {
      dropdown
        .addOption("system", t("settings_deletetowhere_system_trash"))
        .addOption("obsidian", t("settings_deletetowhere_obsidian_trash"))
        .setValue(plugin.settings.deleteToWhere ?? "system")
        .onChange(async (val) => {
          plugin.settings.deleteToWhere = val as "system" | "obsidian";
          await plugin.saveSettings();
        });
    });

  new Setting(parent)
    .setName(t("settings_concurrency"))
    .setDesc(t("settings_concurrency_desc"))
    .addDropdown((dropdown) => {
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

  new Setting(parent)
    .setName(t("settings_configdir"))
    .setDesc(t("settings_configdir_desc", { configDir }))
    .addDropdown((dropdown) => {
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
            }).open();
          } else {
            bridge.secondConfirm = false;
            plugin.settings.syncConfigDir = false;
            await plugin.saveSettings();
          }
        });
    });

  new Setting(parent)
    .setName(t("settings_skiplargefiles"))
    .setDesc(t("settings_skiplargefiles_desc"))
    .addDropdown((dropdown) => {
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
    desc: string,
    get: () => string[],
    set: (val: string[]) => void
  ) =>
    new Setting(parent)
      .setName(name)
      .setDesc(desc)
      .setClass(WIDE_ROW)
      .setClass(STACKED_ROW)
      .addTextArea((textArea) => {
        textArea.setValue(get().join("\n")).onChange(async (value) => {
          set(
            value
              .trim()
              .split("\n")
              .filter((x) => x.trim() !== "")
          );
          await plugin.saveSettings();
        });
        textArea.inputEl.rows = 6;
        textArea.inputEl.addClass("remotely-save-paths-textarea");
        textArea.inputEl.setAttribute("spellcheck", "false");
      });

  addPathList(
    t("settings_ignorepaths"),
    t("settings_ignorepaths_desc"),
    () => plugin.settings.ignorePaths ?? [],
    (val) => {
      plugin.settings.ignorePaths = val;
    }
  );

  addPathList(
    t("settings_synchiddenfolders"),
    t("settings_synchiddenfolders_desc"),
    () => plugin.settings.syncHiddenFolders ?? [],
    (val) => {
      plugin.settings.syncHiddenFolders = asHiddenFolderList(val);
    }
  );
};

//////////////////////////////////////////////////////////////////////////////
// Advanced: debug tools
//////////////////////////////////////////////////////////////////////////////

const renderDebugGroup = (ctx: SettingsContext, parent: HTMLElement) => {
  const { t, plugin, app } = ctx;

  new Setting(parent)
    .setName(t("settings_debuglevel"))
    .setDesc(t("settings_debuglevel_desc"))
    .addDropdown((dropdown) => {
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

  new Setting(parent)
    .setName(t("settings_outputsettingsconsole"))
    .setDesc(t("settings_outputsettingsconsole_desc"))
    .addButton((button) => {
      button.setButtonText(t("settings_outputsettingsconsole_button"));
      button.onClick(async () => {
        const c = messyConfigToNormal(await plugin.loadData());
        console.info(c);
        new Notice(t("settings_outputsettingsconsole_notice"));
      });
    });

  addEnableDisableDropdown(
    ctx,
    new Setting(parent)
      .setName(t("settings_obfuscatesettingfile"))
      .setDesc(t("settings_obfuscatesettingfile_desc")),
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
  const syncPlansSetting = new Setting(parent)
    .setName(t("settings_syncplans"))
    .setDesc(t("settings_syncplans_desc"));
  syncPlansSetting.settingEl.addClass("setting-need-wrapping");
  const syncPlanButtons: [TransItemType, number, boolean][] = [
    ["settings_syncplans_button_1_only_change", 1, true],
    ["settings_syncplans_button_5_only_change", 5, true],
    ["settings_syncplans_button_1", 1, false],
    ["settings_syncplans_button_5", 5, false],
    ["settings_syncplans_button_all", -1, false],
  ];
  for (const [label, howMany, onlyChange] of syncPlanButtons) {
    syncPlansSetting.addButton((button) => {
      button.setButtonText(t(label));
      button.onClick(() => exportSyncPlans(howMany, onlyChange));
    });
  }

  new Setting(parent)
    .setName(t("settings_delsyncplans"))
    .setDesc(t("settings_delsyncplans_desc"))
    .addButton((button) => {
      button.setButtonText(t("settings_delsyncplans_button"));
      button.onClick(async () => {
        await clearAllSyncPlanRecords(plugin.db);
        new Notice(t("settings_delsyncplans_notice"));
      });
    });

  new Setting(parent)
    .setName(t("settings_resethistory"))
    .setDesc(t("settings_resethistory_desc"))
    .addButton((button) => {
      button.setButtonText(t("settings_resethistory_button"));
      button.setWarning();
      button.onClick(async () => {
        await plugin.resetSyncHistory();
      });
    });

  new Setting(parent)
    .setName(t("settings_outputbasepathvaultid"))
    .setDesc(t("settings_outputbasepathvaultid_desc"))
    .addButton((button) => {
      button.setButtonText(t("settings_outputbasepathvaultid_button"));
      button.onClick(async () => {
        new Notice(plugin.getVaultBasePath());
        new Notice(plugin.vaultRandomID);
      });
    });

  if (!Platform.isMobileApp) {
    new Setting(parent)
      .setName(t("settings_resetstatusbar_time"))
      .setDesc(t("settings_resetstatusbar_time_desc"))
      .addButton((button) => {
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

  new Setting(parent)
    .setName(t("settings_resetcache"))
    .setDesc(t("settings_resetcache_desc"))
    .addButton((button) => {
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
  addSectionHeading(parent, t("settings_section_advanced"));
  parent.createEl("p", {
    text: t("settings_section_advanced_desc"),
    cls: "setting-item-description",
  });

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

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("remotely-save-settings");

    const ctx: SettingsContext = {
      app: this.app,
      plugin: this.plugin,
      t: (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars),
      refresh: () => this.display(),
    };

    renderHeader(ctx, containerEl);
    renderS3ConnectionSection(ctx, containerEl);
    renderSyncSection(ctx, containerEl);
    renderAdvancedSection(ctx, containerEl);
  }

  hide() {
    const { containerEl } = this;
    containerEl.empty();
    super.hide();
  }
}
