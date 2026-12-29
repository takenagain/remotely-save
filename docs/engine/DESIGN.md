# Sync engine: design

Status: draft for review, 2026-12-21. Requirements: [REQUIREMENTS.md](./REQUIREMENTS.md).
Types: `src/sync/types.ts`.

## 0. Clean-room statement and sources

This design was written without access to the engine it replaces.

Not opened, searched or derived from: anything under `pro/` (including `pro/tests/` and
`pro/src/langs/`), any revision of any file named `sync.ts`, any `pro/` path in git history, and
`docs/sync_algorithm/v3/design.md`, `docs/sync_algorithm/v1/`, `docs/sync_algorithm/v2/` and
`docs/pro/`. These docs are Apache-2.0, but they describe the old algorithm, so they were left
unread on purpose. `src/localdb.ts` imports a type from `pro/src/sync`. That import was not
followed.

Repository files read (Apache-2.0):

- `src/fsS3.ts` (S3 client set-up, listing, HEAD, PutObject metadata, folder markers)
- `src/fsEncrypt.ts` (name and content encryption, what the encrypted listing exposes)
- `src/fsLocal.ts`, `src/obsFolderLister.ts`, `src/fsAll.ts` (local listing, trash calls)
- `src/baseTypes.ts`, `src/misc.ts`, `src/localdb.ts` (store layout only), `src/encryptRClone.ts`
- `src/main.ts`: default settings and the plumbing around the engine call only (notices,
  ribbon, status bar, progress callback, guard message)
- `src/settings.ts` (setting keys only, via grep), `src/langs/en.json` (setting descriptions)
- `docs/sync_algorithm/README.md`, `docs/sync_algorithm/v3/intro.md` (end-user feature list),
  `docs/sync_algorithm/sync_ignoring_large_files.md`, `LICENSE`, `package.json`,
  `tests/misc.test.ts` (test conventions)
- `node_modules/@fyears/rclone-crypt/dist/index.{d.ts,js}` (`decryptedSize`, EME name cipher,
  random content nonce), `node_modules/@smithy/util-retry` (default retry attempts)

Web sources are cited inline and listed in section 19.

## 1. Research survey and chosen model

### 1.1 Survey

**Unison** (Pierce and Vouillon, [1]). Unison is a state-based synchroniser. It compares the
current replicas with an *archive*, which is the last synchronised state. The paper states that
"all state-based synchronizers store some kind of archive between synchronizations, describing
the last synchronized state of the replicas". A path has *changed* in a replica when it differs
from the archive. A correct run must "preserve user changes", "propagate only user changes" and
"stop at conflicts". A conflict is a path changed on both sides to different contents. The
manual [2] adds three relevant engineering points:

- **fastcheck**: modification time and length serve as a pseudo inode number, instead of reading
  file contents.
- **Re-check before propagating**: Unison "always does a safe check for updates just before
  propagating a change".
- **confirmbigdel**: Unison asks for confirmation "if it appears that the entire replica has been
  deleted".

Deleting the archive makes Unison "behave as though it were being run for the first time".

**rclone bisync** [3]. bisync keeps the listings of both paths from the prior run and compares
them with fresh listings. It classifies each file as new, newer, older or deleted, by size and
modtime, or by checksum where available. Safety features:

- **`--max-delete`** (default 50%) aborts when too large a share of files would be deleted, so
  that "a failed listing" is not "interpreted as all the files were deleted".
- **`--check-access`** requires marker files on both sides.
- **Abort on all files changed**: the run aborts if every previously existing file changed on one
  side.
- **Critical errors** block further runs until a `--resync`.
- **Filter changes** are detected by a hash of the filters file and also force `--resync`, so that
  newly excluded files are not seen as deleted.
- **Change versus deletion**: a file changed on one side and deleted on the other is kept ("the
  Path2 version survives").
- **Conflict resolution**: options `newer`, `larger`, `path1`, `path2`, and so on.

**ownCloud / Nextcloud (csync)** [4][5]. The client keeps a journal database. It detects remote
changes by comparing the server ETag with the value in the journal, and local changes by
comparing modification time with the value in the journal. Timestamp-based remote detection was
abandoned because it was "rather fragile without the use of NTP". When the journal is lost, the
client rebuilds it by comparing files. Conflicts keep the server version under the original name
and rename the local version to a conflict copy.

**Mutagen** [6][7]. Mutagen does a three-way merge against the last agreed content. Its
`two-way-safe` mode resolves conflicts automatically only "when no unsynchronized data is lost".
Its `one-way-safe` mode leaves extra or modified content on the target alone. Safety mechanisms
halt the session on root deletion and on root emptying ("deletes a significant amount of content
and leaves it empty"). A history reset then treats restored content as new.

**Dropbox Nucleus** [8]. Nucleus persists three trees: remote, local and synced (the merge base).
It derives operations from them instead of persisting queued work. The planner is deterministic
and tested in isolation by CanopyCheck. CanopyCheck randomly generates one tree, perturbs it into
the other two, shuffles the plan, applies it, and checks four invariants: termination, no panics,
convergence of all three trees, and no data loss. Failing inputs are minimised. Trinity runs the
full engine against an in-memory file system and network that inject failures, reorderings and
crashes, under a single seeded random generator, so that every failure reproduces from its seed.

**Syncthing** [9][10]. Each file carries a version vector of per-device counters. Devices
exchange indexes peer to peer and choose a "global" version. Conflicts (concurrent vectors) keep
the newer modification time and rename the older copy to `.sync-conflict-*`.

### 1.2 Fit to this problem

- **Topology is a star.** Every device syncs against one remote store. There is no peer-to-peer
  exchange. Each device therefore needs only its own merge base: the state it last agreed with the
  remote. Version vectors solve causality between many replicas that exchange updates without a
  central store. Here the remote store serialises all updates, and the S3 ETag already
  identifies "the version this device last saw". Version vectors would need extra per-object
  metadata that the existing 3,625 objects do not carry, and they would bring nothing that the
  base record does not. They are overkill here.
- **The remote gives a reliable change token for free.** S3 ListObjectsV2 returns key, size,
  ETag and last-modified time in pages of 1,000. Content encryption uses a random nonce per upload
  (`newNonce()` in rclone-crypt), so every upload yields a new ETag, even for identical plain
  text. That makes the ETag a change token, exactly as in csync, but useless as a content hash.
  Remote change detection therefore compares the listed ETag with the ETag stored in the base
  record. It needs no HEAD and does not depend on clocks.
- **The local side has no token.** Local change detection uses size and mtime against the base,
  like Unison fastcheck and csync. The cost is the known fastcheck blind spot: an edit that keeps
  both size and mtime is missed.
- **Remote names are deterministic.** The rclone "standard" name cipher is EME with a fixed
  tweak, so a plain key always encrypts to the same object key. Keys can be planned in plain
  text, and the adapter maps them.
- **Equality cannot be decided from the listing alone.** Remote plain contents are only
  available by download. Where equality matters and the base cannot answer (first sync, or both
  sides changed), the engine uses a read-only *probe*: size, then the rsync-style quick check
  (size plus seconds-precision mtime), then a byte comparison after download (section 4.4).
  This is what turns the upgrade of an in-sync device into a no-op.

### 1.3 Chosen model

The engine uses the standard three-way model: local listing, remote listing and a per-device base
record per key, as in Unison and Nucleus. Remote changes are detected by ETag against the base,
as in csync. Local changes are detected by size and mtime against the base, as in Unison
fastcheck. The engine is a pipeline of pure functions over in-memory listings, as in Nucleus:
skip filter, classifier, probe selector, planner. A small executor performs I/O through ports. It
re-checks state just before each mutation (Unison) and records base state per succeeded operation.

Safety layers:

- **Deletion evidence**: base record present, surviving side unchanged, absence confirmed.
- **History bound to remote identity**: a missing or different identity means first-sync mode,
  without deletions (Unison archive naming, Mutagen reset).
- **Abort on any listing error**, and on an empty side when history exists (rclone critical
  errors, Mutagen root emptying).
- **Mass-change guard** (rclone `--max-delete`).
- **Trash before overwrite**, plus bucket versioning on the remote.

Departures from Unison:

- Bidirectional conflicts are resolved automatically by `conflictAction`, as in rclone
  `--conflict-resolve`, instead of stopping. Unison's "stop at conflicts" is kept in spirit: the
  loser is never discarded, because it goes to the local trash or stays in bucket versioning.
- No rename detection (non-goal).

## 2. Architecture

```
 settings ─┐
           ▼
 ┌──────────────┐  identity, base   ┌──────────────┐
 │ HistoryStore │◀─────────────────▶│              │
 └──────────────┘                   │              │   list/stat/read/write/trash
 ┌──────────────┐  listing, ops     │   Engine     │◀──────────────────────────▶ LocalStore
 │ RemoteStore  │◀─────────────────▶│  (runSync)   │
 └──────────────┘                   │              │──▶ callbacks (phase, progress, warning)
                                    └──────────────┘──▶ SyncResult
 pure core (no I/O):  applySkipRules → classify → selectProbes → plan (+ guard)
```

Engine modules (implementation plan, `src/sync/`):

| File | Content | Pure |
|---|---|---|
| `types.ts` | all types (this deliverable) | n/a |
| `identity.ts` | `canonicalIdentity`, identity hash input string | yes |
| `skip.ts` | `applySkipRules` | yes |
| `classify.ts` | `classify`, change tokens | yes |
| `probe.ts` | `selectProbes` (pure), `runProbes` (I/O) | split |
| `plan.ts` | `plan`, conflict resolver, guard | yes |
| `execute.ts` | executor, pre-checks, base updates | no |
| `engine.ts` | `runSync` pipeline | no |
| `adapters/s3Remote.ts` | `RemoteStore` over `fsS3.ts` + `fsEncrypt.ts` | no |
| `adapters/obsidianLocal.ts` | `LocalStore` over the Obsidian vault adapter | no |
| `adapters/idbHistory.ts` | `HistoryStore` over localforage | no |

The engine core imports no Obsidian, AWS or Node module. Ports are injected.

## 3. Data model

### 3.1 Keys

A key is a vault-relative POSIX path of a file, for example `Notes/a.md` or `.obsidian/app.json`.
Keys are compared as exact JavaScript strings (code units). No normalisation is applied when
comparing. Collisions under case folding or NFC are detected and skipped (section 5.4). Folder
paths carry a trailing `/` and appear only in the local folder list, in remote folder markers, and
in skip-rule ancestor matching.

### 3.2 Entities

- `LocalFile`: `key`, `size` (bytes), `mtimeMs` (integer ms), `ctimeMs?`.
- `RemoteFile`: `key` (plain), `token` (ETag verbatim, quotes included; fallback in section 4.2),
  `storedSize` (bytes stored, that is encrypted size), `plainSize?` (exact plain size when
  derivable: no encryption, or rclone via `decryptedSize`; `undefined` otherwise),
  `lastModifiedMs` (server time, seconds precision), and `clientMtimeMs?` (from user metadata;
  only known after HEAD or GET).
- `LocalListing`: `files`, `folders` (keys with trailing `/`, used for type-conflict detection
  and folder clean-up only).
- `RemoteListing`: `files`, `folderMarkers` (raw keys ending in `/`), `skippedRaw`
  (unencrypted junk names, each with a reason), `duplicates` (plain keys produced by more than one
  object).

### 3.3 Base record

One per key that this device last saw identical on both sides:

```
BaseRecord {
  key
  local:  { size, mtimeMs }                       // stat after the op, or the stat that was uploaded
  remote: { token, storedSize, plainSize?, clientMtimeMs? }
  syncedAtMs
  via: "upload" | "download" | "adopt"
}
```

No pending or queued state is persisted (Nucleus principle). Everything is derived again from
listings plus base on each run.

### 3.4 Remote identity

```
RemoteIdentity {
  kind: "s3"
  endpoint     // trimmed, "https://" added if no scheme, lower-cased, trailing "/" removed
  bucket       // trimmed
  prefix       // simpleTransRemotePrefix semantics: "" or "a/b/" (no leading "/", one trailing "/")
  encryption   // "none" if password is empty, else "rclone-base64"
}
identityHash = hex(SHA-256(UTF-8(
  "remotely-save-engine/identity/v1\n" + endpoint + "\n" + bucket + "\n" + prefix + "\n" + encryption)))
```

Region, path style, reverse proxy and credentials are not part of the identity: they do not
change which objects the remote holds. The password is not hashed or stored. A wrong password
fails name decryption, which aborts the run (S3.2).

### 3.5 History meta

```
HistoryMeta {
  schemaVersion: 1
  vaultId
  identityHash, identity           // identity in plain text for diagnostics, no secrets
  createdAtMs
  firstSyncCompletedAtMs?          // absent ⇒ first-sync mode
  lastRunAtMs?, lastRunStatus?
}
```

## 4. Change detection

### 4.1 Local

Local state, relative to the base record `B`:

| Base | Local file | State |
|---|---|---|
| none | present | `new` |
| none | absent | `absent` |
| present | absent | `deleted` |
| present | present, `size == B.local.size` and `mtimeMs == B.local.mtimeMs` | `unchanged` |
| present | present, otherwise | `changed` |

The mtime comparison is exact (integer ms). `LocalStore.list()` must return the same numbers
that `LocalStore.stat()` returns. A local file whose mtime and ctime are both 0 or missing is
skipped (`local_stat_invalid`). Its base record is kept.

### 4.2 Remote

Remote state, relative to `B`, uses the same table with `token == B.remote.token` as the
`unchanged` test. The token is the listed ETag. If an object has no ETag (not seen on B2, but
possible on other servers), the adapter sets token = `"size:<storedSize>;lm:<lastModifiedMs>"`.

### 4.3 First-sync flag

`firstSync = (no meta) || meta.identityHash != currentHash || meta.firstSyncCompletedAtMs == null`.
When the hash differs, the stored base records are treated as empty in the plan. A real run
deletes them (section 13).

### 4.4 Equality probe (first-run equality rule)

Equality of a key present on both sides is needed for:

- every key with no base record (N3/N4);
- every key changed on both sides (B4/B5);
- crash recovery: an upload or download that succeeded without its base record being written
  shows up as B4 and must be adopted, not treated as a conflict.

For such a key with local `L` and remote `R`, the probe runs these steps in order and stops at
the first decisive one:

1. **Size.** If `R.plainSize` is known and differs from `L.size`: not equal. No I/O.
2. **Quick check, last-modified.** If `R.plainSize == L.size` and
   `floor(L.mtimeMs/1000) == floor(R.lastModifiedMs/1000)`: equal (`quick_last_modified`). No I/O.
   This covers a device whose local mtime was set to the server time when it downloaded the file.
3. **Quick check, client mtime.** HEAD the object. If the HEAD ETag differs from `R.token`, the
   key is skipped with `remote_changed_during_sync`. If `R.plainSize == L.size` and
   `floor(L.mtimeMs/1000) == floor(clientMtimeMs/1000)`: equal (`quick_client_mtime`). This
   covers the uploading device: metadata `MTime` is its own local mtime.
4. **Bytes.** If the sizes are equal, or the plain size is unknown: download, decrypt and
   compare with the local bytes. The result is equal or not equal (`bytes`).

Client mtime parsing (user metadata `mtime`, any case): parse as a decimal number. If the value is
>= 1e12, it is milliseconds (old uploads). Otherwise it is seconds (`"1702732800.123"`, or rclone's
integer seconds). Round to integer ms.

The HEAD of step 3 is also run when the plan needs the client mtime for `keep_newer`, even if step
1 already decided "not equal". It is skipped when nothing needs it: first-sync mode, one-way
modes, or `keep_larger` with known, different sizes.

Steps 2 and 3 are the rsync quick check. Their only false positive is an edit that keeps both size
and mtime to the second on the other side, the same blind spot as Unison fastcheck. Step 4 makes
the upgrade a no-op even where the platform did not preserve mtimes. It downloads only files whose
quick check failed.

### 4.5 Absence confirmation

For each key the plan would delete (B6 or B8 in bidirectional mode outside first-sync), the probe
phase confirms the absence on the other side: `LocalStore.stat(key)` must return `null` (B6), and
`RemoteStore.head(key)` must return `null` (B8). A positive answer aborts the run with
`local_listing_inconsistent` or `remote_listing_inconsistent`. This catches a vault that was not
fully loaded, a listing bug, or a decryption mapping bug, before anything is deleted. For many keys,
a second listing takes the place of most HEAD requests (AMENDMENTS-1 A19).

### 4.6 Probe errors

A probe that throws (network) marks its key `probe_failed`: no action, base record kept, counted
as a failure (so first-sync does not complete). A run in which more than 10 probes fail aborts with
`too_many_failures`. Probes run with concurrency `PROBE_CONCURRENCY = 16`.

## 5. Skip rules

### 5.1 Inputs

`configDir` (`vault.configDir`, for example `.obsidian`, no trailing `/`), `pluginId` (manifest id,
`remotely-save`), `syncConfigDir`, `ignorePaths` (compiled), `skipSizeLargerThan`.

### 5.2 Algorithm

Rules are applied to the union of local keys, remote keys, local folders, remote folder markers
and base keys. The first matching rule gives the reason. Let `segs = key.split("/")`,
`inCfg = segs[0] == configDir`, and `own = configDir + "/plugins/" + pluginId + "/"`.

| # | Reason | Rule | Base record |
|---|---|---|---|
| 1 | `invalid_key` | empty; starts with `/`; any segment `""`, `.` or `..`; contains `\`; contains U+0000 to U+001F or U+007F (S8) | pruned |
| 2 | `folder_marker` | a remote object key ending in `/` | (never has one) |
| 3 | `plugin_data` | key == `own + "data.json"` (S7) | pruned |
| 4 | `plugin_private` | key starts with `own` and is not `own + "main.js"`, `own + "manifest.json"` or `own + "styles.css"` | pruned |
| 5 | `junk` | any segment is exactly one of `.DS_Store`, `.git`, `.github`, `.gitlab`, `.svn`, `node_modules`, `Thumbs.db`, `thumbs.db`, `desktop.ini`, `Desktop.ini`, `Icon\r`, `__MACOSX`; or any segment starts with `._`; or the last segment matches `^~\$.*\.(doc|docx|ppt|pptx|xls|xlsx)$` | pruned |
| 6 | `config_dir_disabled` | `inCfg` and `syncConfigDir == false` | pruned |
| 7 | `hidden` | not `inCfg`, and any segment starts with `.` | pruned |
| 8 | `workspace_state` | `inCfg` and any segment after the first is `workspace`, `workspace.json` or `workspace-mobile.json` | pruned |
| 9 | `plugin_debug_folder` | key starts with `_debug_remotely_save/` | pruned |
| 10 | `ignore_paths` | any `ignorePaths` regex matches the key, or any ancestor folder path (`a/`, `a/b/`, ...) | pruned |
| 11 | `too_large` | `skipSizeLargerThan > 0` and `max(local.size, remote.plainSize ?? remote.storedSize) > skipSizeLargerThan` over the present sides | pruned |
| 12 | `local_stat_invalid` | local mtime and ctime both 0 or missing | kept |
| 13 | `duplicate_remote_key` | two remote objects decrypt to this key | kept |
| 14 | `case_conflict` | another surviving key (in any source) has the same `key.normalize("NFC").toLowerCase()` and a different exact string. All keys of the group are skipped | kept |
| 15 | `type_conflict` | a surviving file key `K` while a surviving key or local folder starts with `K + "/"`. `K` and every key under `K/` are skipped | kept |

Rules 1 to 11 depend only on the key, settings and sizes. Rules 13 to 15 depend on the whole
listing. "Pruned" means a real run removes the base record before executing (K7). That only
removes deletion evidence, so it is safe. Collision skips keep the record, so that a manual fix
(for example renaming one side) propagates correctly.

An `ignorePaths` line that does not compile with `new RegExp(line)` aborts the run with
`config_invalid` (K4). Empty lines are ignored. Remote raw object names that `FakeFsEncrypt`
already skips before decryption (rule 5 names, unencrypted) are reported by the adapter in
`skippedRaw` with reason `junk`.

Symmetry argument. The local listing uses `vault.getAllLoadedFiles()`, which does not contain
dot-paths, plus a full listing of `configDir` when enabled. Rules 6 and 7 skip exactly the
dot-paths that the local listing cannot see, on every side. A remote `.foo/x` therefore never
looks "deleted locally".

### 5.3 Examples

`configDir = .obsidian`, `pluginId = remotely-save`, `syncConfigDir = true`, `ignorePaths = []`,
no size limit. These rows are the fixture of T-SK-15.

| Key (side) | Result |
|---|---|
| `Notes/a.md` | sync |
| `_templates/daily.md` | sync |
| `_attachments/img.png` | sync |
| `_debug_remotely_save/sync_plans_hist_exported_on_1.md` | `plugin_debug_folder` |
| `.trash/old.md` | `hidden` |
| `Notes/.draft.md` | `hidden` |
| `.obsidian-mobile/app.json` (another device's config dir) | `hidden` |
| `.git/config` | `junk` |
| `.DS_Store`, `Notes/.DS_Store` | `junk` |
| `Docs/._photo.jpg` | `junk` |
| `Docs/~$report.docx` | `junk` |
| `__MACOSX/a.txt` | `junk` |
| `.obsidian/app.json`, `.obsidian/appearance.json`, `.obsidian/core-plugins.json` | sync |
| `.obsidian/workspace.json`, `.obsidian/workspace-mobile.json`, `.obsidian/workspace` | `workspace_state` |
| `.obsidian/plugins/dataview/data.json` | sync |
| `.obsidian/plugins/dataview/main.js` | sync |
| `.obsidian/plugins/x/.hotreload` | sync (dot segment inside config dir is allowed) |
| `.obsidian/plugins/x/node_modules/a.js` | `junk` |
| `.obsidian/plugins/remotely-save/data.json` | `plugin_data` |
| `.obsidian/plugins/remotely-save/main.js`, `manifest.json`, `styles.css` | sync |
| `.obsidian/plugins/remotely-save/955.main.js` | `plugin_private` |
| `.obsidian/themes/Minimal/theme.css` | sync |
| `/abs.md`, `a/../b.md`, `a//b.md`, `a\b.md` (remote) | `invalid_key` |
| `Folder/` (remote object) | `folder_marker` |
| `Notes/A.md` with `Notes/a.md` elsewhere | `case_conflict` (both) |
| `Notes/x` (remote file) with local folder `Notes/x/` | `type_conflict` |

With `syncConfigDir = false`: `.obsidian/app.json` gives `config_dir_disabled`, and
`.obsidian/plugins/remotely-save/data.json` gives `plugin_data`.

### 5.4 Why collisions are skipped

iOS and macOS file systems are case-insensitive. S3 keys are case-sensitive. A remote `Note.md`
download followed by a local `note.md` deletion would delete the file just written. In the next
run that would become a remote deletion of `Note.md`. Skipping the whole group with a warning is
the only rule that cannot lose data. A case-only rename is therefore not propagated. The user
renames to a different name, syncs, then renames again.

## 6. Decision tables

### 6.1 Notation

- **Base**: `no` (no base record) or `yes`.
- **L, R**: local and remote states (section 4): `new`, `absent`, `same` (unchanged), `chg`
  (changed), `del` (deleted).
- **eq**: probe result for keys present on both sides (section 4.4). `–` means not evaluated.
- **Counted (C)**: whether the action counts towards the guard (S4).
- **trash**: the local file is moved to the trash before it is overwritten (S6.1).
- Actions: `noop`, `adopt` (write base record only), `prune` (remove base record), `up+`
  (upload_create), `up!` (upload_overwrite), `dn+` (download_create), `dn!` (download_overwrite),
  `rm-R` (delete_remote), `rm-L` (delete_local, to trash), `skip:<reason>`.
- `resolve`: conflict resolver (section 7). Local wins gives `up!`. Remote wins gives `dn!` with
  trash.

Rows not listed cannot occur: with no base the states are only `new` or `absent`, and at least
one side is present.

### 6.2 Bidirectional

| Row | Base | L | R | eq | Normal mode | C | First-sync mode | C |
|---|---|---|---|---|---|---|---|---|
| N1 | no | new | absent | – | `up+` | no | `up+` | no |
| N2 | no | absent | new | – | `dn+` | no | `dn+` | no |
| N3 | no | new | new | yes | `adopt` | no | `adopt` | no |
| N4 | no | new | new | no | `resolve` (`up!` or `dn!`+trash) | yes | `dn!`+trash (remote wins) | yes |
| B1 | yes | same | same | – | `noop` | no | `noop` | no |
| B2 | yes | chg | same | – | `up!` | yes | `up!` | yes |
| B3 | yes | same | chg | – | `dn!` | yes | `dn!` | yes |
| B4 | yes | chg | chg | yes | `adopt` | no | `adopt` | no |
| B5 | yes | chg | chg | no | `resolve` | yes | `dn!`+trash (remote wins) | yes |
| B6 | yes | del | same | – | `rm-R` (after 4.5) | yes | `skip:deferred_delete_first_sync` | no |
| B7 | yes | del | chg | – | `dn+` (restore: change wins over delete) | no | `dn+` | no |
| B8 | yes | same | del | – | `rm-L` (after 4.5) | yes | `skip:deferred_delete_first_sync` | no |
| B9 | yes | chg | del | – | `up+` (restore) | no | `up+` | no |
| B10 | yes | del | del | – | `prune` | no | `prune` | no |

B2 and B3 in first-sync mode occur only after an incomplete first-sync run left base records.

### 6.3 Pull (remote to local)

As changed by AMENDMENTS-1.md, A21: the bucket is the master.

| Row | Base | L | R | eq | Action (normal and first-sync) | C |
|---|---|---|---|---|---|---|
| N1 | no | new | absent | – | `skip:local_only_in_pull` | no |
| N2 | no | absent | new | – | `dn+` | no |
| N3 | no | new | new | yes | `adopt` | no |
| N4 | no | new | new | no | `dn!`+trash (source wins; bootstrap, M5.4, M7) | yes |
| B1 | yes | same | same | – | `noop` | no |
| B2 | yes | chg | same | yes | `adopt` | no |
| B2 | yes | chg | same | no | `dn!`+trash (source wins, M5.8) | yes |
| B3 | yes | same | chg | – | `dn!` | yes |
| B4 | yes | chg | chg | yes | `adopt` | no |
| B5 | yes | chg | chg | no | `dn!`+trash (source wins, M5.3) | yes |
| B6 | yes | del | same | – | `dn+` (restore, M5.5) | no |
| B7 | yes | del | chg | – | `dn+` (restore, M5.6) | no |
| B8 | yes | same | del | – | `skip:source_delete_not_propagated` (M5.7) | no |
| B9 | yes | chg | del | – | `skip:source_delete_not_propagated` (M5.7) | no |
| B10 | yes | del | del | – | `prune` | no |

### 6.4 Push (local to remote)

As changed by AMENDMENTS-1.md, A21: this device is the master. "copy" is the copy of the remote loser
in the local trash (A2).

| Row | Base | L | R | eq | Action (normal and first-sync) | C |
|---|---|---|---|---|---|---|
| N1 | no | new | absent | – | `up+` | no |
| N2 | no | absent | new | – | `skip:remote_only_in_push` | no |
| N3 | no | new | new | yes | `adopt` | no |
| N4 | no | new | new | no | `up!`+copy (source wins, M5.4) | yes |
| B1 | yes | same | same | – | `noop` | no |
| B2 | yes | chg | same | – | `up!` | yes |
| B3 | yes | same | chg | yes | `adopt` | no |
| B3 | yes | same | chg | no | `up!`+copy (source wins, M5.8) | yes |
| B4 | yes | chg | chg | yes | `adopt` | no |
| B5 | yes | chg | chg | no | `up!`+copy (source wins, M5.3) | yes |
| B6 | yes | del | same | – | `skip:source_delete_not_propagated` (M5.7) | no |
| B7 | yes | del | chg | – | `skip:source_delete_not_propagated` (M5.7) | no |
| B8 | yes | same | del | – | `up+` (restore, M5.5) | no |
| B9 | yes | chg | del | – | `up+` (restore, M5.6) | no |
| B10 | yes | del | del | – | `prune` | no |

### 6.5 Rows that overwrite a remote version this device never synced (S6.3)

These remote losers get a copy in the local trash (A2): bidirectional N4 and B5 when the local side
wins, and push N4, B3 and B5. Bidirectional B2 and push B2 overwrite a remote
version equal to the base. That version was synced, so a copy existed on this device before the
local edit, and it remains in bucket versioning too. Remote deletions (B6) delete a version equal
to the base, which is still in bucket versioning.

### 6.6 Folders

S3 has no folders. The engine plans files only.

| Situation | Behaviour |
|---|---|
| Local folder, empty or not | Never uploaded as an object. Its files are planned individually. |
| Remote folder-marker object (key ends in `/`, from older versions or other tools) | Skipped (`folder_marker`): never downloaded, deleted or counted. Listed in the dry run. |
| Parent folders of a downloaded file | Created locally by `LocalStore.write` (mkdir -p). |
| Local folder emptied by this run's `rm-L` operations (bidirectional only) | Removed after group G4, if it now has no files and no subfolders. Then its parent is checked the same way, up to but excluding the vault root and `configDir`. Not counted. Failure is only a warning. |
| Local folder emptied or created empty by the user | Left alone. Never propagated. |
| Remote "folder" emptied | Nothing to do: no object exists. |
| Stale folder-marker objects | Harmless. The engine never creates or deletes them. |
| File on one side, folder on the other | `type_conflict` (section 5.2, rule 15). |

## 7. Conflict resolution (bidirectional normal mode only)

The input is local `L` (`size`, `mtimeMs`) and remote `R` (`plainSize?`,
`clientMtimeMs ?? lastModifiedMs`). Let `tL = L.mtimeMs` and `tR = R.clientMtimeMs ?? R.lastModifiedMs`.

- `keep_newer`: compare `tL` with `tR`; the greater wins. On a tie, compare `L.size` with
  `R.plainSize`, if known; the greater wins. On a second tie, or unknown size, the remote wins.
- `keep_larger`: if `R.plainSize` is unknown, use `keep_newer`. Otherwise the greater size wins.
  On a tie, compare `tL` with `tR`; the greater wins. On a second tie, the remote wins.

The remote wins ties so that the other device's data is never overwritten on a coin toss, while
the local loser goes to the trash. Clock skew between devices affects `keep_newer`. This is
accepted because the loser is preserved (C4, S6). Each conflict is reported as
`{key, winner, rule: "newer" | "larger" | "tie_remote", localMtimeMs, remoteMtimeMs, localSize, remoteSize}`.
Differing keys resolved without the resolver are reported too, so that C5 holds: rule
`first_sync_remote` in first-sync mode, and rule `source_wins` in one-way modes.

## 8. Guard and sanity aborts

Evaluated by the planner after probes, before any change:

1. `config_invalid`: bad regex, missing credentials, password set with `encryptionMethod`
   `unknown`. Checked before listing.
2. `remote_empty_with_history` / `local_empty_with_history`: no file survives the skip rules
   on that side, while the (non-stale) base holds at least 1 record (S3.3). Not bypassable. The
   remedy is the reset command (S13), which enters first-sync mode, which never deletes.
3. `local_listing_inconsistent` / `remote_listing_inconsistent`: an absence confirmation
   failed (section 4.5).
4. Guard (S4): `D = |keys(local) ∪ keys(remote) ∪ keys(base)|` after skip rules, and
   `M = count(up!, dn!, rm-R, rm-L)`. With `p = protectModifyPercentage`:
   - `p >= 100`: never trips.
   - `p == 0`: trips iff `M >= 1`.
   - otherwise: trips iff `M >= 10 && 100*M >= p*D`.

   Examples for the owner's vault (`D ≈ 3,625`, `p = 10`): trips at `M >= 363`. For a small vault
   with `D = 40` and `p = 10`: trips at `M >= 10` (25%). With `D = 5`, it never trips at `p > 0`,
   because `M` cannot reach 10.

   The override `SyncRunOptions.allowGuardOverride` (manual trigger only) skips step 4 only.

Creations are not counted: they cannot destroy data. The guard message reuses the existing
`syncrun_abort_protectmodifypercentage` string with `protectModifyPercentage = p`,
`realModifyDeleteCount = M`, `allFilesCount = D` and `percent`.

## 9. Execution

### 9.1 Order

| Group | Operations | Notes |
|---|---|---|
| G0 | `adopt`, `prune`, plus removing base records of configuration-skipped keys | One history batch. |
| G1 | `up+`, `up!` | Local edits leave the device first, which matters on iPad. |
| G2 | `dn+`, `dn!` | |
| G3 | `rm-R` | Only if G1 and G2 had zero failures and zero runtime skips (S5.3). |
| G4 | `rm-L` | Same condition as G3. |
| G5 | folder clean-up | Bidirectional only. Folders of keys deleted in G4. |

Additive operations come first and deletions last. Deletions are the only operations that can
remove the last live copy, so they run only on a fully successful run. A rename on device A (B6
for the old name, N1 for the new) can then never leave the remote with neither name.

Before G0, a real run with a stale identity calls `history.reset(vaultId)` and writes a fresh
meta (`firstSyncCompletedAtMs` absent). Each group is sorted by key and run on a queue.

### 9.2 Concurrency

- **Transfers** (G1, G2): `concurrency` slots (default 5, 1 to 20) plus a byte budget of
  `TRANSFER_BYTE_BUDGET = 64 MiB` in flight, 24 MiB in the mobile app (A17). The size used is
  `max(local.size, remote.storedSize)`, and `PART_BYTES` for a download that comes in parts (A17).
  A file larger than the budget waits for an empty pipeline and runs alone.
- **G3 and G4**: `concurrency` slots, no byte budget.
- **Probes**: `PROBE_CONCURRENCY = 16`. HEAD is cheap. The byte budget applies to downloads for
  comparison.

### 9.3 Per-operation protocol (pre-checks, S1.3, S10)

`expectLocal` (the stat snapshot from the listing, or `null`) and `expectRemoteToken` (the listed
token, or `null`) are carried in each plan item.

| Action | Steps |
|---|---|
| `up+` / `up!` | 1. `local.stat(key)` must equal `expectLocal` (size, mtime), else `skip:local_changed_during_sync`. 2. `read`. 3. `stat` again, must still be equal (else same skip). 4. Remote pre-check: with `conditionalWrites`, PUT with `If-None-Match: *` (`up+`) or `If-Match: token` (`up!`). Without it, `head(key)` must be `null` (`up+`) or carry `token == expectRemoteToken` (`up!`), else `skip:remote_changed_during_sync`, then PUT. 5. Base upsert: `local` from the step 1 stat, `remote` from the PUT result (`via: upload`). |
| `dn+` / `dn!` | 1. `remote.read(key, {expectToken})`. A token mismatch gives `skip:remote_changed_during_sync`. 2. `local.stat(key)` must equal `expectLocal` (`null` for `dn+`), else `skip:local_changed_during_sync`. 3. For `dn!`: read the local bytes. If they equal the downloaded bytes, go to step 6 without writing (S6.4). 4. If `trashLocalFirst`: `local.trash(key)`. 5. `local.write(key, bytes, {mtimeMs: clientMtimeMs ?? lastModifiedMs, ctimeMs})`. 6. Base upsert: `local` from a fresh `stat`, `remote` from the read meta (`via: download`). |
| `rm-R` | `head(key)` must carry `token == expectRemoteToken` (else `skip:remote_changed_during_sync`). Then `delete(key)` and remove the base record. |
| `rm-L` | `stat(key)` must equal `expectLocal` (else `skip:local_changed_during_sync`). Then `trash(key)` and remove the base record. |
| `adopt` | Base upsert from the listing snapshots: `local` = `expectLocal`, `remote` = listed meta, plus `clientMtimeMs` from the probe if known (`via: adopt`). |
| `prune` | Remove the base record. |

The content is downloaded before the trash move, so a failed download never leaves the local
file missing. If the write fails after the trash move, the next run sees `del`/`chg` (or
`absent`/`new`) and restores it. The window between a pre-check and the mutation is small but
not zero. With conditional writes it closes for uploads. Without them, a concurrent write by
another device in that window is overwritten, and the overwritten version stays in bucket
versioning.

### 9.4 History writes (S5)

Each successful operation writes its base change before it is reported done:
`history.apply(vaultId, [change])`. G0 uses one batch. A crash between a remote or local mutation
and the base write is recovered by the next run: the key shows as B4 and the probe finds it equal,
because the uploaded metadata mtime equals the local mtime, or the downloaded file got the remote
mtime, or the bytes match. It is adopted without a transfer or a conflict.

### 9.5 Cancellation and circuit breaker

`SyncRunOptions.signal` (AbortSignal) is checked before each operation starts. Running operations
finish and record their base. After 10 consecutive operation failures the executor starts no new
operation (`too_many_failures`). Status is then `partial`. AMENDMENTS-1 A19 limits how long a
cancelled run may take to end.

### 9.6 Run lock

The engine keeps the vaults with a run in progress in memory. A second trigger returns
`rejected_already_running` without touching anything (S12). The plugin itself starts no second run:
for a manual trigger it shows the progress of the running one, with a button that stops it.

### 9.7 Finalisation

A real run sets `meta.lastRunAtMs` and `meta.lastRunStatus`. It sets `firstSyncCompletedAtMs` if
and only if the run was in first-sync mode, was not aborted or cancelled, and had zero failures
and zero runtime skips (`*_changed_during_sync`, `probe_failed`). Planned skips do not block
completion. Since A21 no mode leaves a key without a base record when both sides have it, with two
exceptions: a platform that does not keep the mtime of a downloaded file (section 17, item 2), and an
upload whose response has no ETag (A9). The next run probes such a key again and adopts it.

## 10. Errors and retries

| Kind | Examples | Effect |
|---|---|---|
| `config` | bad regex, missing credentials, unknown encryption method | Abort before listing. |
| `listing` | any ListObjectsV2 or local list error, truncated without token, non-200, missing fields, key outside prefix | Abort before any change (S3). |
| `crypto` | name decryption failure during listing | Abort (S3.2). Content decryption failure on download: the operation fails. |
| `auth` | 401/403 | Operation fails. Consecutive failures trip the circuit breaker. |
| `network` | timeouts, 5xx after SDK retries | Operation fails. |
| `precondition` | ETag mismatch, 412, local changed | Runtime skip, not a failure. Retried next run. |
| `local_io` | write or trash failure | Operation fails. |
| `guard` | guard tripped | Abort before any change. |
| `cancelled` | signal | Partial. |

Retries: the S3 client uses the AWS SDK v3 standard retry strategy (exponential backoff on
transient errors: 5xx, throttling, network), with the default of 3 attempts
(`DEFAULT_MAX_ATTEMPTS = 3` in `@smithy/util-retry`, [11]). The engine adds no retry loop. Because
the engine is state-based, the next run retries every failed key from scratch. Automatic triggers
(interval, on save) supply the next run.

## 11. Callbacks and result

`SyncCallbacks` (all optional, all synchronous and fire-and-forget):

- `onPhase(phase)`: `preflight` → `listing` → `planning` → `probing` → `executing` →
  `finalizing` → `done`. Mapping to the existing plumbing: ribbon spinner on `preflight`,
  "syncing" status bar on `preflight`, step notices at `listing`, `planning` and `executing`, and
  last-sync time on `done`.
- `onProgress({done, total, key, action, group})`: feeds the existing `setCurrSyncMsg`
  (counter, total, path, decision). `total` counts all non-`noop`, non-`skip` items.
- `onWarning(warning)`: versioning not enabled, collisions, too-large files, folder clean-up
  failure, plugin data found on the remote. The plugin shows these as notices on manual runs
  only.

The `SyncResult` is returned (never thrown) and carries: `status` (`ok`, `partial`, `aborted`,
`dry_run` or `rejected_already_running`), `abortReason?`, `firstSync`, `firstSyncCompleted`,
`mode`, counts per action and per skip reason, `failures[]` (`key`, `action`, `kind`, `message`),
`runtimeSkips[]`, `conflicts[]`, `guard` (`p`, `m`, `d`, `percent`, `tripped`, `overridden`),
`warnings[]`, `plan` (dry run only, or on request), `startedAtMs`, `durationMs`. The plugin maps `ok` to a success time and every other status to a
failure time (existing `statusBarFunc` semantics).

## 12. Ports and adapters

The exact signatures are in `src/sync/types.ts`. Summary:

- `RemoteStore`: `describe()` (identity fields), `capabilities()`, `list()`, `head(key)`,
  `read(key, {expectToken?})`, `write(key, bytes, {mtimeMs, ctimeMs, expect})`,
  `delete(key)`, `close()`.
- `LocalStore`: `list()`, `stat(key)`, `read(key)`, `write(key, bytes, {mtimeMs, ctimeMs})`,
  `trash(key)`, `removeFolderIfEmpty(folder)`.
- `HistoryStore`: `loadMeta(vaultId)`, `loadBase(vaultId)`, `apply(vaultId, changes)`,
  `saveMeta(meta)`, `reset(vaultId)`.
- `Clock.now()`, `Hasher.sha256Hex(text)`.

### 12.1 S3 adapter plan (`adapters/s3Remote.ts`)

Construction: from `S3Config`, `password` and `encryptionMethod`. It creates a `FakeFsS3` only to
obtain its configured `s3Client`: Obsidian `requestUrl` handler, `WHEN_REQUIRED` checksums,
`cache-control: no-cache` middleware. It creates a `FakeFsEncrypt` for its cipher methods
(`_encryptName`, `_decryptName`, `_encryptContent`, `_decryptContent`). The adapter does not use
`FakeFsS3.walk()` (it adds synthesised folders) or `FakeFsEncrypt.walk()`, because
`_dealWithWalk` drops the ETag and the plain size, both of which the engine needs. An implementer
may instead export these helpers from `fsS3.ts` and `fsEncrypt.ts` with a small refactor. Both
files are Apache-2.0.

- `list()`: ListObjectsV2 `{Bucket, Prefix: prefix}` (no delimiter), paging on
  `NextContinuationToken`. Abort on HTTP status ≠ 200, `IsTruncated` without a token, any object
  without `Key`, `Size` or `LastModified`, or a key not starting with the prefix. For each raw key
  after the prefix:
  - ends with `/`: folder marker;
  - with a password: names caught by `isSpecialFolderNameToSkip(raw, [])` go to `skippedRaw`
    (reason `junk`); the rest are decrypted with `_decryptName`, and any failure throws
    (`crypto`);
  - `plainSize`: `Size` without encryption; `decryptedSize(Size)` for rclone (a throw gives
    `undefined` plus a warning);
  - `token`: `ETag`, else the fallback (section 4.2).

  A map from plain key to raw key is kept for writes and deletes. Plain keys produced twice are
  reported in `duplicates`.
- `head(key)`: HeadObject on the mapped raw key (or the encrypted name for an unknown key).
  `NotFound` or 404 returns `null`. Returns token, sizes, `lastModifiedMs` and the parsed client
  mtime and ctime (section 4.4).
- `read(key, {expectToken})`: GetObject with `IfMatch: expectToken` (412 is a precondition
  error), plus a comparison of the response ETag. The body goes to an ArrayBuffer, which is
  decrypted. Returns bytes and meta (the response metadata gives the client mtime).
- `write(key, bytes, {mtimeMs, ctimeMs, expect})`: raw key from the map, or `_encryptName(key)`.
  Content via `_encryptContent`. A single PutObject (never multipart, see the existing comment
  about B2 and CORS), `ContentType` as `fsS3.ts` computes it, and
  `Metadata: {MTime: String(mtimeMs/1000), CTime: String(ctimeMs/1000)}`. Conditional headers are
  sent only when `capabilities().conditionalWrites` is true. The token comes from the response
  ETag, or from a HEAD if the response has none.
- `delete(key)`: DeleteObject on the mapped raw key. On B2 this hides the file and keeps its
  versions.
- `capabilities()`: GetBucketVersioning gives `enabled` or `suspended`. An empty status gives
  `disabled`, and any error gives `unknown`. `conditionalWrites` is **false** for now: B2 support
  for `If-Match` and `If-None-Match` on PutObject is unverified (section 17), so the HEAD pre-check
  is used.
- `close()`: `FakeFsEncrypt.closeResources()` (ends the cipher worker).

### 12.2 Obsidian local adapter plan (`adapters/obsidianLocal.ts`)

- `list()`:
  - Vault files from `vault.getAllLoadedFiles()`: `TFile` gives `{key: path, size, mtimeMs:
    stat.mtime > 0 ? stat.mtime : stat.ctime}`, and `TFolder` gives the folder key with a trailing
    `/`.
  - If `syncConfigDir`: a breadth-first `adapter.list` of `configDir` (unfiltered, except no
    descent into `node_modules`, `.git` or the own plugin's subfolders), using `adapter.stat` for
    sizes and mtimes. Unlike `obsFolderLister.ts`, the adapter applies no skip rules: the engine
    does that.
  - Any thrown error aborts the listing. Keys are deduplicated (this matters only if `configDir`
    does not start with `.`).
- `stat(key)`: `adapter.stat`. Returns `null` if absent, and `{kind: "folder"}` for a folder.
- `read`: `adapter.readBinary`.
- `write`: mkdir -p the parents (`mkdirpInVault`), then `adapter.writeBinary(key, bytes, {mtime,
  ctime})`, then `stat`.
- `trash(key)`: `deleteToWhere === "system"` uses `adapter.trashSystem(key)`, falling back to
  `adapter.trashLocal(key)` when it returns false (mobile). `obsidian` uses
  `adapter.trashLocal(key)`.
- `removeFolderIfEmpty(folder)`: `adapter.list(folder)`. If there are no files and no folders,
  `adapter.rmdir(folder, true)` and return true. With `false`, Obsidian on a computer fails for every
  folder.

## 13. History store and upgrade path

### 13.1 Choice

The history is a new IndexedDB database through `localforage` (already a dependency):
database `remotelysave-engine`, stores `meta` (key: `vaultId`) and `base` (key:
`vaultId + "\t" + path`). It is not the old `remotelysavedb/prevsyncrecords`, for three reasons:

1. The old records are keyed by vault and profile, not by remote identity. That is the root cause
   of the 2026-12-16 incident.
2. Their semantics are defined by `pro/` code, which this design may not consult. Trusting them as
   deletion evidence would be unsafe.
3. Starting empty is safe by construction: first-sync mode never deletes, and the equality probe
   makes an in-sync device a no-op (U3).

IndexedDB is device-local, which is required: a history file inside the vault could itself be
synced by another tool (for example iCloud) and become another device's base, which would be
dangerous. If iOS evicts IndexedDB, the device simply re-enters first-sync mode.

`vaultId` is the plugin's existing `vaultRandomID`. One vault holds history for exactly one
identity. A mismatch triggers a reset (S2.2).

Size: about 4,000 records of about 250 bytes, roughly 1 MB.

### 13.2 Upgrade procedure

1. With the old plugin, run a final bidirectional sync on every device, one after another, then
   once more on the first device. Pending deletions then propagate before the history changes.
2. Install the new version on every device. Data keys that are no longer used stay in
   `data.json` and are ignored.
3. The first run on each device has no meta for the vault, so it is in first-sync mode. Keys
   present on both sides are probed. In-sync keys are adopted: no transfer, no trash, no remote
   write. The run completes and sets `firstSyncCompletedAtMs`.
4. Optional, later: a command removes the old `prevsyncrecords` rows for the vault.

If step 1 was skipped, files deleted on one device but not yet propagated come back
(resurrection). Diverged files take the remote version, and the local version goes to the trash.
Nothing is lost.

The old plugin may have uploaded `.obsidian/plugins/remotely-save/data.json`. The new engine never
touches it (S7). The dry run lists it as `plugin_data` on the remote side with a warning, so the
owner can delete it by hand.

## 14. Settings model

### 14.1 Engine settings (`EngineSettings` in types.ts)

| Key | Type | Default | Range and normalisation | UI group |
|---|---|---|---|---|
| `syncDirection` | `"bidirectional" \| "pull" \| "push"` | `bidirectional` | legacy mapping (M8) | basic |
| `syncConfigDir` | boolean | `true` | | advanced |
| `conflictAction` | `"keep_newer" \| "keep_larger"` | `keep_newer` | `smart_conflict` and unknown values map to `keep_newer` | advanced |
| `concurrency` | integer | `5` | clamp to 1–20, non-numbers give 5 | advanced |
| `protectModifyPercentage` | number | `10` | clamp to 0–100, non-numbers give 10 | advanced |
| `ignorePaths` | string[] | `["^\\.smart-env/multi/"]` | one regex per entry, blank entries ignored | advanced |
| `skipSizeLargerThan` | number (bytes) | `-1` (off) | values ≤ 0 mean off | advanced |
| `deleteToWhere` | `"system" \| "obsidian"` | `obsidian` | unknown values give `system` | advanced |
| `syncHiddenFolders` | string[] | `[".smart-env"]` | names in the vault folder that start with a dot | advanced |

These are the defaults of a new device since version 0.8.0. `DEFAULTS_BEFORE_0_8` in
`settingsModel.ts` holds the older ones: a key that is missing in the settings file of an older version
gets its value from there, and settings links leave out what is equal to them. Neither an update nor a
link may change what a device syncs. The older values must never change.

### 14.2 Remote and plugin-shell settings (not read by the engine core)

| Key | Type | Default | UI group | Used by |
|---|---|---|---|---|
| `s3.s3Endpoint` | string | `""` | basic | adapter, identity |
| `s3.s3Region` | string | `""` | basic | adapter |
| `s3.s3AccessKeyID` | string | `""` | basic | adapter |
| `s3.s3SecretAccessKey` | string | `""` | basic | adapter |
| `s3.s3BucketName` | string | `""` | basic | adapter, identity |
| `password` | string | `""` | basic | adapter, identity (empty or set) |
| `s3.remotePrefix` | string | `""` | advanced | adapter, identity |
| `s3.forcePathStyle` | boolean | `false` | advanced | adapter |
| `s3.reverseProxyNoSignUrl` | string | `""` | advanced | adapter (transport) |
| `encryptionMethod` | `"rclone-base64"` | `rclone-base64` | advanced | adapter, identity. Any stored value is normalised to `rclone-base64` (settingsModel.ts). |
| `autoRunEveryMilliseconds` | number | `-1` | basic | plugin |
| `initRunAfterMilliseconds` | number | `10000` | basic | plugin |
| `syncOnSaveAfterMilliseconds` | number | `-1` | basic | plugin |
| `enableStatusBarInfo` | boolean | `true` | advanced | plugin |
| `enableMobileStatusBar` | boolean | `false` | advanced | plugin |
| `lang` | string | `auto` | advanced | plugin |
| `currLogLevel` | string | `info` | advanced | plugin |
| `obfuscateSettingFile` | boolean | `true` | advanced | plugin |

The UI should warn, when one of `s3Endpoint`, `s3BucketName`, `remotePrefix`, `password`
(empty to set or back) or `encryptionMethod` changes, that the next sync is a first sync (S2).

### 14.3 Dropped keys (tolerated in `data.json`, ignored)

- `serviceType`, `webdav`, `dropbox`, `onedrive`, `onedrivefull`, `webdis`, `googledrive`, `box`,
  `pcloud`, `yandexdisk`, `koofr`, `azureblobstorage`, `pro`: non-S3 services and the pro account.
- `s3.partsConcurrency`: only used for HEAD fan-out in the old listing.
- `s3.useAccurateMTime`: replaced by ETag tokens and on-demand HEAD probes.
- `s3.generateFolderObject`: folder markers are never created.
- `s3.bypassCorsLocally`: deprecated. The adapter always uses `requestUrl` where available.
- `syncBookmarks`: subset of `syncConfigDir`.
- `syncUnderscoreItems`: underscore paths are always synced (K6).
- `onlyAllowPaths`: an allow-list can be written as an `ignorePaths` regex with a negative
  lookahead, for example `^(?!Notes/|Daily/)`.
- `agreeToUseSyncV3`: no migration modal.
- `profiler` (`enable`, `enablePrinting`, `recordSize`): tied to the old engine's steps. The result
  carries durations.
- Already deprecated before: `agreeToUploadExtraMetadata`, `vaultRandomID`, `logToDB`,
  `howToCleanEmptyFolder`.

Mapped rather than dropped: legacy `syncDirection` values (M8) and `conflictAction: smart_conflict` (C2).

## 15. Performance and platform

- **Steady state** (owner's vault, 3,625 objects): 4 ListObjectsV2 calls, rclone name decryption
  of 3,625 names in the cipher worker, local listing from the vault cache plus a recursive
  config-dir listing. No HEAD, no GET.
- **First run after the upgrade**: up to one HEAD per key on both sides, at 16 in parallel. That is
  about 3,625 HEADs, roughly a minute on a phone, and Class B transactions on B2. GETs only for
  quick-check misses.
- **Memory**: the byte budget bounds what is in flight, and downloads over 8 MiB come in parts, so
  their size does not matter (A17 lists the exceptions). Uploads hold the whole file, as plain text
  and as cipher text.
  A single upload over about 150 MB may still exhaust iPad memory. Owners of such files should set
  `skipSizeLargerThan` on mobile devices.
- **History**: about 1 MB in IndexedDB. Base writes go one per operation, and G0 is one batch.
- **Engine core**: uses only ES2015 and DOM APIs (`TextEncoder`, `crypto.subtle` via the `Hasher`
  port).

## 16. Test plan

The tests live in `tests/sync/*.test.ts` (mocha with tsx, `node:assert/strict`, as in
`tests/misc.test.ts`). The current `npm test` script also globs `pro/tests/**`. When `pro/` is
removed, change it to `mocha --import=tsx 'tests/**/*.ts'`.

### 16.1 Fakes (`tests/sync/fakes.ts`)

- `MemRemote implements RemoteStore`:
  - `Map<key, {bytes, token, storedSize, lastModifiedMs, clientMtimeMs, clientCtimeMs}>`.
  - Versioned: every overwrite or delete appends the previous value to `history[key]`.
  - Token: `"\"" + counter++ + "\""`. `lastModifiedMs` is the clock floored to seconds.
  - Hooks: `failList(pageIndex)`, `failOp(kind, nth | predicate)`, `onBeforeOp` (mutate state
    between pre-check and op), `versioning`, `conditionalWrites`.
  - Exposes `listPages` to simulate paging over 1,000-key pages.
- `MemLocal implements LocalStore`:
  - `Map<key, {bytes, mtimeMs, ctimeMs}>`, a folder set, and `trash[]` (key, bytes, time).
  - Hooks: `failOp`, `ignoreMtimeOnWrite` (simulates a platform that does not keep the mtime),
    `hideFromList(keys)` (simulates a partially loaded vault).
- `MemHistory implements HistoryStore`, `FakeClock` (manual advance), `NodeHasher` (node crypto).
- `Spy` wrappers count every mutating call per port, for the dry-run and one-way assertions.

### 16.2 Unit tests

Skip rules:

- **T-SK-01** Every S8 case from REQUIREMENTS, on the remote side: skipped as `invalid_key`, never
  in plan items.
- **T-SK-02** Hidden paths outside the config dir (`.trash/x.md`, `a/.b/c.md`) are skipped on both
  sides, and a base record for them is pruned.
- **T-SK-03** `syncConfigDir=false`: every config-dir key is `config_dir_disabled`.
- **T-SK-04** `syncConfigDir=true`: the config dir is synced, except rules 3, 4, 5 and 8.
- **T-SK-05** The own `data.json` is skipped with any settings, on local, remote and base sides.
  No port call ever references it.
- **T-SK-06** Own plugin folder allow-list (rule 4).
- **T-SK-07** Junk names at the root, nested, and inside the config dir.
- **T-SK-08** `_debug_remotely_save/` is skipped. `_templates/x.md` is synced.
- **T-SK-09** `ignorePaths`: a match on the key; a match on an ancestor only (`^Archive/$`); no
  partial false match; an invalid regex gives `config_invalid` before any port call.
- **T-SK-10** Size limit: local only, remote plain size, remote stored size when the plain size is
  unknown, exactly at the limit (not skipped).
- **T-SK-11** Case and NFC groups (`a.md` and `A.md`; `é` NFC and NFD): all members skipped, base
  kept, warning emitted.
- **T-SK-12** Type conflict: a remote file `x` with local folder `x/`. A remote file `x` with a
  remote key `x/y.md`.
- **T-SK-13** Folder markers skipped, never in the plan.
- **T-SK-14** Base pruning: rules 1 to 11 prune, rules 12 to 15 keep.
- **T-SK-15** Golden table: every row of section 5.3 gives its result, and symmetry holds (the same
  key presented as local, remote or base gives the same reason).

Classification:

- **T-CL-01** Local state matrix of section 4.1, including an mtime that changes by 1 ms.
- **T-CL-02** Remote state by token, and the fallback token when the ETag is missing.
- **T-CL-03** First-sync flag: no meta; hash mismatch; completion missing; complete.

Probes:

- **T-PR-01** `selectProbes`: exactly the keys of rows N3/N4/B4/B5 get equality probes, B6/B8
  (bidirectional, normal mode) get absence confirmation, and none others. HEAD is suppressed per
  section 4.4.
- **T-PR-02** Quick checks: last-modified at second precision; client mtime given as
  `"1702732800.123"`, `"1702732800"` and `"1702732800123"`; missing metadata.
- **T-PR-03** Byte compare: equal gives `adopt`; different gives conflict handling. A HEAD token
  mismatch gives `remote_changed_during_sync`.
- **T-PR-04** Absence contradiction: `MemLocal.hideFromList` gives `local_listing_inconsistent`
  with zero mutations. A remote listing missing a key that HEAD finds gives
  `remote_listing_inconsistent`.
- **T-PR-05** A probe error gives `probe_failed`, the key is untouched, and first-sync does not
  complete. More than 10 failures give `too_many_failures`.

Planner:

- **T-PL-01** Table-driven: every row of sections 6.2, 6.3 and 6.4, times mode, times first-sync,
  gives the expected action, guard-counted flag, `trashLocalFirst` and skip reason. The table in
  the test file is a transcription of this document.
- **T-PL-02** Conflict resolver: `keep_newer` and `keep_larger`, each tie level, unknown plain
  size, missing client mtime (falls back to last-modified).
- **T-PL-03** `trashLocalFirst` is set if and only if the action is `dn!` and the local state is
  `new` or `chg`.
- **T-PL-04** Determinism: the same input in 20 shuffled orders gives a deep-equal plan. Items are
  sorted by key.
- **T-PL-05** Property test (seeded, 10,000 random key states):
  - S1.1 holds for every delete;
  - pull plans contain no `up*`, `rm-*`;
  - push plans contain no `dn*`, `rm-*`;
  - first-sync plans contain no `rm-*`;
  - every counted flag matches the set `{up!, dn!, rm-R, rm-L}`.
- **T-PL-06** Guard: `p=100` never trips; `p=0` trips at `M=1`; the floor of 10 (`M=9` with
  `D=10` does not trip); the boundary `100*M == p*D` trips; `D` counts the union once per key;
  creations are not counted.
- **T-PL-07** Sanity aborts: empty remote with base, empty local with base. Override does not
  bypass. A stale identity does not trigger them (the base is empty).

Executor:

- **T-EX-01** Group order G0 to G5 (spy timestamps). G3 and G4 do not run when one G1 operation
  failed.
- **T-EX-02** At most `concurrency` transfers in flight. In-flight bytes stay within the byte budget.
  A 100 MiB upload runs alone. Downloads in parts count as 8 MiB each.
- **T-EX-03** The local file changes between listing and operation (`onBeforeOp` edits it):
  `local_changed_during_sync`, no write, base untouched. Covers up, dn and rm-L.
- **T-EX-04** The remote changes between listing and operation: `remote_changed_during_sync` for
  up+, up!, dn and rm-R.
- **T-EX-05** Trash-first: call order `read(remote)`, `trash(local)`, `write(local)`. The trash
  holds the old bytes.
- **T-EX-06** Write avoidance: `dn!` with identical bytes gives no write, no trash, base updated.
- **T-EX-07** S5: inject a failure on the 3rd of 6 uploads. Base records change for exactly the 5
  that succeeded. Skipped keys keep their old base. One-way skips never touch base.
- **T-EX-08** Circuit breaker after 10 consecutive failures. AbortSignal stops new operations.
  Concurrent `runSync` gives `rejected_already_running`.
- **T-EX-09** Folder clean-up: a folder emptied by `rm-L` is removed, recursively upward. Folders
  with other content, the vault root and `configDir` stay. No clean-up in pull and push. Trash
  destination as configured.
- **T-EX-10** First-sync completion only with zero failures and zero runtime skips. Planned skips do
  not block.
- **T-EX-11** Dry run: zero mutating port calls, history untouched. Its plan deep-equals the plan
  of a real run started from the same state. The plan is JSON-serialisable. `skipped` lists every
  listed key not planned, with its reason and sides (K8).
- **T-EX-12** Callbacks: the phase sequence; progress `done` rising to `total`; a versioning
  warning when the status is not `enabled`; the result has counts, conflicts and failures.
- **T-EX-13** A download sets the local mtime to the remote client mtime (else last-modified).
  `ignoreMtimeOnWrite` still records the base from the actual stat.

History:

- **T-HI-01** Identity canonicalisation: `s3.example.com` equals `https://S3.example.com/`; prefix
  `vault`, `/vault/` and `vault/` are equal; `""` differs from `vault/`; empty versus non-empty
  password differs; changing the region does not change the hash.
- **T-HI-02** Two vault ids are isolated.
- **T-HI-03** Reset command: next run is first-sync.
- **T-HI-04** Stale identity: a real run resets before G0. A dry run leaves the store
  byte-identical.

Settings:

- **T-ST-01** Normalisation of every key in section 14.1, legacy `syncDirection` and
  `conflictAction` values, and out-of-range numbers.
- **T-ST-02** A `data.json` fixture containing every dropped key (section 14.3) loads, and engine
  settings equal the defaults plus the kept values.

S3 adapter (mocked `S3Client.send`, real `CipherRclone` with a test password where workers are
available, else a stub cipher):

- **T-AD-01** Paging over 4 pages (3,625 keys) with exactly 4 `ListObjectsV2` calls and zero HEAD.
  Abort on: truncated without a token, non-200, an object without ETag (fallback token, no abort),
  an object without `Size` or `LastModified` (abort).
- **T-AD-02** Prefix stripping. A key outside the prefix aborts. An empty prefix works.
- **T-AD-03** Decryption failure aborts. Raw junk names go to `skippedRaw`. Duplicates are
  reported.
- **T-AD-04** `plainSize`: equals `Size` without a password; equals `decryptedSize` for rclone
  (and `undefined` plus a warning on a throw).
- **T-AD-05** Metadata mtime parsing (as T-PR-02) from HEAD and GET.
- **T-AD-06** Write: one `PutObjectCommand`; metadata `MTime` and `CTime` as decimal seconds;
  token from the response ETag; no conditional headers while `conditionalWrites` is false.
- **T-AD-07** Read sends `IfMatch`. A 412 or an ETag mismatch gives a precondition error.
- **T-AD-08** HEAD 404 and `NotFound` give `null`. Other errors throw.
- **T-AD-09** Overwrite and delete of a listed key use the listed raw key. A new key uses
  `_encryptName`, deterministic for rclone (the same plain key gives the same raw key in two
  calls).
- **T-AD-10** Manual smoke test against a throw-away prefix on B2: list, write, head, read,
  delete, versioning status. Run by hand, not in CI.
- **T-AD-11** Import lint: files in `src/sync/` except `adapters/` import nothing outside
  `src/sync/`. Nothing in `src/sync/` imports from `pro/`, `obsidian`, `@aws-sdk/*` or Node
  built-ins, except the adapters.
- **T-AD-12** `capabilities()`: maps `Enabled` to `enabled`, `Suspended` to `suspended`, an empty
  status to `disabled`, and an error to `unknown`.

### 16.3 Scenario tests (engine with fakes)

- **T-SC-01** Upgrade no-op, metadata path: 3,625 generated files on device and remote; remote
  client mtime equals local mtime; empty history. Zero mutations and zero trash; 3,625 base
  records; first-sync completed. A second run issues zero HEAD.
- **T-SC-02** Upgrade no-op, bytes path: as T-SC-01 with `ignoreMtimeOnWrite` history (local mtimes
  differ). GET compares, zero writes.
- **T-SC-03** Fresh device pull bootstrap: local holds Obsidian defaults (`.obsidian/app.json`
  with different bytes). All remote files are downloaded. The defaults are overwritten and their
  old bytes are in the trash. Zero remote mutations.
- **T-SC-04** Fresh device bidirectional first sync with local-only, remote-only and differing
  files plus stale base-less "deleted" files: no deletions, remote wins on difference, local-only
  files uploaded.
- **T-SC-05** Incident regression: device in sync on prefix `vault/`, then the prefix is switched
  to an empty `vault2/`. The run is first-sync. Zero local deletions and zero trash. Uploads to
  `vault2/`. Switching back to `vault/` is first-sync again and adopts everything.
- **T-SC-06** Same identity, remote emptied by another tool: abort `remote_empty_with_history`,
  zero mutations. Override does not bypass. Reset, then rerun: first-sync uploads everything.
- **T-SC-07** Wrong password: abort (`crypto`), zero mutations.
- **T-SC-08** Rename on A (`a.md` to `b.md`), sync A, sync B: B has `b.md`, `a.md` is in B's
  trash, and the remote has only `b.md` (and `a.md` in history).
- **T-SC-09** Edit against delete, both directions: the edit survives on both sides.
- **T-SC-10** User edits during sync (`onBeforeOp` on a `dn!` key): the edit is preserved, then
  uploaded by the next run.
- **T-SC-11** One-way end to end: for every row of sections 6.3 and 6.4, build the state, run, and
  assert the resulting files on both sides, the trash, and the untouched base where specified.
  Then run bidirectional and assert that the deferred effects happen (for example, a local deletion
  that push skipped is carried out in the bucket).
- **T-SC-12** Guard trip at `p=10` with 400 of 3,625 local deletions: abort, zero mutations, guard
  numbers in the result. A manual override run executes. An automatic run with override set is
  refused.
- **T-SC-13** Fresh device runs `push` first, with differing `.obsidian/app.json` on both sides:
  the local version replaces the remote one, whose copy goes to the local trash.

### 16.4 Randomised multi-device simulation (T-SIM-01)

World: one `MemRemote` (versioned), devices A and B (`MemLocal`, `MemHistory`), one `FakeClock`,
and a seeded PRNG (mulberry32). The seed comes from `SIM_SEED`, or seeds 1 to 300 in CI. A failure
prints the seed and the action log. A failing seed SHOULD be shrunk by deleting actions while it
still fails (CanopyCheck style).

Initial state: 20 to 60 files with random paths (depth 0 to 3, some `_`-prefixed, some under
`.obsidian/`), contents of 0 to 3 KB, plus a few skip-rule paths (`.DS_Store`,
`.obsidian/workspace.json`, the own `data.json`). Both devices start through first-sync.

Steps (40 per seed), chosen with weights:

| Weight | Action |
|---|---|
| 20 | edit a random file on A or B (new bytes, `mtime = clock`) |
| 10 | create a file (new random path, or a path existing on the other device: concurrent create) |
| 10 | delete a file |
| 8 | rename (delete plus create with the same bytes) |
| 5 | edit the same file on both devices |
| 2 | touch (rewrite identical bytes with a new mtime) |
| 30 | sync device X in mode bidirectional (80%), pull (10%) or push (10%), with `p = 100` unless the guard is under test |
| 5 | advance the clock by 1 s to 1 day |

Invariants (checked after every sync; I2 and I3 at the end and after quiet periods):

- **I1 No silent loss**: every bytes value that the engine overwrote or deleted is afterwards
  present in some device's live files, some device's trash, the remote live objects or the remote
  history. Checked inside the fakes on every mutating call.
- **I2 Convergence**: with no further edits, sync A, sync B, sync A (all bidirectional, no faults).
  Then the live files of A, B and the remote (decrypted, after skip rules) are equal key by key
  and byte for byte.
- **I3 Idempotence**: a bidirectional sync right after a successful one, with no edits, plans
  only `noop` items.
- **I4 Base consistency**: after a successful bidirectional run, every base record matches the
  current local stat and remote token of its key.
- **I5 One-way discipline**: pull makes zero remote mutations and zero local deletions. Push makes
  zero remote deletions and zero local mutations, except the copies of remote losers in the trash (A2).
- **I6 First-sync discipline**: a run in first-sync mode makes zero deletions on either side.
- **I7 Determinism**: rerunning the same seed gives an identical action log and identical final
  state.
- **I8 Deletion evidence**: every executed delete had a base record whose surviving-side snapshot
  equalled the side's state at plan time (assert on the plan).
- **I9 Skip discipline**: no port call ever references a key skipped by rules 1 to 11.

### 16.5 Fault injection (T-SIM-02)

Run per seed with the T-SIM-01 world, plus one injected fault per run. After each fault: assert
the immediate post-conditions, re-run without the fault, then check I1 to I4.

| Fault | Immediate assertion |
|---|---|
| Remote listing fails on page 1, 2 or last; or a truncated page without a token | `aborted`, zero mutations, history byte-identical |
| Local listing throws | same |
| Upload fails on operation k of n | Base updated for the succeeded operations only; no deletions this run (S5.3) |
| Download fails after the trash move (`failOp("write")`) | Local file missing; the next run restores it from the remote; the trash still holds the old bytes |
| Crash after the remote PUT, before the base write (fake history throws) | Next run adopts via `quick_client_mtime`: no transfer, no conflict |
| Crash after the local write, before the base write | Next run adopts via `quick_client_mtime` or bytes |
| Remote object changed by "device C" between pre-check and op | I1 holds through remote history |
| HEAD probe fails | `probe_failed`, first-sync not completed |
| Partially loaded vault (`hideFromList` 5% of keys) | `local_listing_inconsistent`, zero mutations |

### 16.6 Planner-only convergence check (T-SIM-03)

Seeded generator of base, local and remote maps over 1 to 200 keys. For a bidirectional plan in
normal mode with all equality probes answered by real byte comparison, apply every item assuming
success. A second classification plus plan must then be all `noop`, except keys skipped by
rules 12 to 15. The test also shuffles the item order before applying, and asserts the same
result (order independence within groups).

## 17. Open questions and risks

1. **Conditional writes on B2.** It is unverified whether B2 honours `If-Match` and
   `If-None-Match` on PutObject. A Proxmox patch disables `If-None-Match` for B2 [12]. Until
   T-AD-10 shows a 412 on B2, `conditionalWrites` stays false and the HEAD pre-check is used.
2. **mtime after `writeBinary` on iOS.** It is unknown whether Obsidian mobile honours the
   `{mtime}` option, and whether `TFile.stat` equals `adapter.stat` right after an engine write.
   The design tolerates both (base taken from a fresh stat; byte-compare probe), but a mismatch
   costs one extra upload per downloaded file on the next run if the listing is stale. Verify on
   device.
3. **`trashLocal` name collisions.** Confirm that Obsidian's `trashLocal` keeps both files when
   `.trash/x.md` already exists. If not, the adapter must choose a unique name.
4. **GetBucketVersioning on B2's S3 API** may be refused for restricted application keys. The
   result is then `unknown`, with a warning on every run. A setting to silence it may be wanted.
5. **Skip-rule changes against the old engine**: `workspace-mobile.json`, `__MACOSX` (the old list
   had a trailing space, so it never matched), `_debug_remotely_save/` and `._*`. The dry run
   against the 3,625 objects will show whether any existing object is affected.
6. **`onlyAllowPaths` dropped.** If any device uses it, that device starts syncing everything
   (additive, no deletions).
7. **Resurrection on upgrade** if a device is upgraded with unsynced deletions (U4).
8. **Rename cost**: renames re-upload content. Acceptable at this vault size.

## 18. Behaviour differences visible to users of the old plugin

1. One-way modes never delete. The old `*_and_delete_only` modes become plain pull or push.
2. One-way modes: the source always wins and `conflictAction` is ignored. Files that were deleted on
   the target come back, and deletions on the source are not propagated.
3. The first run after the upgrade, and after any change of endpoint, bucket, prefix or
   encryption, is a first sync: no deletions, remote wins on difference (local copy to the trash).
   Unsynced deletions come back.
4. Conflict losers on the local side go to the trash. Remote losers that this device never synced are
   copied to the local trash before they are overwritten (A2).
5. Empty folders are never synced. Folder-marker objects are neither created nor removed.
   Folders emptied by synced deletions are removed locally.
6. Underscore items are always synced; `syncUnderscoreItems`, `onlyAllowPaths`, `syncBookmarks`,
   `useAccurateMTime`, `generateFolderObject` and `partsConcurrency` are gone.
7. Newly skipped: `workspace-mobile.json`, `_debug_remotely_save/`, `__MACOSX`, AppleDouble `._*`
   files, and every file in the own plugin folder except `main.js`, `manifest.json` and
   `styles.css` (including `data.json`).
8. Guard: default 10 instead of 50. It counts overwrites and deletions over the union of keys. It
   never trips below 10 operations. Extra hard aborts: empty side with history, listing
   inconsistent. The override applies to one manual run only.
9. Case-only renames and case or Unicode duplicates are skipped with a warning.
10. Files edited while a sync runs are skipped and synced on the next run.
11. If any upload or download fails, deletions wait for the next run.
12. An invalid `ignorePaths` regex stops the sync instead of being ignored.

## 19. References

1. B. C. Pierce, J. Vouillon. *What's in Unison? A Formal Specification and Reference
   Implementation of a File Synchronizer*. Technical report MS-CIS-03-36, University of
   Pennsylvania, 2004. https://www.cis.upenn.edu/~bcpierce/papers/unisonspec.pdf
2. Unison manual page (fastcheck, confirmbigdel, archives, backups).
   https://man.archlinux.org/man/unison.1.en.txt
3. rclone bisync documentation. https://rclone.org/bisync/
4. ownCloud Desktop, Appendix: History and Architecture ("Synchronization by Time versus ETag").
   https://doc.owncloud.com/desktop/5.3/appendices/architecture.html
5. Nextcloud Desktop, Appendix B: History and Architecture.
   https://docs.nextcloud.com/desktop/3.2/architecture.html
6. Mutagen, File synchronization. https://mutagen.io/documentation/synchronization
7. Mutagen, Safety mechanisms. https://mutagen.io/documentation/synchronization/safety-mechanisms
8. Dropbox Tech, *Testing sync at Dropbox* (CanopyCheck, Trinity; remote, local and synced trees).
   https://dropbox.tech/infrastructure/-testing-our-new-sync-engine . See also *Rewriting the
   heart of our sync engine*:
   https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine
9. Syncthing, Block Exchange Protocol v1 (version vectors). https://docs.syncthing.net/specs/bep-v1
10. Syncthing, Understanding Synchronization (conflict handling).
    https://docs.syncthing.net/users/syncing.html
11. AWS SDK for JavaScript v3, client configuration, retry strategy.
    https://github.com/aws/aws-sdk-js-v3/blob/main/supplemental-docs/CLIENTS.md . Default of 3
    attempts read from `node_modules/@smithy/util-retry`.
12. Amazon S3 conditional writes. https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html .
    Hint about B2: Proxmox backup S3 client patch with a "backblaze" quirk that skips
    `If-None-Match`, https://lore.proxmox.com/all/20250728100154.556438-3-c.ebner@proxmox.com
13. Amazon S3 strong consistency (LIST included). https://aws.amazon.com/s3/consistency/
14. Backblaze B2: S3-compatible API and file versions (keep all versions by default).
    https://www.backblaze.com/docs/cloud-storage-s3-compatible-api ,
    https://www.backblaze.com/docs/cloud-storage-s3-compatible-api-bucket-versions
