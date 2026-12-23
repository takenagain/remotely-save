# Export and import settings

Export the S3 connection and the sync settings from one device, then import them on another device. This saves typing the S3 key and the encryption password on a phone.

**Warning: the link and the QR code contain your S3 key (the key ID and the secret access key) and your encryption password, in readable form.** They are not encrypted. Anyone who has the link or the QR code can read them, and can read and change your synced notes. Treat them like a password:

- Never share or publish them.
- Do not keep screenshots of the QR code.
- Clear the clipboard after you copy the link, and delete any other copy after use.

## What is copied

Copied:

- S3 connection: Endpoint, Region, Bucket name, S3 key, remote path prefix, S3 URL style, and S3 reverse proxy URL without signing.
- Encryption password and encryption method.
- Sync mode, auto run, run on startup, and sync on save.
- The status bar setting shown on desktop.
- Conflicts and safety: conflict action, mass-change guard, deletion destination, and concurrency.
- What to sync: the large file limit, ignore paths, hidden folders to sync, and the config folder setting.

Not copied: every other setting stays on the device, for example debug options and the mobile status bar setting.

A setting that has its default value is not in the link. The receiving device sets such a setting back to its default. So after an import, the copied settings match the exporting device.

## Export

1. Open the settings of Remotely Save. Click the **Export or import settings** icon (an arrow pointing out of a box) in the title row at the top.
2. In the **Export** part, click **Show QR code** to show the QR code. Or click **Copy link** to copy the link to the clipboard.

If a secret cannot be read from the keychain, the export stops and shows a notice. Nothing is exported in that case.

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

Click **Import** to apply the settings, or **Go Back** to cancel. After the import, Remotely Save shows a notice that the settings are imported.

If this device already has notes, the first sync compares them with the bucket:

- Files that are the same are left alone.
- Where a file differs, the bucket's version is kept, and this device's version goes to the trash. In **Push** mode such a file is skipped.
- Files that are only on this device are uploaded. In **Pull** mode nothing is uploaded.

## Where the key and the password are stored

The imported S3 key and encryption password are stored in the keychain of the receiving device (Obsidian's keychain). If that keychain is not available, they stay in the plugin's data file on that device.

An import never overwrites a secret that is already in that keychain. If the name is taken by another value, the imported secret gets a new name, for example `remotely-save-s3-2`, and the plugin uses that one.

If the link has no S3 key, because none was set on the exporting device, the receiving device keeps its own.

## Errors

- "This is not a Remotely Save settings link.": the link was not made by this plugin.
- "This settings link is damaged and cannot be read. Export it again.": copy or scan the link again, or export it again.
- "Paste a settings link first.": the field is empty.
