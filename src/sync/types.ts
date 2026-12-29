/**
 * Sync engine types. Types and interfaces only: this file contains no runtime code.
 *
 * Design: docs/engine/DESIGN.md. Requirements: docs/engine/REQUIREMENTS.md.
 * Clean-room: nothing in this file is derived from pro/. It imports nothing, so that the engine
 * core stays independent of Obsidian, the AWS SDK and the plugin settings file.
 *
 * Conventions:
 * - A "key" is a vault-relative POSIX path of a file, without a leading "/".
 *   Folder paths, where they appear, end with "/".
 * - Times are integer milliseconds since the Unix epoch.
 * - Sizes are bytes.
 */

// ---------------------------------------------------------------------------
// Settings (DESIGN.md section 14)
// ---------------------------------------------------------------------------

/** The three user-selectable modes (REQUIREMENTS M1). */
export type SyncMode = "bidirectional" | "pull" | "push";

/** Values found in old data.json files. Mapped to SyncMode on load (REQUIREMENTS M8). */
export type LegacySyncDirection =
  | "incremental_pull_only"
  | "incremental_push_only"
  | "incremental_pull_and_delete_only"
  | "incremental_push_and_delete_only";

/** Conflict policy for bidirectional mode (REQUIREMENTS C2). */
export type ConflictAction = "keep_newer" | "keep_larger";

/** Legacy conflict value, mapped to "keep_newer". */
export type LegacyConflictAction = "smart_conflict";

/** Where the engine moves local files it deletes or overwrites (S6). */
export type DeleteDestination = "system" | "obsidian";

/** Encryption part of the remote identity. "none" when the password is empty. */
export type EncryptionMode = "none" | "rclone-base64";

export type SettingsUiGroup = "basic" | "advanced";

/** Normalised engine settings, as the engine receives them (DESIGN.md 14.1). */
export interface EngineSettings {
  /** Default "bidirectional". UI group: basic. */
  syncDirection: SyncMode;
  /** Default false. UI group: basic. */
  syncConfigDir: boolean;
  /** Default "keep_newer". UI group: advanced. Ignored in one-way modes. */
  conflictAction: ConflictAction;
  /** Integer 1..20, default 5. UI group: advanced. */
  concurrency: number;
  /** 0..100, default 10. 100 disables the guard, 0 trips on any counted op. UI group: advanced. */
  protectModifyPercentage: number;
  /** JavaScript regex sources, one per entry, no flags. Default []. UI group: advanced. */
  ignorePaths: string[];
  /**
   * Top-level hidden folders (".smart-env") synced despite the hidden-folder rule, with all their
   * contents. Optional; absent means []. UI group: advanced.
   */
  syncHiddenFolders?: string[];
  /** Bytes. Values <= 0 mean "off". Default -1. UI group: advanced. */
  skipSizeLargerThan: number;
  /** Default "system". UI group: advanced. */
  deleteToWhere: DeleteDestination;
}

/** UI group per engine setting (DESIGN.md 14.1). */
export type EngineSettingsUiGroups = {
  [K in keyof EngineSettings]: SettingsUiGroup;
};

/** Top-level data.json keys that are tolerated and ignored (DESIGN.md 14.3). */
export type DroppedTopLevelSettingKey =
  | "serviceType"
  | "webdav"
  | "dropbox"
  | "onedrive"
  | "onedrivefull"
  | "webdis"
  | "googledrive"
  | "box"
  | "pcloud"
  | "yandexdisk"
  | "koofr"
  | "azureblobstorage"
  | "pro"
  | "syncBookmarks"
  | "syncUnderscoreItems"
  | "onlyAllowPaths"
  | "agreeToUseSyncV3"
  | "profiler"
  | "agreeToUploadExtraMetadata"
  | "vaultRandomID"
  | "logToDB"
  | "howToCleanEmptyFolder";

/** Keys inside data.json "s3" that are tolerated and ignored (DESIGN.md 14.3). */
export type DroppedS3SettingKey =
  | "partsConcurrency"
  | "useAccurateMTime"
  | "generateFolderObject"
  | "bypassCorsLocally";

/**
 * Engine constants (DESIGN.md sections 4.6, 8, 9). Declared as literal types so that this file
 * stays free of runtime code; the implementation defines matching values.
 */
export interface EngineConstants {
  /** Guard never trips below this many counted operations (unless p = 0). */
  GUARD_MIN_COUNT: 10;
  /** Maximum bytes of transfers in flight. 64 MiB. */
  TRANSFER_BYTE_BUDGET: 67108864;
  /** Larger files are downloaded in parts of this many plain bytes. 8 MiB. */
  PART_BYTES: 8388608;
  /** Parallel HEAD/GET probes. */
  PROBE_CONCURRENCY: 16;
  /** Circuit breaker: stop starting new operations after this many consecutive failures. */
  MAX_CONSECUTIVE_FAILURES: 10;
  /** Abort the run when more probes than this fail (AMENDMENTS-1 A7). */
  MAX_PROBE_FAILURES: 50;
  /** Prefix of the identity hash input. */
  IDENTITY_HASH_DOMAIN: "remotely-save-engine/identity/v1";
  /** A5: the "mostly missing" sanity abort applies from this many base records. */
  MOSTLY_MISSING_MIN_BASE: 20;
  /** A13: files up to this size are byte-compared when the quick check fails. 1 MiB. */
  BYTE_COMPARE_MAX: 1048576;
  /** A11: a run that makes no progress for this long is stopped. 5 minutes. */
  WATCHDOG_STALL_MS: 300000;
  /** A8: warn when a key has been skipped this many runs in a row. */
  REPEATED_SKIP_WARN_RUNS: 5;
}

// ---------------------------------------------------------------------------
// Run context and options
// ---------------------------------------------------------------------------

/** What started the run. Mirrors the plugin's existing trigger sources. */
export type SyncTrigger =
  "manual" | "dry" | "auto" | "auto_once_init" | "auto_sync_on_save";

export interface RunContext {
  /** The plugin's per-vault random id. Partitions the history store. */
  vaultId: string;
  /** vault.configDir, for example ".obsidian". No trailing "/". */
  configDir: string;
  /** manifest.id of this plugin, for example "remotely-save". */
  pluginId: string;
  trigger: SyncTrigger;
  /**
   * AMENDMENTS-1 A20: keys of files that something else keeps up to date, on every device by
   * itself. They are copied to where they are missing and deleted with the others, but one
   * version never replaces another.
   */
  updatedElsewhere?: string[];
}

export interface SyncRunOptions {
  /** Plan only: no write on either side, no history change (S9.2). */
  dryRun: boolean;
  /** One-shot guard override. Honoured only for trigger "manual" (S4.4). */
  allowGuardOverride?: boolean;
  /** The number of changes (`guard.m`) the user was shown. The override covers only these (A18). */
  approvedChanges?: number;
  /**
   * One-shot approval of a side that lost most of the synced files (A18): the numbers the user was
   * shown. Honoured only for trigger "manual", and only while no more files are missing than that.
   */
  approvedMissing?: ApprovedMissing;
  /** Return the full plan in the result of a real run too. Always included for dry runs. */
  includePlanInResult?: boolean;
  /** Bytes of file content held at once by the transfers. Default TRANSFER_BYTE_BUDGET. */
  transferByteBudget?: number;
  /** Cancellation. Checked before each operation starts. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Remote identity and history (DESIGN.md sections 3.3 to 3.5, 13)
// ---------------------------------------------------------------------------

/** Canonical remote identity. Contains no credentials. */
export interface RemoteIdentity {
  kind: "s3";
  /** Trimmed, scheme added if missing, lower-cased, no trailing "/". */
  endpoint: string;
  /** Trimmed bucket name. */
  bucket: string;
  /** "" or "a/b/" (no leading "/", exactly one trailing "/"). */
  prefix: string;
  encryption: EncryptionMode;
  /**
   * AMENDMENTS-1 A3: the configured cipher's encryption of the fixed name "remotely-save-check",
   * as stored in the encryption marker. Set by the engine after reading the marker (describe()
   * leaves it out). Part of the identity hash when present.
   */
  check?: string;
}

/**
 * AMENDMENTS-1 A3: unencrypted JSON object stored next to the remote prefix (for prefix "vault/"
 * the key "vault.remotely-save.json"; for an empty prefix ".remotely-save.json").
 */
export interface EncryptionMarker {
  format: 1;
  encryption: EncryptionMode;
  check: string;
}

export interface HistoryMeta {
  schemaVersion: 1;
  vaultId: string;
  /** Hex SHA-256 of the canonical identity string. */
  identityHash: string;
  identity: RemoteIdentity;
  createdAtMs: number;
  /** Time of the first "ok" run for this identity. Informational since AMENDMENTS-1 A8. */
  firstSyncCompletedAtMs?: number;
  lastRunAtMs?: number;
  lastRunStatus?: SyncRunStatus;
  /** AMENDMENTS-1 A8: consecutive runs in which each key was skipped or failed. */
  skipStreaks?: Record<string, number>;
}

/** What this device last knew to be identical on both sides for one key. */
export interface BaseRecord {
  key: string;
  /** AMENDMENTS-1 A4: identity hash the record was written under. Only matching records load. */
  identityHash: string;
  local: {
    size: number;
    mtimeMs: number;
  };
  remote: {
    /** Change token: the ETag verbatim, or the fallback token (DESIGN.md 4.2). */
    token: string;
    storedSize: number;
    plainSize?: number;
    clientMtimeMs?: number;
  };
  syncedAtMs: number;
  via: "upload" | "download" | "adopt";
  /** AMENDMENTS-1 A20: the content, of a file that is merged, as far as it is known. */
  text?: string;
  /**
   * AMENDMENTS-1 A21: a pull is replacing the file. The record that says this is gone once that has
   * worked. Until then the file may be missing because the pull was stopped, not deleted.
   */
  replacing?: true;
}

export type BaseChange =
  { kind: "upsert"; record: BaseRecord } | { kind: "remove"; key: string };

// ---------------------------------------------------------------------------
// Entities and listings (DESIGN.md section 3.2)
// ---------------------------------------------------------------------------

export interface LocalFile {
  key: string;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
}

export type LocalStatResult =
  { kind: "file"; file: LocalFile } | { kind: "folder"; key: string };

export interface LocalListing {
  files: LocalFile[];
  /** Folder keys with a trailing "/". Used for type conflicts and folder clean-up only. */
  folders: string[];
}

export interface RemoteFile {
  /** Plain (decrypted) key, prefix removed. */
  key: string;
  /** ETag verbatim, or "size:<storedSize>;lm:<lastModifiedMs>" when the server gives none. */
  token: string;
  /** Bytes stored on the remote (encrypted size). */
  storedSize: number;
  /** Exact plain size when derivable (no encryption, or rclone); undefined otherwise. */
  plainSize?: number;
  /** Server last-modified time (seconds precision on S3). */
  lastModifiedMs: number;
  /** From user metadata "mtime". Known only after HEAD or GET. */
  clientMtimeMs?: number;
}

/** Result of HEAD or GET: a RemoteFile plus metadata only available per object. */
export interface RemoteObjectMeta extends RemoteFile {
  clientCtimeMs?: number;
}

export interface RemoteSkippedRaw {
  /** Raw object key after the prefix (not decrypted). */
  rawKey: string;
  reason: "junk";
}

export interface RemoteDuplicate {
  /** Plain key that more than one object decrypts to. */
  key: string;
  rawKeys: string[];
}

export interface RemoteListing {
  files: RemoteFile[];
  /** Plain (best effort) or raw keys of objects ending in "/". Never acted on. */
  folderMarkers: string[];
  skippedRaw: RemoteSkippedRaw[];
  duplicates: RemoteDuplicate[];
}

// ---------------------------------------------------------------------------
// Ports (DESIGN.md section 12)
// ---------------------------------------------------------------------------

export type RemoteVersioning = "enabled" | "suspended" | "disabled" | "unknown";

export interface RemoteCapabilities {
  versioning: RemoteVersioning;
  /** True only when If-Match / If-None-Match on writes is known to work on this server. */
  conditionalWrites: boolean;
}

/** Precondition for a remote write. Enforced by the server only if conditionalWrites is true. */
export type RemoteWriteExpectation =
  { kind: "absent" } | { kind: "token"; token: string };

export interface RemoteReadResult {
  bytes: ArrayBuffer;
  meta: RemoteObjectMeta;
}

/** What a file holds: at once, or in parts that are never all in memory. */
export type FileContent = ArrayBuffer | AsyncIterable<ArrayBuffer>;

export interface RemotePartsResult {
  /** The content in order, in parts of PART_BYTES. Each part is fetched when it is asked for. */
  parts: AsyncIterable<ArrayBuffer>;
  meta: RemoteObjectMeta;
}

/**
 * Remote store port. All keys are plain vault keys. Prefix, name and content encryption, and
 * size mapping are the adapter's job (REQUIREMENTS RS1, RS2).
 *
 * Errors: methods throw a SyncPortError. `list` MUST throw rather than return a partial listing.
 */
export interface RemoteStore {
  readonly kind: string;
  /** Identity fields for the history binding. Pure, no I/O. */
  describe(): RemoteIdentity;
  /** Never throws: errors map to "unknown" / false. */
  capabilities(): Promise<RemoteCapabilities>;
  /**
   * Complete listing or throw (REQUIREMENTS RS4, S3). `onProgress` gets the number of files so
   * far.
   */
  list(
    signal?: AbortSignal,
    onProgress?: (files: number) => void
  ): Promise<RemoteListing>;
  /**
   * AMENDMENTS-1 A19: which of these files are there, from a complete listing of its own (or
   * throw). It changes nothing in what the last list() told about them.
   */
  findExisting?(
    keys: string[],
    opts?: { signal?: AbortSignal; onProgress?: (files: number) => void }
  ): Promise<Set<string>>;
  /** null when the object does not exist. */
  head(key: string): Promise<RemoteObjectMeta | null>;
  /**
   * Throws a SyncPortError with kind "precondition" if the token does not match.
   * Tokens are normalised ETags (AMENDMENTS-1 A9).
   */
  read(key: string, opts?: { expectToken?: string }): Promise<RemoteReadResult>;
  /**
   * Like read(), for files over PART_BYTES: memory use does not grow with the file. All parts
   * are of one version; if it changes meanwhile, the iteration fails with "precondition".
   */
  readParts?(
    key: string,
    opts?: { expectToken?: string }
  ): Promise<RemotePartsResult>;
  /**
   * Single PutObject. Returns the meta of the stored object, token from the PUT response.
   * Takes over `bytes`: the buffer may be empty afterwards.
   * AMENDMENTS-1 A9: token "" when the response carried no ETag (the engine then writes no base).
   */
  write(
    key: string,
    bytes: ArrayBuffer,
    opts: { mtimeMs: number; ctimeMs: number; expect: RemoteWriteExpectation }
  ): Promise<RemoteObjectMeta>;
  delete(key: string): Promise<void>;
  /** AMENDMENTS-1 A3: the stored encryption marker, or null when there is none. */
  readMarker(): Promise<EncryptionMarker | null>;
  /** AMENDMENTS-1 A3: the marker matching this store's configured encryption. No remote I/O. */
  expectedMarker(): Promise<EncryptionMarker>;
  /** AMENDMENTS-1 A3: writes expectedMarker() next to the prefix. */
  writeMarker(): Promise<void>;
  /** Release resources (for example cipher workers). */
  close(): Promise<void>;
}

/** Local store port over the vault. Applies no skip rules: the engine does. */
export interface LocalStore {
  /** Complete listing or throw. Vault files plus, if enabled, the whole config dir. */
  list(onProgress?: (files: number) => void): Promise<LocalListing>;
  /** null when nothing exists at the path. Must agree with list() for unchanged files. */
  stat(key: string): Promise<LocalStatResult | null>;
  read(key: string): Promise<ArrayBuffer>;
  /** True when write() puts one part of a content after the other on the disk. */
  readonly appends: boolean;
  /**
   * Creates parent folders. Returns the stat after writing.
   * AMENDMENTS-1 A1: never writes the target in place. The bytes go to a hidden temp file in the
   * same folder first. When `expect` is given (null = must be absent), the target is re-statted
   * and a mismatch throws a SyncPortError of kind "precondition" (temp file removed). An existing
   * target is moved to the trash when `trashExisting` is true, otherwise deleted. Then the temp
   * file is renamed into place and the mtime set where the platform allows.
   * `beforeReplace` runs after that check, just before the existing target is moved or deleted.
   */
  write(
    key: string,
    content: FileContent,
    opts: {
      mtimeMs: number;
      ctimeMs?: number;
      expect?: LocalFile | null;
      trashExisting?: boolean;
      beforeReplace?: () => Promise<void>;
    }
  ): Promise<LocalFile>;
  /** Move to the trash selected by deleteToWhere ("system" falls back to vault .trash). */
  trash(key: string): Promise<void>;
  /**
   * AMENDMENTS-1 A2: store bytes as a file called `fileName` (a bare name, no folder) in the
   * trash selected by deleteToWhere. Used for remote conflict losers.
   */
  trashBytes(fileName: string, content: FileContent): Promise<void>;
  /** AMENDMENTS-1 A1: delete leftover temp files older than one hour. Real runs only. */
  removeStaleTempFiles?(): Promise<void>;
  /** Remove the folder only if it has no files and no subfolders. Returns true if removed. */
  removeFolderIfEmpty(folderKey: string): Promise<boolean>;
}

/** Device-local history store, partitioned by vault id (DESIGN.md section 13). */
export interface HistoryStore {
  loadMeta(vaultId: string): Promise<HistoryMeta | null>;
  /** AMENDMENTS-1 A4: with identityHash, only records tagged with it are returned. */
  loadBase(vaultId: string, identityHash?: string): Promise<BaseRecord[]>;
  /** Applies all changes; each change is durable when the promise resolves. */
  apply(vaultId: string, changes: BaseChange[]): Promise<void>;
  saveMeta(meta: HistoryMeta): Promise<void>;
  /** Removes every base record of the vault first, then its meta (AMENDMENTS-1 A4). */
  reset(vaultId: string): Promise<void>;
}

export interface Clock {
  now(): number;
}

export interface Hasher {
  /** Hex SHA-256 of the UTF-8 encoding of text. */
  sha256Hex(text: string): Promise<string>;
}

export interface EnginePorts {
  local: LocalStore;
  remote: RemoteStore;
  history: HistoryStore;
  clock: Clock;
  hasher: Hasher;
}

// ---------------------------------------------------------------------------
// Errors (DESIGN.md section 10)
// ---------------------------------------------------------------------------

export type SyncErrorKind =
  | "config"
  | "listing"
  | "crypto"
  | "auth"
  | "network"
  | "precondition"
  | "not_found"
  | "local_io"
  | "guard"
  | "cancelled"
  | "unknown";

/** Shape of errors thrown by port implementations. */
export interface SyncPortError extends Error {
  readonly syncErrorKind: SyncErrorKind;
  readonly httpStatus?: number;
}

// ---------------------------------------------------------------------------
// Skip rules (DESIGN.md section 5)
// ---------------------------------------------------------------------------

/** In evaluation order. The first matching rule wins. */
export type SkipReason =
  | "invalid_key"
  | "folder_marker"
  | "plugin_data"
  | "plugin_private"
  | "junk"
  | "config_dir_disabled"
  | "hidden"
  | "workspace_state"
  | "plugin_debug_folder"
  | "ignore_paths"
  | "too_large"
  | "local_stat_invalid"
  | "duplicate_remote_key"
  | "case_conflict"
  | "type_conflict";

/** Where a key was seen. */
export type KeySource =
  "local" | "remote" | "base" | "local_folder" | "remote_marker";

export interface SkippedEntry {
  key: string;
  reason: SkipReason;
  sources: KeySource[];
  /** True if a real run removes the base record of this key (rules 1 to 11). */
  pruneBase: boolean;
}

export interface SkipRuleInput {
  settings: Pick<
    EngineSettings,
    "syncConfigDir" | "ignorePaths" | "skipSizeLargerThan" | "syncHiddenFolders"
  >;
  configDir: string;
  pluginId: string;
  local: LocalListing;
  remote: RemoteListing;
  base: BaseRecord[];
}

export interface SkipRuleOutput {
  local: LocalFile[];
  remote: RemoteFile[];
  base: BaseRecord[];
  skipped: SkippedEntry[];
  /** Set when an ignorePaths entry does not compile; the run aborts with "config_invalid". */
  configError?: string;
}

// ---------------------------------------------------------------------------
// Classification and probes (DESIGN.md section 4)
// ---------------------------------------------------------------------------

/** Side state relative to the base record. */
export type SideState = "absent" | "new" | "unchanged" | "changed" | "deleted";

export interface KeyState {
  key: string;
  local?: LocalFile;
  remote?: RemoteFile;
  base?: BaseRecord;
  localState: SideState;
  remoteState: SideState;
  /**
   * AMENDMENTS-1 A20. "merge": the changes of both sides go into one file. "presence": only
   * whether the file is there counts, not what it holds.
   */
  treat?: "merge" | "presence";
}

export type EqualBy = "quick_last_modified" | "quick_client_mtime" | "bytes";

export interface ProbeRequest {
  key: string;
  /** Run the equality steps of DESIGN.md 4.4. */
  equality: boolean;
  /** HEAD needed for keep_newer even if equality is already decided. */
  needClientMtime: boolean;
  /** B6: confirm with LocalStore.stat that the file is absent. */
  confirmLocalAbsent: boolean;
  /** B8: confirm with RemoteStore.head that the object is absent. */
  confirmRemoteAbsent: boolean;
}

export interface ProbeResult {
  key: string;
  equal?: boolean;
  equalBy?: EqualBy;
  clientMtimeMs?: number;
  /** HEAD token differed from the listed token. */
  remoteChanged?: boolean;
  /** Absence confirmation found the file (aborts the run). */
  localPresent?: boolean;
  /** Absence confirmation found the object (aborts the run). */
  remotePresent?: boolean;
  error?: { kind: SyncErrorKind; message: string };
}

// ---------------------------------------------------------------------------
// Plan (DESIGN.md sections 6 to 8)
// ---------------------------------------------------------------------------

/** Decision table rows (DESIGN.md 6.2 to 6.4). */
export type DecisionRow =
  | "N1"
  | "N2"
  | "N3"
  | "N4"
  | "B1"
  | "B2"
  | "B3"
  | "B4"
  | "B5"
  | "B6"
  | "B7"
  | "B8"
  | "B9"
  | "B10";

export type PlanAction =
  | "noop"
  | "adopt"
  | "prune_base"
  | "upload_create"
  | "upload_overwrite"
  | "download_create"
  | "download_overwrite"
  | "delete_remote"
  | "delete_local"
  | "skip";

/** Skip reasons decided at plan time. */
export type PlanSkipReason =
  | "deferred_delete_first_sync"
  | "local_only_in_pull"
  | "remote_only_in_push"
  | "source_delete_not_propagated"
  | "probe_failed"
  | "remote_changed_during_sync";

/** Skip reasons decided by the executor's pre-checks (S10). */
export type RuntimeSkipReason =
  "local_changed_during_sync" | "remote_changed_during_sync";

/** Execution groups (DESIGN.md 9.1). G5 (folder clean-up) has no plan items. */
export type ExecGroup = "G0" | "G1" | "G2" | "G3" | "G4";

export interface ConflictInfo {
  key: string;
  winner: "local" | "remote";
  /** "merged" (A20): both changes are kept, and the winner decides where they contradict. */
  rule:
    | "newer"
    | "larger"
    | "tie_remote"
    | "first_sync_remote"
    | "source_wins"
    | "merged";
  localMtimeMs: number;
  remoteMtimeMs: number;
  localSize: number;
  remoteSize?: number;
}

export interface PlanItem {
  key: string;
  row: DecisionRow;
  action: PlanAction;
  /** Group the executor runs it in. Undefined for "noop" and "skip". */
  group?: ExecGroup;
  /** True for upload_overwrite, download_overwrite, delete_remote, delete_local. */
  guardCounted: boolean;
  /** download_overwrite with local state "new" or "changed" (S6.1). */
  trashLocalFirst: boolean;
  skipReason?: PlanSkipReason;
  /** Local snapshot the executor must still see before mutating; null = must be absent. */
  expectLocal: LocalFile | null;
  /** Remote snapshot (token) the executor must still see; null = must be absent. */
  expectRemote: RemoteFile | null;
  equalBy?: EqualBy;
  conflict?: ConflictInfo;
  /** A20: merge both versions first. The action is what happens when that is not possible. */
  merge?: true;
}

export interface GuardEvaluation {
  /** protectModifyPercentage after normalisation. */
  p: number;
  /** Counted operations in the plan. */
  m: number;
  /** Distinct non-skipped keys in local, remote and base. */
  d: number;
  /** 100 * m / d, or 0 when d is 0. */
  percent: number;
  tripped: boolean;
  overridden: boolean;
}

/** One side of the A5 check. */
export interface MissingSide {
  /** Synced before, and no longer on this side. */
  missing: number;
  /** On this side, and never synced before. A moved file is one missing and one added file. */
  added: number;
  /** Fewer than half of the files synced before are present: the run stops (A5). */
  mostly: boolean;
}

export interface MissingEvaluation {
  /** Files synced before, without the ones skipped for a name collision (A16). */
  base: number;
  remote: MissingSide;
  local: MissingSide;
}

/** A18: how many missing files the user approved, per side. A side without a number is not approved. */
export interface ApprovedMissing {
  remote?: number;
  local?: number;
}

export type AbortReason =
  | "config_invalid"
  | "listing_failed"
  | "decrypt_failed"
  | "remote_empty_with_history"
  | "local_empty_with_history"
  /** AMENDMENTS-1 A5. */
  | "remote_mostly_missing_with_history"
  | "local_mostly_missing_with_history"
  | "local_listing_inconsistent"
  | "remote_listing_inconsistent"
  | "guard_tripped"
  | "too_many_failures"
  | "cancelled"
  /** AMENDMENTS-1 A11: the run made no progress for WATCHDOG_STALL_MS. */
  | "stalled";

export interface PlannerInput {
  mode: SyncMode;
  /**
   * No history for the current identity. Informational since AMENDMENTS-1 A8: first-sync
   * behaviour is per key (rows N1 to N4), and the planner does not read this flag.
   */
  firstSync: boolean;
  conflictAction: ConflictAction;
  protectModifyPercentage: number;
  allowGuardOverride: boolean;
  /** A18. */
  approvedChanges?: number;
  /** A18. */
  approvedMissing?: ApprovedMissing;
  keys: KeyState[];
  /** Probe results by key. */
  probes: Record<string, ProbeResult>;
  skipped: SkippedEntry[];
  /** Base records of the current identity before skip filtering (sanity aborts S3.3, A5). */
  baseRecordCount: number;
}

export interface SyncPlan {
  schemaVersion: 1;
  mode: SyncMode;
  firstSync: boolean;
  conflictAction: ConflictAction;
  /** Items sorted by key; exactly one per non-skipped key. */
  items: PlanItem[];
  /** Every listed key that is not planned, with its reason (K8). */
  skipped: SkippedEntry[];
  guard: GuardEvaluation;
  missing: MissingEvaluation;
  abort?: AbortReason;
  stats: {
    localFiles: number;
    remoteFiles: number;
    baseRecords: number;
    unionKeys: number;
  };
}

// Pure functions of the engine core (S9.1). Declared as types; implemented in src/sync/*.ts.
export type CanonicalIdentityFn = (raw: {
  endpoint: string;
  bucket: string;
  prefix: string;
  password: string;
  encryptionMethod: string;
}) => RemoteIdentity;
export type ApplySkipRulesFn = (input: SkipRuleInput) => SkipRuleOutput;
export type ClassifyFn = (filtered: SkipRuleOutput) => KeyState[];
export type SelectProbesFn = (
  keys: KeyState[],
  mode: SyncMode,
  firstSync: boolean,
  conflictAction: ConflictAction
) => ProbeRequest[];
export type PlanFn = (input: PlannerInput) => SyncPlan;

// ---------------------------------------------------------------------------
// Callbacks and result (DESIGN.md section 11)
// ---------------------------------------------------------------------------

export type SyncPhase =
  | "preflight"
  | "listing"
  | "planning"
  | "probing"
  | "executing"
  | "finalizing"
  | "done";

export interface SyncProgress {
  /** Operations finished (succeeded, failed or skipped at runtime). */
  done: number;
  /** All plan items except "noop" and "skip". */
  total: number;
  key: string;
  action: PlanAction;
  group: ExecGroup;
}

export type SyncWarningCode =
  | "remote_versioning_not_enabled"
  | "case_conflict"
  | "type_conflict"
  | "duplicate_remote_key"
  | "too_large"
  | "plugin_data_on_remote"
  | "plain_size_unknown"
  | "folder_cleanup_failed"
  | "guard_override_ignored"
  /** AMENDMENTS-1 A8. */
  | "key_skipped_repeatedly";

export interface SyncWarning {
  code: SyncWarningCode;
  message: string;
  keys?: string[];
}

/** AMENDMENTS-1 A19: how far a phase before "executing" is. */
export type SyncStep =
  /** Files found so far. */
  | { phase: "listing"; local: number; remote: number }
  /** Files checked so far. */
  | { phase: "probing"; done: number; total: number };

export interface SyncCallbacks {
  onPhase?(phase: SyncPhase): void;
  onStep?(step: SyncStep): void;
  onProgress?(progress: SyncProgress): void;
  onWarning?(warning: SyncWarning): void;
}

export type SyncRunStatus =
  "ok" | "partial" | "aborted" | "dry_run" | "rejected_already_running";

export interface OpFailure {
  key: string;
  action: PlanAction;
  kind: SyncErrorKind;
  message: string;
}

export interface RuntimeSkip {
  key: string;
  action: PlanAction;
  reason: RuntimeSkipReason;
}

export interface SyncResult {
  status: SyncRunStatus;
  abortReason?: AbortReason;
  /** Human-readable detail for aborts (for example the bad regex). */
  abortDetail?: string;
  mode: SyncMode;
  /** No history existed for the current identity when the run started (informational, A8). */
  firstSync: boolean;
  /** True when this run started without history and finished with status "ok". */
  firstSyncCompleted: boolean;
  /** Executed (or, for dry runs, planned) items per action. */
  countsByAction: Partial<Record<PlanAction, number>>;
  countsBySkipReason: Partial<
    Record<SkipReason | PlanSkipReason | RuntimeSkipReason, number>
  >;
  failures: OpFailure[];
  runtimeSkips: RuntimeSkip[];
  conflicts: ConflictInfo[];
  guard?: GuardEvaluation;
  missing?: MissingEvaluation;
  warnings: SyncWarning[];
  /** Always for dry runs; for real runs only if includePlanInResult. */
  plan?: SyncPlan;
  startedAtMs: number;
  durationMs: number;
  /** AMENDMENTS-1 A19: how long each phase took. */
  phaseMs?: Partial<Record<SyncPhase, number>>;
}

/** Engine entry point (DESIGN.md section 2). Never throws: errors are in the result. */
export type RunSyncFn = (
  ports: EnginePorts,
  settings: EngineSettings,
  ctx: RunContext,
  options: SyncRunOptions,
  callbacks?: SyncCallbacks
) => Promise<SyncResult>;
