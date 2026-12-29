# Design amendments, round 1

These amendments come from an adversarial review of DESIGN.md before implementation. Where they
conflict with DESIGN.md or REQUIREMENTS.md, **this file wins**. Numbers in brackets are the review
finding numbers. Implementer and test writer both follow this file.

## A1. Atomic local writes [1]
`LocalStore.write` (used by `dn+` and `dn!`) never writes the target file in place:
1. Write the bytes to a hidden temp file in the same folder (`.<name>.rs-tmp-<random>`). The temp
   name must match the skip rules so a crash never syncs it, and leftovers older than one hour are
   deleted at the start of the next run.
2. Re-stat the target and compare it with `expectLocal` (the state the plan was made on). If it
   changed, abort this operation (`skip:local_changed_during_sync`) and delete the temp file.
3. If the target exists, move it aside: to the trash when the plan says `trash` (the version was
   `new` or `chg`), otherwise delete it.
4. Rename the temp file into place, then set the mtime if the platform allows.
5. Record the base only if a fresh stat of the target matches what was written (size always; mtime
   only where the platform honours it). Otherwise leave the old base, so the next run sees a
   change and handles it with trash.
Tests: a torn-write fault (crash between steps 1 and 4) and a save-after-write fault (the file
changes between steps 4 and 5) must lose nothing.

## A2. Remote losers get a local copy [2]
Before an `up!` that overwrites a remote version this device never synced (bidirectional N4 or
B5 when the local side wins, push B5), save the remote bytes to the local trash under a name
that says where they came from (for example `<name>.remote-<timestamp>.<ext>`). GET them for it, also
when an equality probe has read them before (A17). If that GET fails, skip the upload this run.
Remove the bucket-versioning capability check (RS7) and its warning: B2 buckets are always
versioned, so the check carries no information. P4 ("only ListObjectsV2 per run") then holds
without an exception. Invariant I1 must not count bucket history as a recoverable copy.

## A3. Encryption marker; wrong or empty password detection [3]
- A small unencrypted JSON marker object records `{ "format": 1, "encryption": "<method>",
  "check": "<the configured cipher's encryption of the fixed name 'remotely-save-check'>" }`.
- Its key must NOT appear in the listing of the sync prefix, because the old plugin, still running
  on the iPad during the rollout, would choke on an undecryptable name. Use a sibling of the
  prefix: for prefix `vault/` the key is `vault.remotely-save.json`. For an empty prefix use
  `.remotely-save.json` and add that exact key to the remote skip rules.
- Every run reads the marker first. Marker present: the configured method and password must
  reproduce `check`, otherwise abort `config_invalid` ("encryption settings do not match this
  remote").
- Marker absent and remote prefix empty: write the marker, then sync.
- Marker absent and remote prefix not empty (legacy remote, such as today's `vault/`): continue
  only if the configured method is an encrypting one AND every listed name decrypts to valid UTF-8
  that passes path safety (S8). Write the marker at the end of that run, but only if the run
  completed without errors. Otherwise abort `config_invalid`.
- The marker's `check` value is part of the identity hash.
- The encryption name check must not rely on PKCS#7 unpad alone; also require valid UTF-8 and a
  sane path.

## A4. Identity-tagged base records; crash-safe reset [4]
Every base record stores the `identityHash` it was written under. The store only ever loads
records whose tag matches the current identity. No history meta means an empty base. Reset deletes
the records first and the meta last, so a crash mid-reset leaves no usable stale evidence.

## A5. Stable vault id; stronger empty-side abort [6]
The history store is keyed by a random vault id stored in a local file inside this plugin's
folder (`<configDir>/plugins/<pluginId>/device-id`), created on first use. Never derive it from a
filesystem path. Losing the file just means first-sync behaviour, which is safe.
Sanity abort S3.3 is extended (it could not be bypassed until A18): abort when, on either side, fewer than 50%
of the keys in the base survive the skip rules and are present (`remote_mostly_missing_with_history`
or `local_mostly_missing_with_history`). Only applies when the base has at least 20 records.

## A6. One-way modes never set up a later deletion [7]
Replaced by A21: a file that is gone from the target side of a one-way mode (pull B6, push B8) is
copied there again in the same run.

## A7. Probe results persist; probe failures are per key [8]
A key that a probe proves equal is adopted (base written) immediately, not at the end of the run.
Adopting never destroys data. A probe failure skips that key (`skip:probe_failed`) and the run
continues; a run with more than 50 probe failures stops after adopting what it proved.

## A8. First-sync behaviour is per key, not a global flag [9]
Drop the global first-sync flag. A key is in "first-sync" when no base record exists for it under
the current identity, that is, rows N1 to N4. Rows B1 to B10 always use normal-mode behaviour,
because a base record under the current identity is valid evidence. N4 keeps the rule "remote wins,
local loser to trash" in bidirectional mode. A persistent failure on one key therefore only delays
that key. Warn when the same key has been skipped for 5 consecutive runs.
Restate S2.4 in REQUIREMENTS accordingly: "when both sides exist and differ and there is no base
record for that key, the remote wins".

## A9. ETag handling [10]
Normalise every ETag before comparing or storing it: strip a leading `W/` and surrounding quotes,
and lowercase it. The base takes the ETag from the PUT response. If the PUT response has no ETag,
do not write the base for that key (the next run re-probes it). Never take the ETag from a later
HEAD for an upload, because another device may have written in between.

## A10. Consistent local listing [11]
`LocalStore.list` and `LocalStore.stat` must read the same source of truth: the vault adapter
(filesystem level: `adapter.list` recursion plus `adapter.stat`), not the metadata cache (`TFile`),
which lags behind writes. This also covers the config folder, which the cache does not index.

## A11. S3 transport and hangs [12]
Always use the Obsidian `requestUrl` based HTTP handler (`ObsHttpHandler`), whatever the old
`bypassCorsLocally` value was; the setting is dropped. Give every request a timeout (60 s, or
proportionally longer for large bodies), and add a run-level watchdog that releases the run lock and
reports an error if a run makes no progress for 5 minutes. An upload shows no progress before its
end, so while a plan is carried out, the time that its largest upload may take comes on top.

## A12. Never sync this plugin's own folder [13]
Skip the whole `<configDir>/plugins/<pluginId>/` folder (code, settings, device id), not just
`data.json`. Plugin updates are installed per device (BRAT), never through sync. Existing remote
objects under that path are left untouched and reported in the dry run.

## A13. No equality on second-precision mtime alone [14]
For B4 and B5 and the equality probe: a quick check may conclude "equal" only if sizes match and
the millisecond client mtimes match exactly (the `MTime` metadata keeps milliseconds). If not,
byte-compare files up to 1 MiB; larger files fall back to the existing probe order. Second-precision
server times never prove equality on their own.

## A14. Encryption methods [15]
This engine supports `rclone-base64` and no encryption (only for an empty or marker-confirmed
unencrypted remote, per A3). Version 0.7.0 removed the OpenSSL enc format, whose random name salt
made absence checks and pre-upload checks meaningless. Settings always give `rclone-base64`, so a
bucket that still holds OpenSSL-encrypted files stops with `decrypt_failed` before anything is
changed.

## A15. Test fakes and spec fixes [16, 17]
- `MemLocal` gets modes for a case-insensitive filesystem and for NFC/NFD-normalising filesystems,
  and the simulation runs part of its iterations in those modes.
- Fault injection adds the torn write and save-after-write faults (A1).
- Absence confirmation treats an iCloud placeholder sibling (`.<name>.icloud`) as present.

## A16. Collisions do not count toward the mostly-missing abort
In the A5 "mostly missing" abort, base keys skipped for a case or Unicode-normalisation collision
(`case_conflict`) are excluded from both the numerator and the denominator, so a device with many
accented names cannot trip it. The 20-record minimum applies to the remaining base keys. The
empty-side abort (S3.3) is unchanged.

## A17. Memory use does not grow with the size or the number of files
The iPad app was ended by the system while it downloaded a few thousand images. Two causes: the
cipher workers' answers came over a new `MessageChannel` for every call, and a channel that is never
closed keeps the last buffer it carried alive, so every decrypted file stayed in memory. And the
mobile app moves file content between its native side and the web view as base64 text, about twelve
bytes of memory for each byte of a file.

- **One cipher worker with one message handler.** Requests carry an id, buffers are transferred and
  never copied, and nothing is created per call. One worker is as fast as several here: the network
  and the file system are slower than the cipher.
- **Downloads in parts.** `RemoteStore.readParts` is an optional method for files over
  `PART_BYTES = 8 MiB`. It asks for one range at a time (`Range`, with `If-Match` on the listed
  token), checks `Content-Range`, decrypts the part on its own (the rclone format has a tag every
  64 KiB) and hands it on. The local store appends it to the temporary file of A1. The run compares
  the size at the end and replaces the file only then. The copies of A2 come in the same way.
  Every part counts as progress for the watchdog of A11.
- **Where parts do not work, a file is read at once** and counts with its full size in the byte
  budget: when the listing has no ETag (nothing would show that two parts are of one version), and
  after the first answer without a `Content-Range`. Before Obsidian 1.12.3, which brought
  `appendBinary`, the parts of a file are joined in memory; it counts with its full size there too.
- **Equality probes** compare the remote parts with the local file, which is read at once, because
  Obsidian has no call to read a part of a file. Nothing they have read stays in memory.
- **A smaller byte budget in the mobile app**: 24 MiB instead of 64 MiB. On an iPad-like host, eight
  files of 40 to 100 MB took 8.7 s with it and 8.6 s with 32 MiB.
- **A damaged answer is asked for once more.** When a file or a part cannot be decrypted, it is
  fetched and decrypted once more before the run reports the error. The tag of the cipher finds any
  damage, so a damaged part never reaches the vault.
- **Fewer calls to the file system.** Folders are listed with their sizes and times in one call where
  the app offers that, and a folder that exists is not looked up again for every file in it.
- **The stored sync plan is compact JSON**; the export adds the white space.

Measured on that host with 4,250 files, web process only: 0.7.1 peaked at 541 MB and grew with every
file; now the peak is about 400 MB while the vault is listed, and downloading stays below 280 MB.
One PDF of 100 MB: a peak of 1,944 MB before and 600 MB now.

## A18. A large move can be approved
The mostly-missing abort of A5 could not be bypassed. A move of most files to other folders looks the
same as a half loaded vault, and the only way out was the reset, which brings the old files back and
lets old remote versions win over local edits. So:

- The plan and the result carry `missing`: the number of base records (A16 applies), and per side how
  many of them are gone and how many new files there are.
- A manual run may pass `approvedMissing`, the numbers the user was shown. A side then stops only when
  more files are missing than approved. Only a side that the dialog showed is approved. Automatic
  runs ignore the approval, and it is never stored.
- The dialog shows what the plan would delete and overwrite, so its button passes the guard override
  (S4.4) as well. With `approvedChanges`, the number of guarded changes that was shown, the override
  covers only these: what comes on top is judged by the guard as in any other run. The dialog of the
  guard passes this number too.
- A file that an ignore rule skips now counts as missing on both sides, as before (A5). The dialog
  names this cause.
- The empty-side abort (S3.3) stays without bypass.

## A19. A sync that the user can follow and stop
After a move of 14,000 files, a tablet sent one HEAD request per missing file before it asked the
question of A18, and once more after the answer. It showed no number meanwhile, an automatic run did
the same in silence, and a manual start only met "already running". So:

- **The question comes first.** The stops of A5 and S3.3 need only the listings. `judgeMissing()`
  evaluates them before the probes. When the run stops there, it does not confirm any absence (4.5):
  nothing is deleted. The equality probes still run, so that the dialog shows the right plan.
- **Many absences are confirmed with one listing.** With more than `BULK_ABSENCE_MIN = 200` keys to
  confirm in the bucket, `RemoteStore.findExisting()` lists the bucket a second time. A key that it
  finds stops the run with `remote_listing_inconsistent`, as a HEAD would. A cached or otherwise
  wrong answer could be wrong twice, so `ABSENCE_SAMPLE = 16` of the keys, spread over all of them,
  are still asked for with a HEAD request. A second listing that fails stops the run with
  `listing_failed` before any change. A store without `findExisting` gets a HEAD request per key.
  What is left: a file that two listings miss and the sample does not hit goes to the trash of the
  device. The next listing that shows it brings it back, because its base record is gone.
- **Steps.** `onStep` tells how many files the listings have found, and how many probes are done.
  Each step counts as progress for the watchdog (A11).
- **Stop.** After `signal` aborts, no operation starts. Those in progress finish, except a large
  download, which ends between two parts. A run that takes longer than `CANCEL_GRACE_MS = 10 s` for
  that is abandoned as in A11, so the lock is free. The result is `cancelled`. Folders that the run
  has emptied are still removed.
- **Sleep.** A tablet pauses the app when its screen goes off. When two looks of the watchdog are more
  than 2 minutes apart, that time does not count as time without progress.
- The result has `phaseMs`, the time per phase, and `abortDetail` of a stalled run names the phase and
  how far it was.

## A20. Settings files that are merged, and files that something else updates
Two devices each had a list of plugins in BRAT. On one of them a switch was changed, which writes the
whole settings file with a new date. The rule "the newer file wins" then replaced the longer list of
the other device, on both sides. Obsidian does the same with its list of enabled plugins. So:

- **Merge.** In row B5 of the bidirectional mode, `app.json`, `appearance.json`,
  `community-plugins.json`, `core-plugins.json`, `hotkeys.json` and the settings of BRAT
  (`plugins/obsidian42-brat/data.json`), all in the config folder, are merged (`merge.ts`). Objects
  merge key by key, lists of texts as sets, and lists of objects with a `repo` by that name. Every
  other list is one value. What only one side changed since the last sync is taken from that side.
  Where both changed one value, the side that wins the conflict decides (section 7). A value that one side
  removed and the other changed stays.
- **The last synced version.** The base record of these files holds their text. Records of older
  versions of the plugin have none; a real run adds it as long as the local file is unchanged.
  Without it, nothing counts as removed: a list becomes the union of both sides.
- **Order.** The merged file is written locally (A1; the old version goes to the trash) and then
  uploaded with the listed token (A2; the bucket's version goes to the trash too). When the upload
  does not happen, both sides are still changed, and the next run merges again. The plan has the
  action of the winner, the flag `merge` and the conflict rule `merged`. When one version is not
  JSON, that action runs as before.
- **One-way modes and rows N3 and N4** do not merge.
- **`updatedElsewhere`.** The run context can name files that something else keeps up to date on each
  device. The plugin names the program files of the plugins in BRAT's list. When such a file is on
  both sides, it is adopted without a look at the content. When it is new on one side, it is
  copied. When it is gone from one side, it is deleted on the other, also when it was changed there
  (rows B7 and B9 become B6 and B8). This holds in the bidirectional mode only (A21).
  A bucket can so hold an old version for a long time: a new device gets it first, and then BRAT
  updates it.
- **After a sync** the plugin adds what has changed on the disk to the list of enabled plugins and to
  the settings of BRAT that are in memory. Both read their files only when they start, and would
  otherwise write the old lists back with the next change. It changes nothing else in them, because a
  plugin that was turned on a moment ago is not on the disk yet. A plugin that came with the sync, or
  was turned on or off elsewhere, starts or stops with the next start of Obsidian.

## A21. In a one-way mode the source side is the master
On a new device, Obsidian writes its settings files before the first sync, and again at every start.
A pull took them as "changed on this device" (B2) and left them alone, and the files of the bucket
never arrived. "Which version wins" is a question for the bidirectional mode only. So:

- **Pull**: after a run, every file of the bucket that the skip rules let through is on the device
  with the content of the bucket. **Push**: the other way round. Dates, sizes, base records and the conflict action do not matter. The
  tables 6.3 and 6.4 show the rows. What changed: N4 in push, B2 and B6 in pull, B3 and B8 in push.
- **Equal content is adopted.** When only the target side changed (pull B2, push B3), the equality
  probe runs first, because Obsidian and many plugins write a settings file again without a change.
  Nothing is transferred then, nothing goes to the trash, and the guard does not count it.
- **Nothing is deleted** (M3, M4). A file that only the target has stays there: its skip reasons are
  `local_only_in_pull`, `remote_only_in_push` and `source_delete_not_propagated`.
- **The replaced version goes to the trash of the device** when it was not synced: the local file in
  pull (S6), a copy of the bucket's version in push (A2, now also for B3).
- **An interrupted pull is no deletion.** Between moving the old file aside and renaming the new one
  (A1, steps 3 and 4) the file is missing. When its version in the bucket is the one of the base record
  (B2), or does not count (A20, "presence"), the next bidirectional run would take that for a local
  deletion and delete the file in the bucket. So pull marks the base record just before step 3
  (`replacing`), and the new record after step 5 has no mark. A run ignores a marked record whose file
  is missing: the file is only in the bucket then (N2) and is downloaded. While the file is there, a
  marked record counts like any other.
- **`updatedElsewhere` (A20) does not apply.** The program files of the plugins in BRAT's list are
  copied like all others. If BRAT has a newer version than the source, it installs it again.
- **A target that lost its files is filled again.** The stops of A5 and S3.3 look at the source side
  only: an empty vault does not stop a pull, and an empty bucket does not stop a push.
- **The guard (S4) stays.** It counts overwritten files, also in one-way modes.

## Not adopted
- [5] A rolling multi-run deletion budget. Local deletions go to the trash, which Obsidian does not
  empty on its own, so a slow loss stays recoverable. Since version 0.8.0 Obsidian's `.trash` folder is
  also the default of the plugin.
