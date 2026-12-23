# RClone Crypt format

The encryption is compatible with RClone Crypt with **base64** name encryption format.

It's developed based on another js project by the same author of Remotely Save: [`@fyears/rclone-crypt`](https://github.com/fyears/rclone-crypt), which is NOT an official library from RClone, and is NOT affiliated with RClone.

Reasonable tests are also ported from official RClone code, to ensure the compatibility and correctness of the encryption.

## Warning

**ALWAYS BACKUP YOUR VAULT MANUALLY!!!**

## Interoperability with official RClone

Please pay attention that the plugin uses **base64** for encrypted file names, while official RClone uses **base32** by default. The intention is purely to support longer file names.

You can create the RClone configuration with `rclone config`. You need two remotes: one for your bucket, and one of the type `crypt` on top of it.

A working config file looks like this:

```ini
[mybucket]
type = s3
provider = Other
access_key_id = <the key ID>
secret_access_key = <the secret access key>
region = <"Region" in the settings of Remotely Save>
endpoint = <"Endpoint" in the settings of Remotely Save>

[myvault]
type = crypt
remote = mybucket:<"Bucket name">/<"Remote path prefix">
password = <the encryption password, obscured by rclone>
filename_encoding = base64
```

- Do not forget `filename_encoding = base64`. Without it, RClone cannot read the file names.
- `rclone config` obscures the password for you. If you edit the file by hand, put the output of `rclone obscure` there.
- Leave `password2` (the salt) out: the plugin does not use one.
- If your storage service is in RClone's list of S3 providers, use its name instead of `Other`.

You can use the `mount` command to see the files in your file explorer. On Windows, this mounts the vault to the drive `X:`:

```bash
rclone mount myvault: X: --network-mode --vfs-cache-mode writes
```

Next to the prefix there is one file that is not encrypted: for the prefix `vault/` it is `vault.remotely-save.json`. It belongs to the plugin, and RClone does not need it. Do not delete it.
