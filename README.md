# Remotely Save (S3-only fork)

This is a personal fork of [Remotely Save](https://github.com/remotely-save/remotely-save), the
unofficial sync plugin for Obsidian by fyears and contributors. The upstream project is released
under the Apache License 2.0; this fork keeps that licence and the upstream attribution (see
[License](#license)).

How this fork differs from upstream:

- **S3 only.** Amazon S3 and S3-compatible storage (Backblaze B2, Cloudflare R2, MinIO, ...). The
  other remote services are removed.
- **No PRO features and no accounts.** The source-available `pro/` part of upstream is removed,
  with its features (smart conflict merging, extra services) and its account sign-in.
- **Its own sync engine.** A clean-room, three-way sync engine written from the requirements and
  design in [docs/engine](./docs/engine/). It does not use upstream's sync algorithm or its
  history records.

**This is NOT the [official sync service](https://obsidian.md/sync) provided by Obsidian.**
**Always back up your vault before using this plugin.**

## What the sync engine does

- **Modes**: bidirectional, pull (bucket to device) and push (device to bucket). Pull and push
  never delete anything.
- **History per device and per remote**: each device remembers, for each file, what it last
  synced with this exact bucket, prefix and encryption. Changing any of these, or resetting the
  sync history, makes the next sync a *first sync*.
- **First sync never deletes.** Files that are equal on both sides are adopted without any
  transfer. Where a file differs and has no history, the bucket's version is kept and this
  device's version goes to the trash.
- **Conflicts** (both sides changed): the newer file wins (or the larger one, if configured); the
  losing local version goes to the trash, and a losing bucket version is copied to the local
  trash before it is overwritten.
- **Safety stops**: a mass-change guard (default 10%) stops a sync that would overwrite or delete
  too many files; a manual sync then offers to run once anyway. A sync also stops, without
  override, when one side looks empty or mostly missing although it synced before.
- **Deletions** on this device go to the system trash or Obsidian's `.trash` folder, as set.
- **Encryption**: RClone Crypt format only. An unencrypted marker object next to the prefix (for
  prefix `vault/` the object `vault.remotely-save.json`) records the encryption, so a wrong or
  missing password stops the sync instead of corrupting the bucket. The legacy OpenSSL format is
  not supported.
- **Never synced**: this plugin's own folder (settings, device id, code), workspace files,
  `.git`, `node_modules`, OS junk and, unless enabled, the config folder.

## Usage

- Tutorials: [Backblaze B2](./docs/remote_services/s3_backblaze_b2/README.md),
  [Cloudflare R2](./docs/remote_services/s3_cloudflare_r2/README.md),
  [MinIO](./docs/remote_services/s3_minio/README.md). For AWS S3, create a
  [policy and user](./docs/remote_services/s3_general/s3_user_policy.md).
- Enter the endpoint, region, bucket, access key ID and secret access key in the plugin settings.
  Set a remote prefix (for example `vault/`) to keep several vaults in one bucket.
- Optionally set a password for end-to-end encryption, before the first sync.
- Sync with the ribbon icon or the "start sync" command. "start sync (dry run only)" plans
  without changing anything; export the plan with the "export sync plans" commands.
- Automatic syncs: every N minutes, once after start-up, and after saving a file. They only run
  while Obsidian is open, and they report problems in the status bar only.
- "reset sync history" forgets this device's history; the next sync is a first sync.

## Limitations

- **Cloud storage costs money.** Listing, uploads, downloads and storage may all be billed.
- **Protect `data.json`.** It holds your S3 keys and password. Do not share it or commit it.
- **Large files on mobile.** Whole files are held in memory; set "skip large files" on phones and
  tablets if your vault has files of a hundred megabytes or more.

## Settings links

Settings (except device-only ones) can be copied to another device with a link or QR code. See
[here](./docs/import_export_some_settings.md).

## License

The code is released under the Apache License, version 2.0. See [LICENSE](./LICENSE) and
[src/LICENSE](./src/LICENSE). Remotely Save is copyright its upstream authors; the changes in this
fork are released under the same licence.
