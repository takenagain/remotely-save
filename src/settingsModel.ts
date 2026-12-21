/**
 * Plugin settings: the defaults, and the normalisation applied to whatever is
 * read from disk or imported from another device.
 *
 * Pure module: no Obsidian imports and no I/O, so it can be unit-tested.
 */

import cloneDeep from "lodash/cloneDeep";
import type {
  CipherMethodType,
  ConflictActionType,
  EmptyFolderCleanType,
  ProfilerConfig,
  RemotelySavePluginSettings,
  S3Config,
  SyncModeType,
} from "./baseTypes";
import type { LangTypeAndAuto } from "./i18n";

export const DEFAULT_S3_CONFIG: S3Config = {
  s3Endpoint: "",
  s3Region: "",
  s3AccessKeyID: "",
  s3SecretAccessKey: "",
  s3BucketName: "",
  bypassCorsLocally: true,
  partsConcurrency: 20,
  forcePathStyle: false,
  remotePrefix: "",
  useAccurateMTime: false, // every listed object costs one extra HEAD request
  reverseProxyNoSignUrl: "",
  generateFolderObject: false,
};

export const DEFAULT_PROFILER_CONFIG: ProfilerConfig = {
  enable: false,
  enablePrinting: false,
  recordSize: false,
};

/** The sync modes shown in the settings screen, in display order. */
export const SYNC_MODES: readonly SyncModeType[] = [
  "bidirectional",
  "incremental_pull_only",
  "incremental_push_only",
];

/** The conflict actions shown in the settings screen, in display order. */
export const CONFLICT_ACTIONS: readonly ConflictActionType[] = [
  "keep_newer",
  "keep_larger",
];

const CIPHER_METHODS: readonly CipherMethodType[] = [
  "rclone-base64",
  "openssl-base64",
];

const DELETE_DESTINATIONS = ["system", "obsidian"] as const;

const EMPTY_FOLDER_CLEAN_TYPES: readonly EmptyFolderCleanType[] = [
  "skip",
  "clean_both",
];

export const DEFAULT_SETTINGS: RemotelySavePluginSettings = {
  s3: DEFAULT_S3_CONFIG,
  password: "",
  serviceType: "s3",
  currLogLevel: "info",
  autoRunEveryMilliseconds: -1,
  initRunAfterMilliseconds: -1,
  syncOnSaveAfterMilliseconds: -1,
  agreeToUploadExtraMetadata: true,
  concurrency: 5,
  syncConfigDir: false,
  syncBookmarks: false,
  syncUnderscoreItems: false,
  lang: "auto",
  logToDB: false,
  skipSizeLargerThan: -1,
  ignorePaths: [],
  onlyAllowPaths: [],
  enableStatusBarInfo: true,
  deleteToWhere: "system",
  agreeToUseSyncV3: false,
  conflictAction: "keep_newer",
  howToCleanEmptyFolder: "clean_both",
  protectModifyPercentage: 50,
  syncDirection: "bidirectional",
  obfuscateSettingFile: true,
  enableMobileStatusBar: false,
  encryptionMethod: "rclone-base64",
  profiler: DEFAULT_PROFILER_CONFIG,
};

type UnknownRecord = Record<string, unknown>;

const isRecord = (x: unknown): x is UnknownRecord =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const asBool = (x: unknown, fallback: boolean) =>
  typeof x === "boolean" ? x : fallback;

const asString = (x: unknown, fallback: string) =>
  typeof x === "string" ? x : fallback;

const asNumber = (x: unknown, fallback: number) =>
  typeof x === "number" && Number.isFinite(x) ? x : fallback;

const asPositiveInt = (x: unknown, fallback: number) =>
  typeof x === "number" && Number.isInteger(x) && x > 0 ? x : fallback;

const asStringList = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((y): y is string => typeof y === "string") : [];

const oneOf = <T extends string>(
  x: unknown,
  allowed: readonly T[],
  fallback: T
): T =>
  typeof x === "string" && (allowed as readonly string[]).includes(x)
    ? (x as T)
    : fallback;

export const normalizeS3Config = (raw: unknown): S3Config => {
  const src = isRecord(raw) ? raw : {};
  const d = DEFAULT_S3_CONFIG;
  return {
    // keep sub-keys this version does not know about
    ...(cloneDeep(src) as Partial<S3Config>),
    s3Endpoint: asString(src.s3Endpoint, d.s3Endpoint),
    s3Region: asString(src.s3Region, d.s3Region),
    s3AccessKeyID: asString(src.s3AccessKeyID, d.s3AccessKeyID),
    s3SecretAccessKey: asString(src.s3SecretAccessKey, d.s3SecretAccessKey),
    s3BucketName: asString(src.s3BucketName, d.s3BucketName),
    bypassCorsLocally: asBool(src.bypassCorsLocally, d.bypassCorsLocally!),
    partsConcurrency: asPositiveInt(src.partsConcurrency, d.partsConcurrency!),
    forcePathStyle: asBool(src.forcePathStyle, d.forcePathStyle!),
    remotePrefix: asString(src.remotePrefix, d.remotePrefix!),
    useAccurateMTime: asBool(src.useAccurateMTime, d.useAccurateMTime!),
    reverseProxyNoSignUrl: asString(
      src.reverseProxyNoSignUrl,
      d.reverseProxyNoSignUrl!
    ),
    generateFolderObject: asBool(
      src.generateFolderObject,
      d.generateFolderObject!
    ),
  };
};

/**
 * Turn anything found in data.json (or an import) into valid settings.
 *
 * - Missing or malformed values get their defaults.
 * - The remote is always S3: any other `serviceType` becomes `s3`.
 * - `syncDirection` keeps one of the three supported modes; anything else
 *   (including the old "... and delete" modes) becomes `bidirectional`.
 * - `conflictAction` keeps `keep_newer` or `keep_larger`; anything else
 *   (including `smart_conflict`) becomes `keep_newer`.
 * - Keys this version does not know (for example the settings of removed
 *   remote services) are kept untouched, so nothing on disk is lost.
 *
 * The input is never modified.
 */
export const normalizeSettings = (raw: unknown): RemotelySavePluginSettings => {
  const src = isRecord(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;

  const password = asString(src.password, d.password);

  let encryptionMethod: CipherMethodType;
  if (
    typeof src.encryptionMethod === "string" &&
    (CIPHER_METHODS as readonly string[]).includes(src.encryptionMethod)
  ) {
    encryptionMethod = src.encryptionMethod as CipherMethodType;
  } else {
    // Settings from versions before the method could be chosen: an existing
    // password was used with the old OpenSSL format.
    encryptionMethod = password === "" ? "rclone-base64" : "openssl-base64";
  }

  const profilerRaw = isRecord(src.profiler) ? src.profiler : {};

  const known: RemotelySavePluginSettings = {
    s3: normalizeS3Config(src.s3),
    password: password,
    serviceType: "s3",
    currLogLevel: asString(src.currLogLevel, d.currLogLevel!),
    autoRunEveryMilliseconds: asNumber(
      src.autoRunEveryMilliseconds,
      d.autoRunEveryMilliseconds!
    ),
    initRunAfterMilliseconds: asNumber(
      src.initRunAfterMilliseconds,
      d.initRunAfterMilliseconds!
    ),
    syncOnSaveAfterMilliseconds: asNumber(
      src.syncOnSaveAfterMilliseconds,
      d.syncOnSaveAfterMilliseconds!
    ),
    agreeToUploadExtraMetadata: asBool(
      src.agreeToUploadExtraMetadata,
      d.agreeToUploadExtraMetadata!
    ),
    concurrency: asPositiveInt(src.concurrency, d.concurrency!),
    syncConfigDir: asBool(src.syncConfigDir, d.syncConfigDir!),
    syncBookmarks: asBool(src.syncBookmarks, d.syncBookmarks!),
    syncUnderscoreItems: asBool(
      src.syncUnderscoreItems,
      d.syncUnderscoreItems!
    ),
    lang: asString(src.lang, d.lang!) as LangTypeAndAuto,
    logToDB: false, // deprecated, always off
    skipSizeLargerThan: asNumber(src.skipSizeLargerThan, d.skipSizeLargerThan!),
    ignorePaths: asStringList(src.ignorePaths),
    onlyAllowPaths: asStringList(src.onlyAllowPaths),
    enableStatusBarInfo: asBool(
      src.enableStatusBarInfo,
      d.enableStatusBarInfo!
    ),
    deleteToWhere: oneOf(src.deleteToWhere, DELETE_DESTINATIONS, "system"),
    agreeToUseSyncV3: asBool(src.agreeToUseSyncV3, d.agreeToUseSyncV3!),
    conflictAction: oneOf(src.conflictAction, CONFLICT_ACTIONS, "keep_newer"),
    howToCleanEmptyFolder: oneOf(
      src.howToCleanEmptyFolder,
      EMPTY_FOLDER_CLEAN_TYPES,
      "clean_both"
    ),
    protectModifyPercentage: Math.min(
      100,
      Math.max(
        0,
        asNumber(src.protectModifyPercentage, d.protectModifyPercentage!)
      )
    ),
    syncDirection: oneOf(src.syncDirection, SYNC_MODES, "bidirectional"),
    obfuscateSettingFile: asBool(
      src.obfuscateSettingFile,
      d.obfuscateSettingFile!
    ),
    enableMobileStatusBar: asBool(
      src.enableMobileStatusBar,
      d.enableMobileStatusBar!
    ),
    encryptionMethod: encryptionMethod,
    profiler: {
      enable: asBool(profilerRaw.enable, false),
      enablePrinting: asBool(profilerRaw.enablePrinting, false),
      recordSize: asBool(profilerRaw.recordSize, false),
    },
  };

  // Unknown keys first, so every known key is replaced by its normalised value.
  return Object.assign(
    cloneDeep(src),
    known
  ) as unknown as RemotelySavePluginSettings;
};
