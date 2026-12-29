# Sync engine: requirements

Status: draft for review, 2026-12-21. Companion documents: [DESIGN.md](./DESIGN.md) and the type
definitions in `src/sync/types.ts`.

This document replaces the requirements of the sync engine that lived under `pro/`. It was written
clean-room: see DESIGN.md section 0 for the sources that were and were not consulted.

Every requirement has an identifier and names the tests (DESIGN.md section 16) that verify it.
"MUST" and "MUST NOT" are mandatory. "SHOULD" may be deviated from only with a written reason.

## 0. Definitions

- **Vault**: the Obsidian vault on one device. **Device**: one Obsidian installation with its own
  local history.
- **Key**: a vault-relative POSIX path of a file, without a leading `/`. The engine plans files
  only. Folder paths are written with a trailing `/` when they are referred to.
- **Local side**: the vault files on this device. **Remote side**: the objects under the configured
  remote prefix, after name and content decryption.
- **Base record**: what this device last knew to be identical on both sides for one key
  (DESIGN.md section 3.3). The set of base records is the **history**.
- **Remote identity**: endpoint, bucket, prefix and encryption mode, canonicalised and hashed
  (DESIGN.md section 3.4).
- **First-sync mode**: the mode a device is in until one run for the current remote identity
  has completed without failures (S2).
- **Counted operation**: an operation that overwrites or deletes an existing file on either side.
  Only counted operations feed the mass-change guard (S4).
- **Run**: one invocation of the engine (manual, scheduled, on save, or dry run).

## 1. Modes

- **M1** The engine MUST offer exactly three modes, selected by setting `syncDirection`:
  `bidirectional` (default), `pull` and `push`. Test: T-PL-01, T-ST-01.
- **M2** `bidirectional` MUST propagate creations, modifications and deletions in both
  directions, following the decision table in DESIGN.md section 6.2. Test: T-PL-01, T-SIM-01.
- **M3** `pull` MUST NOT write, overwrite or delete any remote object, and MUST NOT delete any
  local file. Its only local mutations are creating files and overwriting files (with S6).
  Test: T-PL-01, T-PL-05, T-SC-11, invariant I5.
- **M4** `push` MUST NOT write, overwrite or delete any local file, and MUST NOT delete any remote
  object. Its only remote mutations are creating and overwriting objects. The only thing it may
  write locally is a copy of a remote loser, in the trash (A2).
  Test: T-PL-01, T-PL-05, T-SC-11, invariant I5.
- **M5** In a one-way mode the source side is the master (AMENDMENTS-1.md, A21). After a run, every
  file of the source that the skip rules let through is on the target with the same content, whatever
  the target held. Two contents are the same when the equality check says so (DESIGN.md 4.4, A13).
  In detail:
  - **M5.1** Source created, target absent: copy to target.
  - **M5.2** Source changed since base, target unchanged: overwrite target.
  - **M5.3** Both changed since base and contents differ (a conflict): the source wins. The
    conflict action setting MUST NOT be consulted in one-way modes. In `pull` the local loser goes
    to the trash first (S6). In `push` a copy of the remote loser goes to the local trash (A2).
  - **M5.4** Both sides have the key, there is no base record, and the contents differ: as M5.3.
    `pull` is how a fresh device bootstraps (M7).
  - **M5.5** File deleted on the target since the last sync, source unchanged: copy to target.
  - **M5.6** File deleted on the target since the last sync, source changed since base: copy to
    target (restore). The change wins over the deletion, as in `bidirectional`.
  - **M5.7** File deleted on the source since the last sync: skip, never delete. The base record
    is kept.
  - **M5.8** Target changed, source unchanged: overwrite the target when the contents differ, with
    the loser as in M5.3. When they are equal, only the base record is written.
  Test: T-PL-01 (rows marked one-way), T-SC-11.
- **M6** A one-way run MUST NOT update base records of keys it skipped. Test: T-PL-01, T-EX-07.
- **M7** A fresh device MUST be able to bootstrap with `pull` (empty or default-only vault) and end
  with every remote file present locally. Obsidian default files that exist locally and differ
  MUST be replaced by the remote version, with the local copy in the trash. Test: T-SC-03.
- **M8** Legacy values of `syncDirection` MUST be mapped: `incremental_pull_only` and
  `incremental_pull_and_delete_only` to `pull`, `incremental_push_only` and
  `incremental_push_and_delete_only` to `push`. Any other value maps to `bidirectional`. The
  mapped modes never delete (M3, M4). Test: T-ST-01.

## 2. Remote store

- **RS1** The engine MUST depend on the remote only through the `RemoteStore` port in
  `src/sync/types.ts`. It MUST NOT import `src/fsS3.ts`, `src/fsEncrypt.ts` or the AWS SDK.
  Test: T-AD-11 (import lint).
- **RS2** The port MUST work in plain keys. Prefix handling, name encryption, content
  encryption and the stored-size to plain-size mapping belong to the adapter. Test: T-AD-02,
  T-AD-04.
- **RS3** One S3 adapter MUST implement the port over the existing S3 client (`src/fsS3.ts`) and
  cipher (`src/fsEncrypt.ts`), for S3-compatible storage. Backblaze B2 is the reference target.
  Test: T-AD-01 to T-AD-10.
- **RS4** `list()` MUST return a complete listing or throw. A complete listing has every page
  fetched, every object with key, ETag (or a fallback token), size and last-modified time, and
  every name decrypted. Test: T-AD-01, T-AD-03.
- **RS5** The remote change token MUST be the object ETag as returned by the listing. The
  adapter MUST NOT issue a per-object HEAD during listing. Test: T-AD-01, T-CL-02.
- **RS6** Writes MUST use a single PutObject request and MUST store the client mtime and ctime as
  user metadata in the format existing objects use (`MTime`/`CTime`, decimal seconds). Test:
  T-AD-06.
- **RS7** The adapter MUST report remote versioning status (`enabled`, `suspended`, `disabled`,
  `unknown`). When the status is not `enabled`, the engine MUST emit a warning once per run,
  stating that remote conflict losers cannot be recovered. Test: T-AD-12, T-EX-12.

## 3. Conflicts

- **C1** In `bidirectional`, a key is a conflict when both sides changed since the base (or both
  were created without a base) and the contents are not equal by the equality rule (DESIGN.md
  section 4.4). Test: T-PL-01, T-PR-03.
- **C2** Setting `conflictAction` MUST accept `keep_newer` (default) and `keep_larger`. The
  legacy value `smart_conflict` and any unknown value MUST map to `keep_newer`. Test: T-ST-01.
- **C3** `keep_newer` compares local mtime with the remote client mtime (from object metadata,
  falling back to last-modified). A tie falls to size (larger wins), and a second tie to remote.
  `keep_larger` compares plain sizes. A tie falls to mtime (newer wins), and a second tie to
  remote. If the remote plain size is unknown, `keep_larger` behaves as `keep_newer`.
  Test: T-PL-02.
- **C4** Conflicts MUST NOT be merged, and no conflict-copy files are created. The loser is
  preserved by S6. Test: T-PL-03, invariant I1.
- **C5** Every conflict MUST be reported in the run result with key, winner and the reason.
  Test: T-EX-12.

## 4. Compatibility and upgrade

- **U1** Existing remote objects (rclone-base64 encrypted names and contents, prefix `vault/`)
  MUST be used as they are. The engine MUST NOT re-upload or rename an object only because the
  engine changed. Test: T-SC-01, T-AD-09.
- **U2** The engine MUST use a new history store, bound to the remote identity (DESIGN.md
  section 13). It MUST NOT read the history of the old engine. Test: T-HI-01, T-HI-02.
- **U3** On a device that is in sync when it is upgraded, the first run MUST be a no-op: zero
  remote writes and deletes, zero local writes, deletes and trash moves. Reads (listing, HEAD,
  GET for comparison) are allowed. Test: T-SC-01, T-SC-02.
- **U4** If a device is not in sync when it is upgraded, the first run MUST NOT delete anything.
  Pending deletions from the old engine are resurrected (copied back). This MUST be documented in
  the release notes, with the advice to run a last sync on every device with the old version.
  Test: T-SC-04.
- **U5** Old keys in `data.json` MUST be tolerated and ignored (ST3). Test: T-ST-02.

## 5. Safety

Owner requirements S1 to S9 are refined here. S10 and later are additions.

- **S1 Deletes need positive evidence.**
  - **S1.1** The engine MAY delete a key on side X only if a base record exists, the key is
    absent on the other side, and the key on side X is unchanged since the base (local: same size
    and mtime; remote: same token). Test: T-PL-01, T-PL-05.
  - **S1.2** Before a deletion is planned, the absence MUST be confirmed by a direct check
    (local `stat`, remote HEAD). A positive answer means the listing is inconsistent, and the run
    MUST abort before any change. Test: T-PR-04.
  - **S1.3** Immediately before executing a deletion, the engine MUST re-check that side X still
    matches the listing. On mismatch the deletion is skipped. Test: T-EX-03, T-EX-04.
- **S2 History is bound to the remote identity.**
  - **S2.1** The history MUST be keyed by vault id. It MUST record the identity hash of the
    remote it describes. Test: T-HI-01, T-HI-02.
  - **S2.2** If the stored identity hash differs from the current one, or no history exists,
    the run MUST be in first-sync mode. A real run MUST discard the stale history first. A dry run
    MUST behave as if it were discarded, but leave the store untouched. Test: T-HI-04, T-SC-05.
  - **S2.3** First-sync mode MUST NOT delete anything, on either side, in any mode. Test: T-PL-01,
    invariant I6.
  - **S2.4** In first-sync mode, when both sides have a key and the contents differ, the remote
    MUST win in `bidirectional` and `pull`. In `push` the local version wins (M5.4). Test: T-PL-01,
    T-SC-04.
  - **S2.5** First-sync mode ends only when a run in that mode finishes with zero failed
    operations and zero runtime skips. DESIGN.md section 9.7.
    Test: T-EX-10, T-SC-13.
- **S3 Listing errors abort.**
  - **S3.1** Any error or incompleteness in the remote or local listing MUST abort the run before
    any change, including history changes. Test: T-AD-01, T-SIM-02.
  - **S3.2** A remote name that cannot be decrypted MUST abort the run. Test: T-AD-03, T-SC-07.
  - **S3.3** If the remote listing has no files after skip rules while the history has at least
    one record, the run MUST abort with `remote_empty_with_history`. The same holds for the local
    listing (`local_empty_with_history`). The guard override (S4.4) MUST NOT bypass this. Test:
    T-PL-07, T-SC-06.
- **S4 Mass-change guard.**
  - **S4.1** Denominator `D`: the number of distinct keys in local, remote and history after skip
    rules. Numerator `M`: the number of counted operations in the plan
    (`upload_overwrite`, `download_overwrite`, `delete_remote`, `delete_local`). Test: T-PL-06.
  - **S4.2** With `p = protectModifyPercentage`: if `p >= 100` the guard is off. If `p = 0` the
    guard trips when `M >= 1`. Otherwise the guard trips when `M >= 10` and
    `100 * M >= p * D`. The floor of 10 is the small-vault rule: fewer than 10 counted operations
    never trip the guard. Test: T-PL-06.
  - **S4.3** A tripped guard MUST abort before any change and report `M`, `D`, `p` and the
    percentage. Test: T-SC-12.
  - **S4.4** A manual run MAY pass a one-shot override that skips S4.2. The override MUST NOT be
    persisted and MUST NOT apply to automatic runs. Test: T-SC-12.
- **S5 Partial failure.**
  - **S5.1** The base record of a key MUST change only after the operation for that key
    succeeded on the target. Failed and skipped keys keep their previous base record. A mark in it is
    no change: `pull` marks the record of a key just before it replaces the local file (A21), so that
    an interruption cannot look like a deletion of that file.
    Test: T-EX-07, T-SIM-02, T-SC-11.
  - **S5.2** A re-run after a partial failure MUST converge without spurious conflicts.
    Test: T-SIM-02.
  - **S5.3** If any creation or overwrite in a run failed or was skipped at runtime (state
    changed during the sync), the run MUST NOT start deletions (DESIGN.md section 9.1).
    Test: T-EX-01.
- **S6 Never silently lose a version that exists on one side only.**
  - **S6.1** Before the engine overwrites a local file whose content was never synced (local
    state `new` or `changed`), it MUST move that file to the trash selected by `deleteToWhere`.
    `obsidian` means the vault `.trash` folder. `system` means the OS trash, falling back to
    `.trash` where no OS trash exists (mobile). Test: T-EX-05, T-PL-03.
  - **S6.2** Every local deletion by the engine MUST go to the same trash. Test: T-EX-09.
  - **S6.3** A remote version that this device never synced MUST be copied to the local trash before
    it is overwritten (A2). The design MUST document the rows that do this. For versions that were
    synced before, the engine relies on bucket versioning, which Backblaze B2 always has.
    Test: T-SC-11, T-SIM-02.
  - **S6.4** If the downloaded content equals the local content byte for byte, the engine MUST NOT
    write or trash the local file. Test: T-EX-06.
- **S7** `<configDir>/plugins/<pluginId>/data.json` MUST never be listed for sync, uploaded,
  downloaded or deleted, whatever the other settings say. Test: T-SK-05.
- **S8** Keys MUST be rejected (skipped, never acted on) when they are empty, absolute, end with
  `/` as a file, contain a `.` or `..` or empty segment, contain `\`, or contain a control
  character (U+0000 to U+001F, U+007F). Test: T-SK-01.
- **S9 Deterministic and testable.**
  - **S9.1** Skip filtering, classification, probe selection and planning MUST be pure functions
    of their inputs: no I/O, no clock, no randomness. The same input MUST produce the same output,
    whatever the input order. Test: T-PL-04, invariant I7.
  - **S9.2** A dry run MUST produce the same plan as a real run would from the same state. It
    MUST perform no write on either side and no history change. Read-only probes are allowed.
    Test: T-EX-11.
  - **S9.3** All I/O MUST go through the ports (local, remote, history, clock), so that the whole
    engine runs against in-memory fakes in tests. Test: T-SIM-01.
- **S10** The engine MUST re-check local and remote state immediately before each mutation, and
  skip the key (reason `local_changed_during_sync` or `remote_changed_during_sync`) on mismatch.
  The user may edit a note while a sync runs. Test: T-EX-03, T-EX-04, T-SC-10.
- **S11** Keys that collide case-insensitively or after Unicode NFC normalisation, and keys that
  are a file on one side and a folder on another, MUST be skipped with a warning. Test: T-SK-11,
  T-SK-12.
- **S12** Only one run per vault may execute at a time. A second trigger while a run is active
  MUST be rejected without side effects. Test: T-EX-08.
- **S13** A plugin command MUST reset the history of the current vault (back to first-sync mode).
  Test: T-HI-03.

## 6. Skip rules

DESIGN.md section 5 holds the exact algorithm and a table of examples.

- **K1** Skip rules MUST be applied identically to local keys, remote keys and history keys.
  A key that is skipped on one side is skipped on all sides. Test: T-SK-15, invariant I9.
- **K2** Never synced, in any configuration: invalid keys (S8), remote folder-marker objects,
  `<configDir>/plugins/<pluginId>/data.json` (S7), all other files in the own plugin folder except
  `main.js`, `manifest.json` and `styles.css`, OS and VCS junk (DESIGN.md section 5.2), any path
  with a segment starting with `.` outside the config dir (this includes `.trash/` and `.git/`),
  the `_debug_remotely_save/` folder, and inside the config dir any segment named `workspace`,
  `workspace.json` or `workspace-mobile.json`. Test: T-SK-02 to T-SK-08.
- **K3** `syncConfigDir = false`: every key under `<configDir>/` is skipped. `syncConfigDir =
  true`: the whole config dir is synced, subject to K2. Test: T-SK-03, T-SK-04.
- **K4** `ignorePaths` is a list of JavaScript regular expressions, one per line, without flags.
  A key is skipped if any expression matches the key or one of its ancestor folder paths (with a
  trailing `/`). An invalid expression MUST abort the run before listing. Test: T-SK-09.
- **K5** `skipSizeLargerThan > 0` skips a key if any present side exceeds it (local size; remote
  plain size, else stored size). Test: T-SK-10.
- **K6** Option `syncUnderscoreItems` is dropped. Paths starting with `_` are synced like any
  other path, except `_debug_remotely_save/` (K2). Test: T-SK-08.
- **K7** When a key becomes skipped by a configuration rule, its base record MUST be removed, so
  that it re-enters later without deletion evidence. Collision skips (S11) keep the base record.
  Test: T-SK-14.
- **K8** The dry-run plan MUST list every listed key that is not planned, with its skip reason
  and the sides it was seen on. This is used to compare the rules with the remote contents.
  Test: T-EX-11.

## 7. Settings

- **ST1** The engine settings are those in DESIGN.md section 14, with the types, defaults and UI
  groups given there. Test: T-ST-01.
- **ST2** Values out of range MUST be clamped or replaced by the default, as defined there.
  Test: T-ST-01.
- **ST3** Every dropped key listed in DESIGN.md section 14.3 MUST be accepted in `data.json` and
  ignored. Test: T-ST-02.
- **ST4** Changing a setting that is part of the remote identity (endpoint, bucket, prefix,
  password set or empty, encryption method) MUST put the next run in first-sync mode (S2).
  Test: T-HI-01.

## 8. Performance and platform

- **P1** The engine MUST run on Obsidian desktop and on iPad and iPhone (no Node APIs in the
  engine core). Test: T-AD-11.
- **P2** Default concurrency is 5 parallel transfers (setting `concurrency`, 1 to 20).
  Test: T-EX-02.
- **P3** In-flight transfer bytes MUST be capped, at 64 MiB in total and at 24 MiB in the mobile
  app. Downloads over 8 MiB MUST be fetched, decrypted and written in parts. Uploads are read
  whole; one that is larger than the cap runs alone. Test: T-EX-02.
- **P4** A steady-state run with no changes on a vault of about 4,000 files MUST issue no
  per-object remote request: only ListObjectsV2 pages (4 for 3,625 objects). Test: T-AD-01,
  T-SC-01.
- **P5** The first run after an upgrade MAY issue one HEAD per key present on both sides, and a
  GET per key whose quick check fails (DESIGN.md section 4.4). Test: T-SC-01, T-SC-02.

## 9. Observability

- **O1** The engine MUST report phase changes, per-operation progress (done, total, key, action),
  warnings and a final result through the callbacks in `src/sync/types.ts`. Test: T-EX-12.
- **O2** The final result MUST contain status, abort reason if any, counts per action, failures
  with error kind, conflicts, skip summary per reason, guard evaluation, first-sync flag and
  duration. Test: T-EX-12.
- **O3** The plan MUST be serialisable to JSON, so the plugin can export it for debugging.
  Test: T-EX-11.

## 10. Non-goals

- Rename detection: a rename is propagated as a delete plus a create.
- Merging content, conflict-copy files, the old "smart conflict".
- Backends other than S3-compatible storage. The port allows them later.
- Partial or streaming transfers, multipart upload.
- Syncing empty folders.
