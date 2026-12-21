/**
 * Builds the S3 RemoteStore from the plugin settings: the S3 client configured by FakeFsS3
 * (Obsidian requestUrl handler, WHEN_REQUIRED checksums, no-cache header) and the cipher of
 * FakeFsEncrypt (DESIGN.md 12.1). Kept apart from s3Remote.ts because fsS3.ts needs Obsidian.
 */

import type { CipherMethodType, S3Config } from "../../baseTypes";
import { FakeFsEncrypt } from "../../fsEncrypt";
import { FakeFsS3 } from "../../fsS3";
import { S3RemoteStore } from "./s3Remote";

export const createS3RemoteStore = (
  s3Config: S3Config,
  password: string,
  encryptionMethod: CipherMethodType
): S3RemoteStore => {
  const s3 = new FakeFsS3(s3Config);
  const cipher = new FakeFsEncrypt(s3, password ?? "", encryptionMethod);
  return new S3RemoteStore(s3Config, password ?? "", encryptionMethod, {
    client: s3.s3Client,
    cipher,
  });
};
