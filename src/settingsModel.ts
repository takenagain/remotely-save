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
  RemotelySavePluginSettings,
  S3Config,
  SyncModeType,
} from "./baseTypes";
import type { LangTypeAndAuto } from "./i18n";
import type { EngineSettings } from "./sync/types";

export const DEFAULT_S3_CONFIG: S3Config = {
  s3Endpoint: "",
  s3Region: "",
  s3AccessKeyID: "",
  s3SecretAccessKey: "",
  s3BucketName: "",
  s3KeySecretName: "",
  forcePathStyle: false,
  remotePrefix: "",
  reverseProxyNoSignUrl: "",
};

/** The sync modes shown in the settings screen, in display order. */
export const SYNC_MODES: readonly SyncModeType[] = [
  "bidirectional",
  "pull",
  "push",
];

/** The conflict actions shown in the settings screen, in display order. */
export const CONFLICT_ACTIONS: readonly ConflictActionType[] = [
  "keep_newer",
  "keep_larger",
];

const DELETE_DESTINATIONS = ["system", "obsidian"] as const;

/** The settings of a new device. */
export const DEFAULT_SETTINGS: RemotelySavePluginSettings = {
  s3: DEFAULT_S3_CONFIG,
  password: "",
  passwordSecretName: "",
  serviceType: "s3",
  currLogLevel: "info",
  autoRunEveryMilliseconds: -1,
  initRunAfterMilliseconds: 10 * 1000,
  syncOnSaveAfterMilliseconds: -1,
  concurrency: 5,
  syncConfigDir: true,
  lang: "auto",
  skipSizeLargerThan: -1,
  // the index of Smart Connections, except its large files, which it makes again itself
  ignorePaths: ["^\\.smart-env/multi/"],
  syncHiddenFolders: [".smart-env"],
  enableStatusBarInfo: true,
  deleteToWhere: "obsidian",
  conflictAction: "keep_newer",
  protectModifyPercentage: 10,
  syncDirection: "bidirectional",
  obfuscateSettingFile: true,
  enableMobileStatusBar: false,
  encryptionMethod: "rclone-base64",
};

/**
 * The defaults of all versions before 0.8.0. They never change: a setting that is missing has the
 * value it has here, both in the settings an older version left and in a settings link.
 */
export const DEFAULTS_BEFORE_0_8: RemotelySavePluginSettings = {
  ...DEFAULT_SETTINGS,
  autoRunEveryMilliseconds: -1,
  initRunAfterMilliseconds: -1,
  syncOnSaveAfterMilliseconds: -1,
  concurrency: 5,
  syncConfigDir: false,
  skipSizeLargerThan: -1,
  ignorePaths: [],
  syncHiddenFolders: [],
  enableStatusBarInfo: true,
  deleteToWhere: "system",
  conflictAction: "keep_newer",
  protectModifyPercentage: 10,
  syncDirection: "bidirectional",
};

/**
 * REQUIREMENTS.md M8: the old one-way values map to the two one-way modes, anything else to
 * bidirectional.
 */
export const normalizeSyncDirection = (x: unknown): SyncModeType => {
  switch (x) {
    case "pull":
    case "incremental_pull_only":
    case "incremental_pull_and_delete_only":
      return "pull";
    case "push":
    case "incremental_push_only":
    case "incremental_push_and_delete_only":
      return "push";
    default:
      return "bidirectional";
  }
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

const clamped = (x: unknown, min: number, max: number, fallback: number) =>
  typeof x === "number" && Number.isFinite(x)
    ? Math.min(max, Math.max(min, x))
    : fallback;

/** The longest delay of setTimeout() and setInterval(): with a longer one they fire at once. */
const MAX_DELAY = 2 ** 31 - 1;

/** A delay in milliseconds, or -1 for "off". */
const asDelay = (x: unknown, min: number) =>
  typeof x === "number" && x > 0 ? clamped(x, min, MAX_DELAY, -1) : -1;

const asStringList = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((y): y is string => typeof y === "string") : [];

/** Top-level hidden folder names: one segment starting with ".", not "." or "..". */
export const asHiddenFolderList = (x: unknown): string[] => [
  ...new Set(
    asStringList(x)
      .map((y) => y.trim().replace(/\/+$/, ""))
      .filter((y) => /^\.[^/]+$/.test(y) && y !== "..")
  ),
];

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
    // keep sub-keys this version does not know about, and dropped ones (DESIGN.md 14.3)
    ...(cloneDeep(src) as Partial<S3Config>),
    s3Endpoint: asString(src.s3Endpoint, d.s3Endpoint),
    s3Region: asString(src.s3Region, d.s3Region),
    s3AccessKeyID: asString(src.s3AccessKeyID, d.s3AccessKeyID),
    s3SecretAccessKey: asString(src.s3SecretAccessKey, d.s3SecretAccessKey),
    s3BucketName: asString(src.s3BucketName, d.s3BucketName),
    s3KeySecretName: asString(src.s3KeySecretName, d.s3KeySecretName!),
    forcePathStyle: asBool(src.forcePathStyle, d.forcePathStyle!),
    remotePrefix: asString(src.remotePrefix, d.remotePrefix!),
    reverseProxyNoSignUrl: asString(
      src.reverseProxyNoSignUrl,
      d.reverseProxyNoSignUrl!
    ),
  };
};

/**
 * Turn anything found in data.json (or an import) into valid settings
 * (docs/engine/DESIGN.md section 14).
 *
 * - Without any settings (a new device) they are the defaults. A value that is missing from
 *   existing settings, or malformed, gets the default from before version 0.8.0, so that an update
 *   changes nothing.
 * - The remote is always S3: any other `serviceType` becomes `s3`.
 * - `syncDirection` maps legacy values (REQUIREMENTS.md M8).
 * - `conflictAction` keeps `keep_newer` or `keep_larger`; anything else
 *   (including `smart_conflict`) becomes `keep_newer` (C2).
 * - `concurrency` is clamped to 1 to 20, `protectModifyPercentage` to 0 to 100.
 * - Automatic syncs are at least a minute apart: a sync lists the whole bucket, which
 *   may be billed.
 * - The secrets keep both forms: a plaintext value (not moved yet) and the name of a
 *   secret in Obsidian's keychain (src/secrets.ts).
 * - Keys this version does not know, and dropped keys (DESIGN.md 14.3, for example the
 *   settings of removed remote services), are kept untouched and ignored.
 *
 * The input is never modified.
 */
export const normalizeSettings = (raw: unknown): RemotelySavePluginSettings => {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    return cloneDeep(DEFAULT_SETTINGS);
  }
  const src = raw;
  const d = DEFAULTS_BEFORE_0_8;

  const password = asString(src.password, d.password);
  // Name of the keychain secret holding the password (src/secrets.ts).
  const passwordSecretName = asString(
    src.passwordSecretName,
    d.passwordSecretName!
  );

  // RClone Crypt is the only method, whatever is stored. A bucket that still holds
  // OpenSSL-encrypted files stops the sync with decrypt_failed before anything is changed.
  const encryptionMethod: CipherMethodType = "rclone-base64";

  const known: RemotelySavePluginSettings = {
    s3: normalizeS3Config(src.s3),
    password: password,
    passwordSecretName: passwordSecretName,
    serviceType: "s3",
    currLogLevel: asString(src.currLogLevel, d.currLogLevel!),
    autoRunEveryMilliseconds: asDelay(src.autoRunEveryMilliseconds, 60 * 1000),
    initRunAfterMilliseconds: asDelay(src.initRunAfterMilliseconds, 1),
    syncOnSaveAfterMilliseconds: asNumber(
      src.syncOnSaveAfterMilliseconds,
      d.syncOnSaveAfterMilliseconds!
    ),
    concurrency: Math.round(clamped(src.concurrency, 1, 20, d.concurrency!)),
    syncConfigDir: asBool(src.syncConfigDir, d.syncConfigDir!),
    lang: asString(src.lang, d.lang!) as LangTypeAndAuto,
    skipSizeLargerThan: asNumber(src.skipSizeLargerThan, d.skipSizeLargerThan!),
    ignorePaths: asStringList(src.ignorePaths),
    syncHiddenFolders: asHiddenFolderList(src.syncHiddenFolders),
    enableStatusBarInfo: asBool(
      src.enableStatusBarInfo,
      d.enableStatusBarInfo!
    ),
    deleteToWhere: oneOf(src.deleteToWhere, DELETE_DESTINATIONS, "system"),
    conflictAction: oneOf(src.conflictAction, CONFLICT_ACTIONS, "keep_newer"),
    protectModifyPercentage: clamped(
      src.protectModifyPercentage,
      0,
      100,
      d.protectModifyPercentage!
    ),
    syncDirection: normalizeSyncDirection(src.syncDirection),
    obfuscateSettingFile: asBool(
      src.obfuscateSettingFile,
      d.obfuscateSettingFile!
    ),
    enableMobileStatusBar: asBool(
      src.enableMobileStatusBar,
      d.enableMobileStatusBar!
    ),
    encryptionMethod: encryptionMethod,
  };

  // Unknown keys first, so every known key is replaced by its normalised value.
  return Object.assign(
    cloneDeep(src),
    known
  ) as unknown as RemotelySavePluginSettings;
};

/** Whether there is a remote to sync with. Until then nothing can sync, and nothing should try. */
export const hasRemote = ({ s3 }: RemotelySavePluginSettings): boolean => {
  const isSet = (x: string | undefined) => (x ?? "").trim() !== "";
  return (
    isSet(s3.s3Endpoint) &&
    isSet(s3.s3BucketName) &&
    // the key, or one in an older form that could not be moved into the keychain yet
    (isSet(s3.s3KeySecretName) ||
      isSet(s3.s3AccessKeyIDSecretName) ||
      isSet(s3.s3AccessKeyID))
  );
};

/** The settings the sync engine reads (DESIGN.md 14.1), from normalised plugin settings. */
export const toEngineSettings = (
  s: RemotelySavePluginSettings
): EngineSettings => ({
  syncDirection: s.syncDirection ?? "bidirectional",
  syncConfigDir: s.syncConfigDir ?? false,
  conflictAction: s.conflictAction ?? "keep_newer",
  concurrency: s.concurrency ?? 5,
  protectModifyPercentage: s.protectModifyPercentage ?? 10,
  ignorePaths: (s.ignorePaths ?? []).filter((x) => x.trim() !== ""),
  syncHiddenFolders: asHiddenFolderList(s.syncHiddenFolders),
  skipSizeLargerThan:
    (s.skipSizeLargerThan ?? -1) > 0 ? s.skipSizeLargerThan! : -1,
  deleteToWhere: s.deleteToWhere ?? "system",
});
