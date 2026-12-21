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
  s3AccessKeyID: string;
  s3SecretAccessKey: string;
  s3BucketName: string;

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

export type CipherMethodType = "rclone-base64" | "openssl-base64" | "unknown";

export interface RemotelySavePluginSettings {
  s3: S3Config;

  password: string;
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

export const DEFAULT_DEBUG_FOLDER = "_debug_remotely_save/";
export const DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX =
  "sync_plans_hist_exported_on_";

export type SyncTriggerSourceType =
  | "manual"
  | "dry"
  | "auto"
  | "auto_once_init"
  | "auto_sync_on_save";
