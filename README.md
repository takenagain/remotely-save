# Remotely Save (S3-only fork)

An Obsidian plugin that syncs a vault with your own S3-compatible storage: Amazon S3, Backblaze B2,
Cloudflare R2, MinIO and others. It can encrypt everything before it leaves your device, and it is
free, with no accounts and no paid features.

**This is NOT the [official sync service](https://obsidian.md/sync) provided by Obsidian.**
**Always back up your vault before using this plugin.**

## A different project, not a continuation

This repository started as a copy of
[Remotely Save](https://github.com/remotely-save/remotely-save) by fyears and contributors, at
version 0.5.25. It is not the next version of that plugin, and it is not affiliated with it or
endorsed by its authors. It follows a different philosophy:

| | Upstream Remotely Save | This fork |
| --- | --- | --- |
| Goal | Connect to many storage services | Do one thing: sync with S3-compatible storage |
| Price | Free version and paid PRO features | Everything is free |
| Accounts | Account sign-in for PRO | None. The plugin talks to your storage and to nothing else |
| Source | `src/` is Apache 2.0, `pro/` is source-available only (PolyForm Strict) | Everything is Apache 2.0 |
| Sync engine | Part of `pro/` | Our own, written from scratch |
| Secrets | In the plugin's settings file | In Obsidian's keychain |
| Encryption | RClone Crypt or OpenSSL | RClone Crypt only |

### The PRO code is gone

Upstream keeps part of its code, including the sync engine, in a folder named `pro/`. That code can
be read, but its license does not allow changing it or passing it on. We removed that folder and
everything that depended on it: the account sign-in, the paid features, and the storage services
other than S3.

### Our own sync engine

A sync plugin without its engine does not sync, so we wrote a new one from scratch. We first wrote
down the [requirements](./docs/engine/REQUIREMENTS.md), then the
[design](./docs/engine/DESIGN.md) with its [amendments](./docs/engine/AMENDMENTS-1.md), then the
code in [`src/sync`](./src/sync/), without looking at the engine it replaces. The design document
lists the sources that were used.

It is simpler on purpose: three modes, one table that decides what happens to a file, one history
per device, and a few checks that stop a sync before it can do damage. It is released under the same
Apache License 2.0 as the open source part of upstream.

### Which one should you use?

Use [upstream](https://github.com/remotely-save/remotely-save) if you need Dropbox, OneDrive, Google
Drive, WebDAV or another service, or automatic merging of notes that
changed on both sides. Use this fork if you have S3
storage and want something small that you can read, change and share without restrictions.

Both plugins have the id `remotely-save`, so a vault can only have one of them installed.

## Installation

You need Obsidian 1.11.4 or newer, on every device.

- **With [BRAT](https://github.com/TfTHacker/obsidian42-brat)**: add the beta plugin
  `takenagain/remotely-save`.
- **By hand**: download `main.js`, `manifest.json` and `styles.css` from the
  [latest release](https://github.com/takenagain/remotely-save/releases/latest) into
  `.obsidian/plugins/remotely-save/` in your vault, then enable the plugin.

**Coming from upstream?** Do a last sync on every device with the old version first. A bucket that
is encrypted with RClone Crypt is used as it is: files that are already in it are not uploaded again.
A bucket that is not encrypted, or that was encrypted with the old OpenSSL method, is refused, and
nothing in it is changed. In that case, choose a new remote path prefix and sync again from a device
that has all your files.

## Set-up

1. Create a bucket and a key for it: [Backblaze B2](./docs/remote_services/s3_backblaze_b2/README.md),
   [Cloudflare R2](./docs/remote_services/s3_cloudflare_r2/README.md),
   [MinIO](./docs/remote_services/s3_minio/README.md),
   [Storj](./docs/remote_services/s3_storj_io/README.md), or a
   [policy and user](./docs/remote_services/s3_general/s3_user_policy.md) on Amazon S3.
2. In the plugin settings, enter the endpoint and the bucket name. The region is filled in when the
   endpoint contains it (`s3.eu-central-003.backblazeb2.com` gives `eu-central-003`). You can change
   it.
3. Click **Add S3 key…** and enter the key ID and the secret access key. They are kept together as
   one secret in Obsidian's keychain.
4. Optional, but do it before the first sync: set an **Encryption password**. Nobody can recover it
   for you.
5. Click the **Check connectivity** icon (a plug) at the top of the settings. It checks what is on the
   screen, also before you save it.
6. Click **Save changes** at the top of the settings.
7. Sync with the ribbon icon or the command "start sync".

To keep several vaults in one bucket, give each one its own **Remote path prefix**, for example
`vault/`.

To set up another device, use the **Export or import settings** icon next to the connectivity check.
It copies the settings with a link or a QR code, but never the S3 key and the encryption password:
enter those on every device. See [Export and import settings](./docs/import_export_some_settings.md).

If the other device already has files or an Obsidian set-up that you do not need, set **Sync mode** to
**Pull** there before the first sync: the bucket's version then replaces everything that differs,
Obsidian's settings included. Set it to **Bidirectional** when the sync has finished.

The settings are edited first and applied together: **Save changes** appears at the top as soon as
something is different, and nothing in use changes before you click it. If you leave the settings
without saving, the plugin asks what to do with the changes. Three things work at once: **Save** in
the dialog of the S3 key, which stores the key in the keychain; the import of a settings link; and the
buttons under **Debug tools** and in the red **Danger zone**, which delete or reset something.

To read what a setting does, hover over the "?" next to it, or tap it. The list **Ignore paths
(regex)** checks each pattern while you type, and shows how many files on this device it covers and
which ones.

## What the sync engine does

- **Modes**: bidirectional, pull and push. In **pull**, the bucket is the master: at every sync, each
  file that differs is replaced by the bucket's version, also when this device's version is newer. In
  **push**, this device is the master, in the same way. That includes the config folder, if it is
  synced, and the plugins in it. A version that is replaced before it was ever synced goes to this
  device's trash. Pull and push never delete anything: a file that is only on the other side stays
  there. The rules below about conflicts, merging and BRAT are for the bidirectional mode.
- **History per device and per remote**: each device remembers, for each file, what it last
  synced with this exact bucket, prefix and encryption. Changing any of these, or resetting the
  sync history, makes the next sync a *first sync*. A new S3 key does not.
- **First sync never deletes.** Files that are equal on both sides are adopted without any
  transfer. Where a file differs and has no history, the bucket's version is kept and this
  device's version goes to the trash. In push mode it is the other way round.
- **Conflicts** (both sides changed): the newer file wins (or the larger one, if configured); the
  losing local version goes to the trash, and a losing bucket version is copied to the local
  trash before it is overwritten.
- **Settings of Obsidian and BRAT are merged** when two devices changed them: `app.json`,
  `appearance.json`, `core-plugins.json`, `community-plugins.json`, `hotkeys.json` and the settings
  of BRAT. A plugin that you add on one device stays, although you changed a switch on another.
  BRAT works with the new list at once when it is running. Plugins that came with the sync, or were
  turned on or off elsewhere, start or stop with the next start of Obsidian.
- **Plugins from BRAT are updated by BRAT**, not by the sync. The sync copies the program files of a
  plugin in BRAT's list to a device that does not have them yet, and removes them with the plugin,
  but it never replaces one version by another. The settings of these plugins sync as usual. This
  needs a repository with the same name as the plugin's folder. For automatic updates, turn on
  "Auto-update plugins at startup" in BRAT. To remove such a plugin, delete it from BRAT's list too:
  BRAT installs a listed plugin again when its files are missing.
- **Safety stops**: a mass-change guard (default 10%) stops a sync that would overwrite or delete
  too many files; a manual sync then offers to run once anyway. A sync also stops when most of the
  files it synced before are gone from one side. That can be a wrong vault or bucket, or a large
  move; a manual sync shows the numbers and lets you approve it once. Without override, a sync stops
  when one side looks empty although it synced before (pull may fill an empty vault again, and push an
  empty bucket), and when an entry in **Ignore paths (regex)**
  is not a valid regular expression.
- **Deletions** on this device go to Obsidian's `.trash` folder, or to the system trash if you choose
  that.
- **Encryption**: the RClone Crypt format. An unencrypted marker object next to the prefix (for
  prefix `vault/` the object `vault.remotely-save.json`) records that the remote is encrypted and
  how, so a wrong or missing password stops the sync instead of corrupting the bucket.
- **Never synced**: this plugin's own folder (settings, device id, code), workspace files,
  `.git`, `node_modules` and system files such as `.DS_Store`. The config folder is synced unless you
  turn it off. All other files and folders with a name that starts with a dot are only synced if they
  are in the list **Hidden folders to sync**. On a new device it contains `.smart-env`, the index of
  Smart Connections, without its large `multi` folder.
- **Automatic syncs**: once after start-up (on by default, 10 seconds after it), every few minutes, and
  after saving a file (both off by default). Change them under **Advanced**, **Automatic sync**. They
  only run while Obsidian is open, and not before the S3 connection is set up. They report problems in
  the status bar, and with a notice when a sync has to wait for your decision.
- **New defaults do not change your settings.** The defaults for the config folder, the trash, the
  start-up sync, the ignored paths and the hidden folders changed with version 0.8.0. A device that was
  set up with an older version keeps what it had.
- **Dry run**: "start sync (dry run only)" plans without changing anything. Export the plan with the
  "export sync plans" commands. On a phone or tablet, the export opens the share sheet.
- **Progress**: the status bar shows how far a sync is. Start a sync while one is running, or click
  the status bar, to see the details and to stop it.

## Limitations

- **Cloud storage costs money.** Listing, uploads, downloads and storage may all be billed.
- **Your secrets are as safe as your device.** The S3 key and the password are kept in Obsidian's
  keychain, not in the plugin's settings file, and they are never synced or exported. Other
  installed plugins can read that keychain, so only install plugins that you trust.
- **Large uploads from mobile.** Downloads of any size come in parts (with Obsidian 1.12.3 or
  newer), but a file is held in memory as a whole while it is uploaded. Set "Skip large files" on
  phones and tablets if you add files of a hundred megabytes or more there.

## License

Everything in this repository is released under the
[Apache License, version 2.0](./src/LICENSE): you may use, change and share it, also commercially,
under the terms of that license.

Remotely Save is copyright its upstream authors, whose work this fork builds on. The changes and the
new sync engine are copyright the authors of this fork.
