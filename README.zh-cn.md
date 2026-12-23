# Remotely Save（仅支持 S3 的分支）

[English](./README.md) | 中文

这个 Obsidian 插件用你自己的 S3 兼容存储（Amazon S3、Backblaze B2、Cloudflare R2、MinIO 等）同步 vault。

本仓库源自 [Remotely Save](https://github.com/remotely-save/remotely-save) 0.5.25 版，但**不是它的后续版本**，而是一个理念不同的独立项目：

- 仅支持 S3 兼容存储。
- 完全免费，没有账号，也没有 PRO 功能。上游的 `pro/` 代码已全部移除。
- 同步引擎由我们从零编写，更加简单，设计文档见 [docs/engine](./docs/engine/)（英文）。
- 仅支持 RClone Crypt 加密格式，不再支持 OpenSSL 格式。
- 所有代码均以 Apache License 2.0 发布。

安装、设置和使用说明请阅读英文版 [README.md](./README.md)。

**这不是 Obsidian 提供的[官方同步服务](https://obsidian.md/sync)。使用此插件之前，请务必备份你的 vault。**
