import throttle from "lodash/throttle";
import { createElement, FileText, RefreshCcw, RotateCcw } from "lucide";
import {
  type App,
  addIcon,
  Events,
  FileSystemAdapter,
  Modal,
  Notice,
  Platform,
  Plugin,
  Setting,
  setIcon,
  TFolder,
} from "obsidian";
import type {
  RemotelySavePluginSettings,
  SyncTriggerSourceType,
} from "./baseTypes";
import { COMMAND_URI } from "./baseTypes";
import { messyConfigToNormal, normalConfigToMessy } from "./configPersist";
import { exportVaultSyncPlansToFiles } from "./debugMode";
import type { LangTypeAndAuto, TransItemType } from "./i18n";
import { I18n } from "./i18n";
import {
  applySettingsLink,
  parseSettingsLink,
  type SettingsLinkContent,
} from "./importExport";
import {
  clearAllLoggerOutputRecords,
  clearExpiredSyncPlanRecords,
  getLastFailedSyncTimeByVault,
  getLastSuccessSyncTimeByVault,
  type InternalDBs,
  insertSyncPlanRecordByVault,
  prepareDBs,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
  upsertPluginVersionByVault,
} from "./localdb";
import { changeMobileStatusBar } from "./misc";
import { keepScreenOn, shareFile } from "./mobile";
import {
  applyPluginLists,
  bratProgramFiles,
  readPluginLists,
} from "./pluginLists";
import {
  assertS3KeySet,
  getSecretStore,
  migrateSecrets,
  removeLegacyS3Secrets,
  type SecretField,
  type SecretMigrationFailure,
  SecretResolutionError,
  type SecretStore,
  withResolvedSecrets,
} from "./secrets";
import { RemotelySaveSettingTab } from "./settings";
import {
  hasRemote,
  normalizeSettings,
  toEngineSettings,
} from "./settingsModel";
import { ImportSettingsModal } from "./settingsTransfer";
import { IdbHistoryStore } from "./sync/adapters/idbHistory";
import { ObsidianLocalStore } from "./sync/adapters/obsidianLocal";
import type { S3RemoteStore } from "./sync/adapters/s3Remote";
import { createS3RemoteStore } from "./sync/adapters/s3RemoteFactory";
import { webHasher } from "./sync/adapters/webHasher";
import { MOBILE_TRANSFER_BYTE_BUDGET } from "./sync/constants";
import { runSync } from "./sync/engine";
import { errorMessage } from "./sync/errors";
import { approvalOf } from "./sync/plan";
import type {
  AbortReason,
  ApprovedMissing,
  GuardEvaluation,
  MissingEvaluation,
  PlanAction,
  SyncPlan,
  SyncResult,
} from "./sync/types";
import { progressOf, type RunningSync } from "./syncProgress";
import { SyncProgressModal } from "./syncProgressModal";

const iconNameSyncWait = `remotely-save-sync-wait`;
const iconNameSyncRunning = `remotely-save-sync-running`;
const iconNameLogs = `remotely-save-logs`;

const getIconSvg = () => {
  const iconSvgSyncWait = createElement(RotateCcw);
  iconSvgSyncWait.setAttribute("width", "100");
  iconSvgSyncWait.setAttribute("height", "100");
  const iconSvgSyncRunning = createElement(RefreshCcw);
  iconSvgSyncRunning.setAttribute("width", "100");
  iconSvgSyncRunning.setAttribute("height", "100");
  const iconSvgLogs = createElement(FileText);
  iconSvgLogs.setAttribute("width", "100");
  iconSvgLogs.setAttribute("height", "100");
  const res = {
    iconSvgSyncWait: iconSvgSyncWait.outerHTML,
    iconSvgSyncRunning: iconSvgSyncRunning.outerHTML,
    iconSvgLogs: iconSvgLogs.outerHTML,
  };

  iconSvgSyncWait.empty();
  iconSvgSyncRunning.empty();
  iconSvgLogs.empty();
  return res;
};

/** Stops that only the user can resolve. */
const NEEDS_USER: (AbortReason | undefined)[] = [
  "guard_tripped",
  "local_empty_with_history",
  "local_mostly_missing_with_history",
  "remote_empty_with_history",
  "remote_mostly_missing_with_history",
];

const getStatusBarShortMsgFromSyncSource = (
  t: (x: TransItemType, vars?: any) => string,
  s: SyncTriggerSourceType | undefined
) => {
  if (s === undefined) {
    return "";
  }
  switch (s) {
    case "manual":
      return t("statusbar_sync_source_manual");
    case "dry":
      return t("statusbar_sync_source_dry");
    case "auto":
      return t("statusbar_sync_source_auto");
    case "auto_once_init":
      return t("statusbar_sync_source_auto_once_init");
    case "auto_sync_on_save":
      return t("statusbar_sync_source_auto_sync_on_save");
    default:
      throw Error(`no translate for ${s}`);
  }
};

export default class RemotelySavePlugin extends Plugin {
  settings!: RemotelySavePluginSettings;
  db!: InternalDBs;
  private running?: RunningSync;
  hasPendingSyncOnSave!: boolean;
  statusBarElement!: HTMLSpanElement;
  currLogLevel!: string;
  syncRibbon?: HTMLElement;
  autoRunIntervalID?: number;
  syncOnSaveIntervalID?: number;
  i18n!: I18n;
  vaultRandomID!: string;
  debugServerTemp?: string;
  syncEvent?: Events;
  appContainerObserver?: MutationObserver;
  private settingTab?: RemotelySaveSettingTab;

  /** Device-local sync history of the engine (DESIGN.md section 13). */
  syncHistory = new IdbHistoryStore();
  /** A missing-secret notice was already shown for an automatic sync. */
  private secretErrorShown = false;
  /** Likewise for an automatic sync that stops because the user has to decide. */
  private decisionShown = false;
  /** Secrets the load could not move to the keychain, until reported. */
  private secretMigrationFailures: SecretMigrationFailure[] = [];
  private syncVaultId?: string;

  get isSyncing() {
    return this.running !== undefined;
  }

  /**
   * AMENDMENTS-1 A5: the history is keyed by a random id kept in this plugin's own folder,
   * which is never synced (A12). Losing the file only means a first sync.
   */
  async getSyncVaultId(): Promise<string> {
    if (this.syncVaultId !== undefined) {
      return this.syncVaultId;
    }
    const adapter = this.app.vault.adapter;
    const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/device-id`;
    let id = "";
    if (await adapter.exists(path)) {
      id = (await adapter.read(path)).trim();
    }
    if (!/^[A-Za-z0-9-]{16,64}$/.test(id)) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      await adapter.write(path, `${id}\n`);
    }
    this.syncVaultId = id;
    return id;
  }

  /** REQUIREMENTS.md S13: forget this vault's sync history; the next sync is a first sync. */
  async resetSyncHistory(showNotice = true) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    if (this.isSyncing) {
      new Notice(t("syncrun_resethistory_busy"));
      return;
    }
    await this.syncHistory.reset(await this.getSyncVaultId());
    if (showNotice) {
      new Notice(t("settings_resethistory_notice"));
    }
  }

  async syncRun(
    triggerSource: SyncTriggerSourceType = "manual",
    opts: {
      /** The changes and missing files that a dialog showed and the user approved. */
      approvedChanges?: number;
      approvedMissing?: ApprovedMissing;
    } = {}
  ) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    const pluginName = this.manifest.name;
    // Notices only for runs the user started (as before).
    const byUser = triggerSource === "manual" || triggerSource === "dry";
    const notice = (msg: string, timeout?: number) => {
      if (byUser) {
        new Notice(msg, timeout);
      }
    };

    if (this.running !== undefined) {
      if (byUser) {
        this.showRunningSync();
      }
      return;
    }
    if (!byUser && !hasRemote(this.settings)) {
      return; // not set up yet
    }
    const stop = new AbortController();
    const running: RunningSync = {
      source: triggerSource,
      startedAtMs: Date.now(),
      phase: "preflight",
      stopping: false,
      stop: () => {
        running.stopping = true;
        stop.abort();
      },
    };
    this.running = running;
    let hideProgress: (() => void) | undefined;
    let letScreenSleep: (() => void) | undefined;
    const configDir = this.app.vault.configDir;
    const listsBefore = await readPluginLists(this.app);
    // the settings can change while the sync runs
    const engineSettings = toEngineSettings(this.settings);

    let remote: S3RemoteStore | undefined;
    let result: SyncResult | undefined;
    try {
      hideProgress = this.showProgress(running, byUser);
      if (byUser && Platform.isMobileApp) {
        letScreenSleep = keepScreenOn();
      }
      // Secrets from the keychain; a missing one throws here, before the
      // engine could see an empty password.
      const resolved = this.getResolvedSettings();
      remote = createS3RemoteStore(
        resolved.s3,
        resolved.password ?? "",
        this.settings.encryptionMethod ?? "rclone-base64"
      );
      const local = new ObsidianLocalStore(this.app.vault, {
        configDir,
        pluginId: this.manifest.id,
        syncConfigDir: engineSettings.syncConfigDir,
        deleteToWhere: engineSettings.deleteToWhere,
        syncHiddenFolders: engineSettings.syncHiddenFolders,
        mobile: Platform.isMobileApp,
      });
      result = await runSync(
        {
          local,
          remote,
          history: this.syncHistory,
          clock: { now: () => Date.now() },
          hasher: webHasher,
        },
        engineSettings,
        {
          vaultId: await this.getSyncVaultId(),
          configDir,
          pluginId: this.manifest.id,
          trigger: triggerSource,
          updatedElsewhere: await bratProgramFiles(this.app),
        },
        {
          dryRun: triggerSource === "dry",
          allowGuardOverride: opts.approvedChanges !== undefined,
          approvedChanges: opts.approvedChanges,
          approvedMissing: opts.approvedMissing,
          includePlanInResult: true,
          signal: stop.signal,
          transferByteBudget: Platform.isMobileApp
            ? MOBILE_TRANSFER_BYTE_BUDGET
            : undefined,
        },
        {
          onPhase: (phase) => {
            running.phase = phase;
          },
          onStep: (step) => {
            running.step = step;
          },
          onProgress: (progress) => {
            running.progress = progress;
          },
          onWarning: (w) => {
            console.warn(w);
            notice(
              t("syncrun_warning", { pluginName, message: w.message }),
              10 * 1000
            );
          },
        }
      );
    } catch (e) {
      // runSync never throws; this is reading the secrets, building the
      // stores or the vault id.
      console.error(e);
      const secretMsg = this.describeSecretError(e);
      if (secretMsg !== undefined) {
        // Shown for automatic runs too (once per load): nothing syncs until
        // the secret is fixed.
        if (byUser || !this.secretErrorShown) {
          this.secretErrorShown = true;
          new Notice(secretMsg, this.failureNoticeMs());
        }
      } else {
        notice(
          t("syncrun_failed", {
            pluginName,
            message: (e as Error)?.message ?? String(e),
          }),
          this.failureNoticeMs()
        );
      }
    } finally {
      try {
        await remote?.close();
      } catch (e) {
        // nothing to release
      }
      this.running = undefined;
      if (running.stopping) {
        this.hasPendingSyncOnSave = false; // or the next sync would start at once
      }
      hideProgress?.();
      letScreenSleep?.();
      if (this.syncRibbon !== undefined) {
        setIcon(this.syncRibbon, iconNameSyncWait);
        this.syncRibbon.setAttribute("aria-label", pluginName);
      }
    }

    // also after a sync that stopped halfway
    if (engineSettings.syncConfigDir) {
      try {
        await applyPluginLists(this.app, listsBefore);
      } catch (e) {
        console.error(e);
      }
    }
    await this.reportSyncResult(triggerSource, result, notice);
    this.syncEvent?.trigger("SYNC_DONE");
  }

  /**
   * Ribbon and status bar while a sync runs. Without a status bar, a sync that the user started
   * has a notice instead. Returns the function that ends it.
   */
  private showProgress(run: RunningSync, byUser: boolean) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    const pluginName = this.manifest.name;
    if (this.syncRibbon !== undefined) {
      setIcon(this.syncRibbon, iconNameSyncRunning);
      this.syncRibbon.setAttribute(
        "aria-label",
        t("syncrun_syncingribbon", { pluginName, triggerSource: run.source })
      );
    }
    let message: Notice | undefined;
    if (byUser) {
      const start = t(
        run.source === "dry" ? "syncrun_start_dry" : "syncrun_start",
        { pluginName }
      );
      if (this.statusBarElement !== undefined) {
        new Notice(start);
      } else {
        message = new Notice(start, 0);
        message.containerEl.addEventListener("click", () =>
          this.showRunningSync()
        );
      }
    }
    const prefix = getStatusBarShortMsgFromSyncSource(t, run.source);
    const show = () => {
      const text = prefix + progressOf(t, run).text;
      this.statusBarElement?.setText(text);
      this.statusBarElement?.setAttribute(
        "aria-label",
        run.progress === undefined ? text : `${text}: ${run.progress.key}`
      );
      message?.setMessage(`${pluginName}: ${text}`);
    };
    show();
    const timer = window.setInterval(show, 500);
    return () => {
      window.clearInterval(timer);
      message?.hide();
    };
  }

  /** The dialog with the progress of the sync that runs, if one does. */
  private showRunningSync() {
    const run = this.running;
    if (run === undefined) {
      return;
    }
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    new SyncProgressModal(
      this.app,
      t,
      run,
      getStatusBarShortMsgFromSyncSource(t, run.source),
      () => this.running === run
    ).open();
  }

  /** On a phone or tablet a failure stays until it is tapped: the sync takes long there. */
  private failureNoticeMs() {
    return Platform.isMobile ? 0 : 15 * 1000;
  }

  /**
   * Writes the latest sync plans to a file in the plugin's folder. Nobody can open that folder on
   * a phone or tablet, so there the share sheet opens with the file.
   */
  async exportSyncPlans(howMany: number, onlyChange: boolean) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    const preparing = new Notice(t("settings_syncplans_preparing"), 0);
    try {
      const path = await exportVaultSyncPlansToFiles(
        this.db,
        this.app.vault,
        this.vaultRandomID,
        howMany,
        onlyChange,
        `${this.manifest.dir}/debug/`
      );
      preparing.hide();
      if (!Platform.isMobileApp || !(await shareFile(this.app, path))) {
        new Notice(
          t("settings_syncplans_notice", { path }),
          this.failureNoticeMs()
        );
      }
    } catch (e) {
      console.error(e);
      preparing.hide();
      new Notice(
        t("syncrun_warning", {
          pluginName: this.manifest.name,
          message: errorMessage(e),
        }),
        this.failureNoticeMs()
      );
    }
  }

  /** Status bar times, notices, the stored plan and the guard-override offer. */
  async reportSyncResult(
    s: SyncTriggerSourceType,
    result: SyncResult | undefined,
    notice: (msg: string, timeout?: number) => void
  ) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    const pluginName = this.manifest.name;
    const stoppedByUser = result?.abortReason === "cancelled";
    if (result?.status !== "dry_run" && !stoppedByUser) {
      if (result?.status === "ok") {
        const ts = Date.now();
        await upsertLastSuccessSyncTimeByVault(this.db, this.vaultRandomID, ts);
        this.updateLastSyncMsg(ts, null);
      } else if (result?.status !== "rejected_already_running") {
        const ts = Date.now();
        await upsertLastFailedSyncTimeByVault(this.db, this.vaultRandomID, ts);
        this.updateLastSyncMsg(null, ts);
      }
    } else {
      this.updateLastSyncMsg(
        await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
        await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
      );
    }
    if (result === undefined) {
      return;
    }

    const { plan, ...summary } = result;
    console.info(`${pluginName}: sync result`, summary);
    for (const f of result.failures) {
      console.error(`${pluginName}: ${f.action} ${f.key}: ${f.message}`);
    }
    const stopped =
      result.abortReason === "stalled" || result.abortReason === "cancelled";
    if (plan !== undefined || stopped || s === "manual") {
      try {
        await insertSyncPlanRecordByVault(
          this.db,
          { result: summary, plan },
          this.vaultRandomID,
          "s3"
        );
      } catch (e) {
        console.error(e);
      }
    }

    const c = result.countsByAction;
    const counts = {
      up: (c.upload_create ?? 0) + (c.upload_overwrite ?? 0),
      down: (c.download_create ?? 0) + (c.download_overwrite ?? 0),
      delRemote: c.delete_remote ?? 0,
      delLocal: c.delete_local ?? 0,
      // nothing was lost where both versions were merged
      conflicts: result.conflicts.filter((x) => x.rule !== "merged").length,
    };
    const problem = (msg: string) => notice(msg, this.failureNoticeMs());
    if (stopped) {
      const msg = t("syncrun_warning", {
        pluginName,
        message: this.abortText(result.abortReason, result.abortDetail),
      });
      if (result.abortReason === "cancelled") {
        new Notice(msg); // the user stopped it, whatever started it
      } else {
        problem(msg);
      }
      return;
    }
    switch (result.status) {
      case "ok":
        this.decisionShown = false;
        notice(t("syncrun_done", { pluginName, ...counts }));
        break;
      case "dry_run":
        notice(t("syncrun_done_dry", { pluginName, ...counts }), 10 * 1000);
        break;
      case "partial": {
        const f = result.failures[0];
        const r = result.runtimeSkips[0];
        const first =
          f !== undefined
            ? `${f.key}: ${f.message}`
            : r !== undefined
              ? `${r.key}: ${r.reason}`
              : this.abortText(result.abortReason, result.abortDetail);
        problem(
          t("syncrun_partial", {
            pluginName,
            failures: `${result.failures.length}`,
            skipped: `${result.runtimeSkips.length}`,
            first,
          })
        );
        break;
      }
      case "aborted":
        if (
          result.abortReason === "guard_tripped" &&
          s === "manual" &&
          result.guard !== undefined
        ) {
          new GuardOverrideModal(this.app, this, result.guard).open();
        } else if (
          (result.abortReason === "local_mostly_missing_with_history" ||
            result.abortReason === "remote_mostly_missing_with_history") &&
          s === "manual" &&
          result.missing !== undefined &&
          plan !== undefined
        ) {
          new MissingFilesModal(this.app, this, result.missing, plan).open();
        } else {
          const msg = t("syncrun_aborted", {
            pluginName,
            reason: this.abortText(result.abortReason, result.abortDetail),
          });
          if (
            s !== "manual" &&
            s !== "dry" &&
            !this.decisionShown &&
            NEEDS_USER.includes(result.abortReason)
          ) {
            // Shown once per load: nothing syncs until the user decides.
            this.decisionShown = true;
            new Notice(msg, this.failureNoticeMs());
          } else {
            problem(msg);
          }
        }
        break;
      default:
        break;
    }
  }

  abortText(reason: AbortReason | undefined, detail: string | undefined) {
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    if (reason === undefined) {
      return detail ?? "";
    }
    return t(`syncrun_abort_${reason}` as TransItemType, {
      detail: detail ?? "",
    });
  }

  async onload() {
    console.info(`loading plugin ${this.manifest.id}`);

    const { iconSvgSyncWait, iconSvgSyncRunning, iconSvgLogs } = getIconSvg();

    addIcon(iconNameSyncWait, iconSvgSyncWait);
    addIcon(iconNameSyncRunning, iconSvgSyncRunning);
    addIcon(iconNameLogs, iconSvgLogs);

    this.hasPendingSyncOnSave = false;

    this.syncEvent = new Events();

    await this.loadSettings();

    // MUST after loadSettings and before prepareDB
    const profileID: string = this.getCurrProfileID();

    // lang should be load early, but after settings
    this.i18n = new I18n(this.settings.lang!, async (lang: LangTypeAndAuto) => {
      this.settings.lang = lang;
      await this.saveSettings();
    });
    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };
    this.reportSecretMigrationFailures(this.secretMigrationFailures);
    this.secretMigrationFailures = [];

    // Registered as early as possible: when a settings link or QR code opens
    // Obsidian from cold, the link arrives while the plugins are still loading.
    this.registerObsidianProtocolHandler(COMMAND_URI, async (inputParams) => {
      const parsed = parseSettingsLink(inputParams);
      if (parsed.status === "error") {
        new Notice(`${this.manifest.name}: ${t(parsed.reason)}`, 10 * 1000);
        return;
      }
      new ImportSettingsModal(this.app, this, parsed.result).open();
    });

    // MUST before prepareDB()
    // And, it's also possible to be an empty string,
    // which means the vaultRandomID is read from db later!
    const vaultRandomIDFromOldConfigFile =
      await this.getVaultRandomIDFromOldConfigFile();

    // no need to await this
    this.tryToAddIgnoreFile();

    const vaultBasePath = this.getVaultBasePath();

    try {
      await this.prepareDBAndVaultRandomID(
        vaultBasePath,
        vaultRandomIDFromOldConfigFile,
        profileID
      );
    } catch (err: any) {
      new Notice(
        err?.message ?? "error of prepareDBAndVaultRandomID",
        10 * 1000
      );
      throw err;
    }

    // must AFTER preparing DB
    this.enableAutoClearOutputToDBHistIfSet();

    // must AFTER preparing DB
    this.enableAutoClearSyncPlanHist();

    this.syncRibbon = this.addRibbonIcon(
      iconNameSyncWait,
      `${this.manifest.name}`,
      async () => this.syncRun("manual")
    );

    this.enableMobileStatusBarIfSet();

    // Create Status Bar Item
    if (
      (!Platform.isMobile ||
        (Platform.isMobile && this.settings.enableMobileStatusBar)) &&
      this.settings.enableStatusBarInfo === true
    ) {
      const statusBarItem = this.addStatusBarItem();
      this.statusBarElement = statusBarItem.createEl("span");
      this.statusBarElement.setAttribute("data-tooltip-position", "top");
      this.registerDomEvent(statusBarItem, "click", () =>
        this.showRunningSync()
      );

      if (!this.isSyncing) {
        this.updateLastSyncMsg(
          await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
          await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
        );
      }
      // update statusbar text every 30 seconds
      this.registerInterval(
        window.setInterval(async () => {
          if (!this.isSyncing) {
            this.updateLastSyncMsg(
              await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
              await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
            );
          }
        }, 1000 * 30)
      );
    }

    this.addCommand({
      id: "start-sync",
      name: t("command_startsync"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("manual");
      },
    });

    this.addCommand({
      id: "start-sync-dry-run",
      name: t("command_drynrun"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("dry");
      },
    });

    const exports: [string, TransItemType, number, boolean][] = [
      [
        "export-sync-plans-1-only-change",
        "command_exportsyncplans_1_only_change",
        1,
        true,
      ],
      ["export-sync-plans-1", "command_exportsyncplans_1", 1, false],
      ["export-sync-plans-5", "command_exportsyncplans_5", 5, false],
      ["export-sync-plans-all", "command_exportsyncplans_all", -1, false],
    ];
    for (const [id, name, howMany, onlyChange] of exports) {
      this.addCommand({
        id,
        name: t(name),
        icon: iconNameLogs,
        callback: () => this.exportSyncPlans(howMany, onlyChange),
      });
    }

    this.settingTab = new RemotelySaveSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // this.registerDomEvent(document, "click", (evt: MouseEvent) => {
    //   console.info("click", evt);
    // });

    this.addCommand({
      id: "reset-sync-history",
      name: t("command_resethistory"),
      callback: async () => {
        await this.resetSyncHistory();
      },
    });

    this.enableCheckingFileStat();

    this.enableAutoSyncIfSet();
    this.enableInitSyncIfSet();
    this.toggleSyncOnSaveIfSet();

    await upsertPluginVersionByVault(
      this.db,
      this.vaultRandomID,
      this.manifest.version
    );
  }

  async onunload() {
    console.info(`unloading plugin ${this.manifest.id}`);
    this.running?.stop(); // an update loads a new copy, which does not know of this sync
    this.syncRibbon = undefined;
    if (this.appContainerObserver !== undefined) {
      this.appContainerObserver.disconnect();
      this.appContainerObserver = undefined;
    }
  }

  async loadSettings() {
    // Tolerates settings from any earlier version, including keys of removed
    // remote services; see normalizeSettings().
    this.settings = normalizeSettings(
      messyConfigToNormal(await this.loadData())
    );
    this.moveSecretsToKeychain();

    await this.saveSettings();
  }

  /** Obsidian's keychain, or undefined before Obsidian 1.11.4. */
  getSecretStore(): SecretStore | undefined {
    return getSecretStore(this.app);
  }

  /**
   * A copy of the settings with the secret values read from the keychain,
   * for the S3 client and the sync engine. Throws SecretResolutionError when
   * no S3 key is set, or when a secret named in the settings cannot be read.
   */
  getResolvedSettings(settings = this.settings): RemotelySavePluginSettings {
    const store = this.getSecretStore();
    assertS3KeySet(settings, store);
    return withResolvedSecrets(settings, store);
  }

  /**
   * Secrets in an older form go into the keychain as they are kept now
   * (src/secrets.ts): plaintext values in the settings, and an S3 key that
   * version 0.6.x kept as two secrets. Each is read back before its old form is
   * given up, and the caller saves. A crash before the save leaves the old form
   * in data.json; the next load finds the stored values and reuses their names.
   */
  moveSecretsToKeychain() {
    const store = this.getSecretStore();
    if (store === undefined) {
      return;
    }
    const res = migrateSecrets(
      removeLegacyS3Secrets(this.settings, store).settings,
      store
    );
    this.settings = res.settings;
    // Reported by onload() once i18n is ready.
    this.secretMigrationFailures = res.failures;
  }

  /** Tell the user which secrets could not be moved, and log why. */
  reportSecretMigrationFailures(failures: SecretMigrationFailure[]) {
    for (const f of failures) {
      console.warn(
        `${this.manifest.name}: ${f.field} could not be moved to the keychain: ${f.message}`
      );
      new Notice(
        this.i18n.t("secrets_migration_failed", {
          pluginName: this.manifest.name,
          field: this.secretFieldLabel(f.field),
        }),
        15 * 1000
      );
    }
  }

  secretFieldLabel(field: SecretField): string {
    return this.i18n.t(
      field === "s3Key" ? "settings_s3_key" : "settings_password"
    );
  }

  /** User-facing text for a SecretResolutionError, else undefined. */
  describeSecretError(e: unknown): string | undefined {
    if (!(e instanceof SecretResolutionError)) {
      return undefined;
    }
    const vars = {
      pluginName: this.manifest.name,
      field: this.secretFieldLabel(e.field),
      name: e.secretName,
    };
    switch (e.reason) {
      case "missing":
        return this.i18n.t("secrets_error_missing", vars);
      case "empty":
        return this.i18n.t("secrets_error_empty", vars);
      case "no_store":
        return this.i18n.t("secrets_error_no_store", vars);
      case "not_s3_key":
        return this.i18n.t("secrets_error_not_s3_key", vars);
      case "unset":
        return this.i18n.t("secrets_error_unset", vars);
    }
  }

  async saveSettings() {
    if (this.settings.obfuscateSettingFile) {
      await this.saveData(normalConfigToMessy(this.settings));
    } else {
      await this.saveData(this.settings);
    }
  }

  /** Saves new settings, and puts them to use at once. */
  async changeSettings(next: RemotelySavePluginSettings) {
    const before = this.settings;
    this.settings = next;
    try {
      await this.saveSettings();
    } catch (e) {
      // not when something newer is in use by now
      if (this.settings === next) {
        this.settings = before;
      }
      throw e;
    }
    const isNew = (key: keyof RemotelySavePluginSettings) =>
      next[key] !== before[key];
    if (isNew("autoRunEveryMilliseconds")) {
      this.enableAutoSyncIfSet();
    }
    if (isNew("syncOnSaveAfterMilliseconds")) {
      this.toggleSyncOnSaveIfSet();
    }
    if (isNew("enableMobileStatusBar") && Platform.isMobile) {
      if (next.enableMobileStatusBar) {
        this.appContainerObserver = changeMobileStatusBar("enable");
      } else {
        changeMobileStatusBar("disable", this.appContainerObserver);
        this.appContainerObserver?.disconnect();
        this.appContainerObserver = undefined;
      }
    }
    if (isNew("enableStatusBarInfo") && !Platform.isMobileApp) {
      new Notice(this.i18n.t("settings_enablestatusbar_reloadrequired_notice"));
    }
  }

  /** The settings as the user sees them: with the changes on the settings tab, saved or not. */
  get shownSettings(): RemotelySavePluginSettings {
    return this.settingTab?.editedSettings ?? this.settings;
  }

  /** Applies a settings link. */
  async importSettings(link: SettingsLinkContent) {
    await this.changeSettings(applySettingsLink(this.settings, link));
    // A link can be opened while the settings are on the screen.
    this.settingTab?.showImported();
  }

  /**
   * After 202403 the data should be of profile based.
   */
  getCurrProfileID() {
    if (this.settings.serviceType !== undefined) {
      return `${this.settings.serviceType}-default-1`;
    } else {
      throw Error("unknown serviceType in the setting!");
    }
  }

  async getVaultRandomIDFromOldConfigFile() {
    let vaultRandomID = "";
    if (this.settings.vaultRandomID !== undefined) {
      // In old version, the vault id is saved in data.json
      // But we want to store it in localForage later
      if (this.settings.vaultRandomID !== "") {
        // a real string was assigned before
        vaultRandomID = this.settings.vaultRandomID;
      }
      console.debug("vaultRandomID is no longer saved in data.json");
      delete this.settings.vaultRandomID;
      await this.saveSettings();
    }
    return vaultRandomID;
  }

  async trash(x: string) {
    if (this.settings.deleteToWhere === "obsidian") {
      await this.app.vault.adapter.trashLocal(x);
    } else {
      // "system"
      if (!(await this.app.vault.adapter.trashSystem(x))) {
        await this.app.vault.adapter.trashLocal(x);
      }
    }
  }

  getVaultBasePath() {
    if (this.app.vault.adapter instanceof FileSystemAdapter) {
      // in desktop
      return this.app.vault.adapter.getBasePath().split("?")[0];
    } else {
      // in mobile
      return this.app.vault.adapter.getResourcePath("").split("?")[0];
    }
  }

  async prepareDBAndVaultRandomID(
    vaultBasePath: string,
    vaultRandomIDFromOldConfigFile: string,
    profileID: string
  ) {
    const { db, vaultRandomID } = await prepareDBs(
      vaultBasePath,
      vaultRandomIDFromOldConfigFile,
      profileID
    );
    this.db = db;
    this.vaultRandomID = vaultRandomID;
  }

  /** Starts the timer of the automatic syncs as it is set now, in place of a running one. */
  enableAutoSyncIfSet() {
    this.app.workspace.onLayoutReady(() => {
      window.clearInterval(this.autoRunIntervalID);
      this.autoRunIntervalID = undefined;
      const every = this.settings.autoRunEveryMilliseconds ?? -1;
      if (every > 0) {
        this.autoRunIntervalID = this.registerInterval(
          window.setInterval(() => {
            this.syncRun("auto");
          }, every)
        );
      }
    });
  }

  enableInitSyncIfSet() {
    if (
      this.settings.initRunAfterMilliseconds !== undefined &&
      this.settings.initRunAfterMilliseconds !== null &&
      this.settings.initRunAfterMilliseconds > 0
    ) {
      this.app.workspace.onLayoutReady(() => {
        window.setTimeout(() => {
          this.syncRun("auto_once_init");
        }, this.settings.initRunAfterMilliseconds);
      });
    }
  }

  async _checkCurrFileModified(caller: "SYNC" | "FILE_CHANGES") {
    console.debug(`inside checkCurrFileModified`);
    const currentFile = this.app.workspace.getActiveFile();

    if (currentFile) {
      console.debug(`we have currentFile=${currentFile.path}`);
      // get the last modified time of the current file
      // if it has modified after lastSuccessSync
      // then schedule a run for syncOnSaveAfterMilliseconds after it was modified
      const lastModified = currentFile.stat.mtime;
      const lastSuccessSyncMillis = await getLastSuccessSyncTimeByVault(
        this.db,
        this.vaultRandomID
      );

      console.debug(
        `lastModified=${lastModified}, lastSuccessSyncMillis=${lastSuccessSyncMillis}`
      );

      if (
        caller === "SYNC" ||
        (caller === "FILE_CHANGES" &&
          lastModified > (lastSuccessSyncMillis ?? 1))
      ) {
        console.debug(
          `so lastModified > lastSuccessSyncMillis or it's called while syncing before`
        );
        console.debug(
          `caller=${caller}, isSyncing=${this.isSyncing}, hasPendingSyncOnSave=${this.hasPendingSyncOnSave}`
        );
        if (this.isSyncing) {
          this.hasPendingSyncOnSave = true;
          // wait for next event
          return;
        } else {
          if (this.hasPendingSyncOnSave || caller === "FILE_CHANGES") {
            this.hasPendingSyncOnSave = false;
            await this.syncRun("auto_sync_on_save");
          }
          return;
        }
      }
    } else {
      console.debug(`no currentFile here`);
    }
  }

  _syncOnSaveEvent1 = () => {
    this._checkCurrFileModified("SYNC");
  };

  _syncOnSaveEvent2 = throttle(
    async () => {
      await this._checkCurrFileModified("FILE_CHANGES");
    },
    1000 * 3,
    {
      leading: false,
      trailing: true,
    }
  );

  /** Starts or stops listening for saved files, as it is set now. */
  toggleSyncOnSaveIfSet() {
    this.app.workspace.onLayoutReady(() => {
      const { vault } = this.app;
      // first: it must not listen twice
      this.syncEvent?.off("SYNC_DONE", this._syncOnSaveEvent1);
      vault.off("modify", this._syncOnSaveEvent2);
      vault.off("create", this._syncOnSaveEvent2);
      vault.off("delete", this._syncOnSaveEvent2);
      vault.off("rename", this._syncOnSaveEvent2);
      if ((this.settings.syncOnSaveAfterMilliseconds ?? -1) <= 0) {
        return;
      }
      // listen to sync done
      this.registerEvent(
        this.syncEvent?.on("SYNC_DONE", this._syncOnSaveEvent1)!
      );
      // listen to current file save changes
      this.registerEvent(vault.on("modify", this._syncOnSaveEvent2));
      this.registerEvent(vault.on("create", this._syncOnSaveEvent2));
      this.registerEvent(vault.on("delete", this._syncOnSaveEvent2));
      this.registerEvent(vault.on("rename", this._syncOnSaveEvent2));
    });
  }

  enableMobileStatusBarIfSet() {
    this.app.workspace.onLayoutReady(() => {
      if (Platform.isMobile && this.settings.enableMobileStatusBar) {
        this.appContainerObserver = changeMobileStatusBar("enable");
      }
    });
  }

  enableCheckingFileStat() {
    this.app.workspace.onLayoutReady(() => {
      const t = (x: TransItemType, vars?: any) => {
        return this.i18n.t(x, vars);
      };
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (file instanceof TFolder) {
            // folder not supported yet
            return;
          }

          menu.addItem((item) => {
            item
              .setTitle(t("menu_check_file_stat"))
              .setIcon("file-cog")
              .onClick(async () => {
                // The same source the sync engine reads (AMENDMENTS-1 A10).
                const s = await this.app.vault.adapter.stat(file.path);
                new Notice(
                  JSON.stringify({ path: file.path, ...s }, null, 2),
                  10000
                );
              });
          });
        })
      );
    });
  }

  updateLastSyncMsg(
    lastSuccessSyncMillis: number | null | undefined,
    lastFailedSyncMillis: number | null | undefined
  ) {
    if (this.statusBarElement === undefined) return;

    // console.debug(lastSuccessSyncMillis);
    // console.debug(lastFailedSyncMillis);

    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    let lastSyncMsg = t("statusbar_lastsync_never");
    let lastSyncLabelMsg = t("statusbar_lastsync_never_label");

    const inputTs = Math.max(
      lastSuccessSyncMillis ?? -999,
      lastFailedSyncMillis ?? -999
    );
    const isSuccess =
      (lastSuccessSyncMillis ?? -999) >= (lastFailedSyncMillis ?? -999);

    if (inputTs > 0) {
      let prefix = "";
      if (isSuccess) {
        prefix = t("statusbar_sync_status_prefix_success");
      } else {
        prefix = t("statusbar_sync_status_prefix_failed");
      }

      const deltaTime = Date.now() - inputTs;
      // create human readable time
      const years = Math.floor(deltaTime / 31556952000);
      const months = Math.floor(deltaTime / 2629746000);
      const weeks = Math.floor(deltaTime / 604800000);
      const days = Math.floor(deltaTime / 86400000);
      const hours = Math.floor(deltaTime / 3600000);
      const minutes = Math.floor(deltaTime / 60000);
      const seconds = Math.floor(deltaTime / 1000);
      let timeText = "";
      if (years > 0) {
        timeText = t("statusbar_time_years", { time: years });
      } else if (months > 0) {
        timeText = t("statusbar_time_months", { time: months });
      } else if (weeks > 0) {
        timeText = t("statusbar_time_weeks", { time: weeks });
      } else if (days > 0) {
        timeText = t("statusbar_time_days", { time: days });
      } else if (hours > 0) {
        timeText = t("statusbar_time_hours", { time: hours });
      } else if (minutes > 0) {
        timeText = t("statusbar_time_minutes", { time: minutes });
      } else if (seconds > 30) {
        timeText = t("statusbar_time_lessminute");
      } else {
        timeText = t("statusbar_time_now");
      }
      const dateText = new Date(inputTs).toLocaleTimeString(
        navigator.language,
        {
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
        }
      );

      lastSyncMsg = prefix + timeText;
      lastSyncLabelMsg =
        prefix + t("statusbar_lastsync_label", { date: dateText });
    } else {
      // TODO: no idea what happened.
    }

    this.statusBarElement.setText(lastSyncMsg);
    this.statusBarElement.setAttribute("aria-label", lastSyncLabelMsg);
  }

  /**
   * Because data.json contains sensitive information,
   * We usually want to ignore it in the version control.
   * However, if there's already a an ignore file (even empty),
   * we respect the existing configure and not add any modifications.
   * @returns
   */
  async tryToAddIgnoreFile() {
    const pluginConfigDir =
      this.manifest.dir ||
      `${this.app.vault.configDir}/plugins/${this.manifest.dir}`;
    const pluginConfigDirExists =
      await this.app.vault.adapter.exists(pluginConfigDir);
    if (!pluginConfigDirExists) {
      // what happened?
      return;
    }
    const ignoreFile = `${pluginConfigDir}/.gitignore`;
    const ignoreFileExists = await this.app.vault.adapter.exists(ignoreFile);

    const contentText = "data.json\n";

    try {
      if (!ignoreFileExists) {
        // not exists, directly create
        // no need to await
        this.app.vault.adapter.write(ignoreFile, contentText);
      }
    } catch (error) {
      // just skip
    }
  }

  enableAutoClearOutputToDBHistIfSet() {
    const initClearOutputToDBHistAfterMilliseconds = 1000 * 30;

    this.app.workspace.onLayoutReady(() => {
      // init run
      window.setTimeout(() => {
        clearAllLoggerOutputRecords(this.db);
      }, initClearOutputToDBHistAfterMilliseconds);
    });
  }

  enableAutoClearSyncPlanHist() {
    const initClearSyncPlanHistAfterMilliseconds = 1000 * 45;
    const autoClearSyncPlanHistAfterMilliseconds = 1000 * 60 * 5;

    this.app.workspace.onLayoutReady(() => {
      // init run
      window.setTimeout(() => {
        clearExpiredSyncPlanRecords(this.db);
      }, initClearSyncPlanHistAfterMilliseconds);

      // scheduled run
      const intervalID = window.setInterval(() => {
        clearExpiredSyncPlanRecords(this.db);
      }, autoClearSyncPlanHistAfterMilliseconds);
      this.registerInterval(intervalID);
    });
  }
}

/**
 * AMENDMENTS-1 A18: most of the synced files are gone from one side. That is what a wrong or half
 * loaded vault looks like, and also a large move. The user sees the numbers and decides.
 */
class MissingFilesModal extends Modal {
  constructor(
    app: App,
    readonly plugin: RemotelySavePlugin,
    readonly missing: MissingEvaluation,
    readonly plan: SyncPlan
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, missing } = this;
    const t = (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars);
    const count = (...actions: PlanAction[]) =>
      `${this.plan.items.filter((x) => actions.includes(x.action)).length}`;
    contentEl.createEl("h2", { text: t("modal_missing_title") });
    for (const [side, key] of [
      ["local", "modal_missing_local"],
      ["remote", "modal_missing_remote"],
    ] as const) {
      if (missing[side].mostly) {
        contentEl.createEl("p", {
          text: t(key, {
            missing: `${missing[side].missing}`,
            base: `${missing.base}`,
            added: `${missing[side].added}`,
          }),
        });
      }
    }
    contentEl.createEl("p", { text: t("modal_missing_check") });
    contentEl.createEl("p", { text: t("modal_missing_effect") });
    const list = contentEl.createEl("ul");
    const effects = [
      ["modal_missing_upload", count("upload_create", "upload_overwrite")],
      [
        "modal_missing_download",
        count("download_create", "download_overwrite"),
      ],
      ["modal_missing_delete_remote", count("delete_remote")],
      ["modal_missing_delete_local", count("delete_local")],
    ] as const;
    for (const [key, n] of effects) {
      if (n !== "0") {
        list.createEl("li", { text: t(key, { n }) });
      }
    }
    if (effects.every(([, n]) => n === "0")) {
      list.createEl("li", { text: t("modal_missing_nothing") });
    }
    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_guard_run"));
        button.setWarning();
        button.onClick(() => {
          this.close();
          this.plugin.syncRun("manual", {
            approvedChanges: this.plan.guard.m,
            approvedMissing: approvalOf(missing),
          });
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

/** REQUIREMENTS.md S4.4: a manual run that trips the guard may be run once more with an override. */
class GuardOverrideModal extends Modal {
  constructor(
    app: App,
    readonly plugin: RemotelySavePlugin,
    readonly guard: GuardEvaluation
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    const t = (x: TransItemType, vars?: any) => this.plugin.i18n.t(x, vars);
    contentEl.createEl("h2", { text: t("modal_guard_title") });
    contentEl.createEl("p", {
      text: t("modal_guard_desc", {
        m: `${this.guard.m}`,
        d: `${this.guard.d}`,
        percent: this.guard.percent.toFixed(1),
        p: `${this.guard.p}`,
      }),
    });
    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_guard_run"));
        button.setWarning();
        button.onClick(() => {
          this.close();
          this.plugin.syncRun("manual", { approvedChanges: this.guard.m });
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
