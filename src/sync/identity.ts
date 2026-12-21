/**
 * Remote identity (DESIGN.md section 3.4). Pure.
 */

import { IDENTITY_HASH_DOMAIN, MARKER_SUFFIX } from "./constants";
import type {
  CanonicalIdentityFn,
  EncryptionMode,
  Hasher,
  RemoteIdentity,
} from "./types";

const canonicalEndpoint = (raw: string): string => {
  let x = raw.trim();
  if (!/^https?:\/\//i.test(x)) {
    x = `https://${x}`;
  }
  x = x.toLowerCase();
  while (x.endsWith("/")) {
    x = x.slice(0, -1);
  }
  return x;
};

/**
 * Same result as `simpleTransRemotePrefix` in fsS3.ts: "" or "a/b/", without a leading "/" and
 * with exactly one trailing "/". "." segments and empty segments are dropped, ".." pops.
 */
export const canonicalPrefix = (raw: string): string => {
  const segs: string[] = [];
  for (const seg of (raw ?? "").trim().split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      segs.pop();
      continue;
    }
    segs.push(seg);
  }
  return segs.length === 0 ? "" : `${segs.join("/")}/`;
};

const canonicalEncryption = (
  password: string,
  method: string
): EncryptionMode => {
  if ((password ?? "") === "") {
    return "none";
  }
  if (method === "rclone-base64" || method === "openssl-base64") {
    return method;
  }
  throw new Error(
    `a password is set but the encryption method "${method}" is unknown`
  );
};

/**
 * Throws when a password is set with an unknown encryption method (the engine maps this to
 * abort reason "config_invalid").
 */
export const canonicalIdentity: CanonicalIdentityFn = (raw) => ({
  kind: "s3",
  endpoint: canonicalEndpoint(raw.endpoint ?? ""),
  bucket: (raw.bucket ?? "").trim(),
  prefix: canonicalPrefix(raw.prefix ?? ""),
  encryption: canonicalEncryption(raw.password, raw.encryptionMethod),
});

/**
 * The string whose SHA-256 is the identity hash. The marker check (AMENDMENTS-1 A3) is appended
 * when present.
 */
export const identityHashInput = (id: RemoteIdentity): string => {
  const base = `${IDENTITY_HASH_DOMAIN}\n${id.endpoint}\n${id.bucket}\n${id.prefix}\n${id.encryption}`;
  return id.check === undefined ? base : `${base}\n${id.check}`;
};

/** A3: key of the encryption marker, a sibling of the prefix ("vault/" gives "vault.remotely-save.json"). */
export const markerKey = (prefix: string): string =>
  prefix === "" ? MARKER_SUFFIX : `${prefix.slice(0, -1)}${MARKER_SUFFIX}`;

export const identityHash = (
  id: RemoteIdentity,
  hasher: Hasher
): Promise<string> => hasher.sha256Hex(identityHashInput(id));
