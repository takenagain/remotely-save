# Encryption

Remotely Save supports one end to end encryption format: the [RClone Crypt](./rclone.md) format, with base64 file names.

The OpenSSL enc format of the original plugin was removed in version 0.7.0. A bucket that still holds OpenSSL-encrypted files stops the sync with `decrypt_failed` before anything is changed.
