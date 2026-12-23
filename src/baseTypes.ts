/**
 * Only type defs here.
 * To avoid circular dependency.
 */

import type { LangTypeAndAuto } from "./i18n";

export const DEFAULT_CONTENT_TYPE = "application/octet-stream";

/**
 * The only remote storage this fork supports.
 */
export type ServiceType = "s3";

export interface S3Config {
  s3Endpoint: string;
  s3Region: string;
  /**
   * The key ID, "" in the saved settings: the S3 key lives in Obsidian's
   * keychain (see s3KeySecretName). Filled in only in the copy of the settings
   * given to the S3 client and to the export (src/secrets.ts), in settings
   * from versions before the keychain was used, and in imported ones.
   */
  s3AccessKeyID: string;
  /** The secret access key, see s3AccessKeyID. */
  s3SecretAccessKey: string;
  s3BucketName: string;

  /** Name of the secret in Obsidian's keychain holding the S3 key (both parts); "" for none. */
  s3KeySecretName?: string;
  /** @deprecated Version 0.6.x: name of a secret with the key ID alone. Only read by src/secrets.ts. */
  s3AccessKeyIDSecretName?: string;
  /** @deprecated Version 0.6.x: name of a secret with the secret access key alone. */
  s3SecretAccessKeySecretName?: string;

  forcePathStyle?: boolean;
  remotePrefix?: string;
  reverseProxyNoSignUrl?: string;

  /**
   * @deprecated Dropped (docs/engine/DESIGN.md 14.3). Tolerated in data.json and never read by
   * the sync engine; only the legacy FakeFsS3 listing still looks at them.
   */
  partsConcurrency?: number;
  /** @deprecated Dropped, see partsConcurrency. */
  useAccurateMTime?: boolean;
  /** @deprecated Dropped, see partsConcurrency. */
  generateFolderObject?: boolean;
  /** @deprecated Dropped: requests always go through Obsidian's requestUrl (AMENDMENTS-1 A11). */
  bypassCorsLocally?: boolean;
}

/** The three sync modes (docs/engine/REQUIREMENTS.md M1, legacy values mapped by M8). */
export type SyncModeType = "bidirectional" | "pull" | "push";

/**
 * The only encryption method. The value is stored in the settings and is part of the sync
 * identity (the marker file and the identity hash), so it must never be renamed.
 */
export type CipherMethodType = "rclone-base64";

export interface RemotelySavePluginSettings {
  s3: S3Config;

  /** Plaintext vault encryption password: "" once it is in Obsidian's keychain. */
  password: string;
  /** Name of the secret in Obsidian's keychain holding the vault password; "" for none. */
  passwordSecretName?: string;
  serviceType: ServiceType;
  currLogLevel?: string;
  autoRunEveryMilliseconds?: number;
  initRunAfterMilliseconds?: number;
  syncOnSaveAfterMilliseconds?: number;

  concurrency?: number;
  syncConfigDir?: boolean;
  lang?: LangTypeAndAuto;
  skipSizeLargerThan?: number;
  ignorePaths?: string[];
  syncHiddenFolders?: string[];
  enableStatusBarInfo?: boolean;
  deleteToWhere?: "system" | "obsidian";
  conflictAction?: ConflictActionType;

  protectModifyPercentage?: number;
  syncDirection?: SyncModeType;

  obfuscateSettingFile?: boolean;

  enableMobileStatusBar?: boolean;

  encryptionMethod?: CipherMethodType;

  /**
   * @deprecated Read once on load to migrate the old vault id, then removed.
   */
  vaultRandomID?: string;
}

export const COMMAND_URI = "remotely-save";

export type ConflictActionType = "keep_newer" | "keep_larger";

/**
 * uniform representation
 * everything should be flat and primitive, so that we can copy.
 */
export interface Entity {
  key?: string;
  keyEnc?: string;
  keyRaw: string;
  mtimeCli?: number;
  mtimeCliFmt?: string;
  ctimeCli?: number;
  ctimeCliFmt?: string;
  mtimeSvr?: number;
  mtimeSvrFmt?: string;
  prevSyncTime?: number;
  prevSyncTimeFmt?: string;
  size?: number; // might be unknown or to be filled
  sizeEnc?: number;
  sizeRaw: number;
  hash?: string;
  etag?: string;
  synthesizedFolder?: boolean;
  synthesizedFile?: boolean;
}

export interface UploadedType {
  entity: Entity;
  mtimeCli?: number;
}

export const DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX =
  "sync_plans_hist_exported_on_";

export type SyncTriggerSourceType =
  | "manual"
  | "dry"
  | "auto"
  | "auto_once_init"
  | "auto_sync_on_save";
