# Export and import settings

Export the S3 connection and the sync settings from one device, then import them on another device, with a QR code or a link.

**The S3 key and the encryption password are never exported.** Enter them on every device. The link and the QR code do show the endpoint, the name of the bucket and of the vault, and the paths in your settings, so do not publish them.

## What is copied

Copied:

- S3 connection: endpoint, region, bucket name, remote path prefix, S3 URL style, and S3 reverse proxy URL without signing.
- Sync mode.
- Automatic sync: schedule, run on startup, and sync on save.
- The status bar setting shown on desktop. It takes effect the next time Obsidian starts.
- Conflicts and safety: conflict action, mass-change guard, deletion destination, and concurrency.
- What to sync: the large file limit, ignore paths, hidden folders to sync, and the config folder setting.
- That the vault is encrypted, if it is, but not the password. An import never turns encryption off on a device that has a password.

Not copied: the S3 key, the encryption password, and settings that belong to the device, for example debug options and the mobile status bar setting.

The export takes the settings as they are on the screen, also changes that you have not saved yet.

To keep the link short, a setting that has the default value of version 0.7 is not in it. The receiving device sets such a setting to that value. So after an import, the copied settings match the exporting device.

## Export

1. Open the settings of Remotely Save. Click the **Export or import settings** icon (an arrow pointing out of a box) in the title row at the top.
2. In the **Export** part, click **Show QR code**. The same button hides the code again. Or click **Copy link** to copy the link to the clipboard.

## Import on another device

Use one of these two ways.

Scan the QR code:

1. On the other device, scan the QR code with the camera app, or with any app that reads QR codes.
2. Follow the prompt to open Obsidian. Remotely Save shows the import dialog.

Paste the link:

1. On the first device, click **Copy link**.
2. On the other device, open the settings of Remotely Save and click the **Export or import settings** icon in the title row at the top.
3. Paste the link into the field under **Import**, then click **Import**. Or click **Import from clipboard**.

## Review and confirm

Before anything changes, the import dialog "Import settings?" shows:

- The name of the vault the link was exported from.
- A warning if this vault has a different name. Import only if you meant to copy the settings to this vault.
- The settings that will change. If nothing changes, the **Import** button is disabled.
- The secrets that this device still needs.

Click **Import** to apply and save the settings, or **Go Back** to cancel. Changes to other settings that you have not saved yet stay on the screen.

## Add the secrets on the new device

An import never changes the S3 key and the encryption password that a device already has. On a new device, add them in the settings of Remotely Save before the first sync:

1. **S3 key**: click **Add S3 key…** and enter the key ID and the secret access key. The key of the first device works, or create another one for this device at your storage provider.
2. **Encryption password**, if the vault is encrypted: create a secret in Obsidian's keychain with the same password as on the first device. If you give it another name than the one the settings ask for, link that secret in the settings and click **Save changes**. If the device already has a secret with that name, from an earlier use, the settings use it: check that it holds the same password.
3. Click the **Check connectivity** icon at the top of the settings.

If the exporting device has a password, the new device does not sync until it has one too. So it cannot upload files that are not encrypted by mistake.

## The first sync

If the device already has notes, the first sync compares them with the bucket:

- Files that are the same are left alone.
- Where a file differs, the bucket's version is kept, and this device's version goes to the trash. In **Push** mode this device's version replaces the bucket's.
- Files that are only on this device are uploaded. In **Pull** mode nothing is uploaded.

## Links from older versions

Links and QR codes made by version 0.7.0 or older contain the S3 key and the encryption password in readable form. They can still be imported, but the secrets in them are ignored. Delete old links and screenshots of old QR codes.

Older versions cannot read the new links: they say "This is not a Remotely Save settings link." Update the plugin on that device first.

## Errors

- "This is not a Remotely Save settings link.": the link was not made by this plugin, or this device has an older version of it than the one that made the link.
- "This settings link is damaged and cannot be read. Export it again.": copy or scan the link again, or export it again.
- "Paste a settings link first.": the field is empty.
