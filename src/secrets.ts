/**
 * The plugin's secrets in Obsidian's keychain (`app.secretStorage`, Obsidian
 * 1.11.4 and later):
 * - the S3 key: ONE secret that holds the key ID and the secret access key,
 *   which only work together;
 * - the vault encryption password: one plain value.
 *
 * The settings hold the NAME of each secret; the value lives in the keychain
 * and is read when it is needed (sync, connectivity check, export).
 *
 * Plaintext values in the settings come from versions before the keychain was
 * used and from imported settings links. They are moved into the keychain as
 * soon as possible (migrateSecrets()).
 *
 * Pure module: no Obsidian imports, the keychain is passed in.
 */

import cloneDeep from "lodash/cloneDeep";
import type { RemotelySavePluginSettings } from "./baseTypes";

/** What this plugin uses of Obsidian's SecretStorage. */
export interface SecretStore {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
  listSecrets(): string[];
  /** Not in the public API (seen in Obsidian 1.16): reads without recording an access. */
  peekSecret?(id: string): string | null;
  /** Not in the public API (seen in Obsidian 1.16). */
  deleteSecret?(id: string): boolean;
}

/** Obsidian's keychain, or undefined on versions without one (before 1.11.4). */
export const getSecretStore = (
  app: { secretStorage?: unknown } | null | undefined
): SecretStore | undefined => {
  const s = app?.secretStorage as Partial<SecretStore> | null | undefined;
  if (
    s === undefined ||
    s === null ||
    typeof s.getSecret !== "function" ||
    typeof s.setSecret !== "function" ||
    typeof s.listSecrets !== "function"
  ) {
    return undefined;
  }
  return s as SecretStore;
};

export type SecretField = "s3Key" | "password";

/** In the order they are migrated. */
export const SECRET_FIELDS: readonly SecretField[] = ["s3Key", "password"];

/** Name each secret gets when it is first put into the keychain. */
export const DEFAULT_SECRET_NAMES: Record<SecretField, string> = {
  s3Key: "remotely-save-s3",
  password: "remotely-save-vault-password",
};

/**
 * Names version 0.6.x gave to the two secrets it kept the S3 key in: the key
 * ID and the secret access key.
 */
export const LEGACY_S3_SECRET_NAMES = [
  "remotely-save-s3-access-key-id",
  "remotely-save-s3-secret-access-key",
] as const;

////////////////////////////////////////////////////////////////////////////////
// The S3 key as one secret
////////////////////////////////////////////////////////////////////////////////

export interface S3Key {
  accessKeyId: string;
  secretAccessKey: string;
}

const isCompleteS3Key = (key: S3Key) =>
  key.accessKeyId !== "" && key.secretAccessKey !== "";

/** The text kept in the keychain. `type` tells an S3 key from any other secret. */
export const encodeS3Key = (key: S3Key): string =>
  JSON.stringify({
    type: "s3",
    accessKeyId: key.accessKeyId,
    secretAccessKey: key.secretAccessKey,
  });

/** The S3 key in a secret's text, or undefined when the text is something else. */
export const decodeS3Key = (
  text: string | null | undefined
): S3Key | undefined => {
  if (typeof text !== "string" || !text.startsWith("{")) {
    return undefined;
  }
  let x: any;
  try {
    x = JSON.parse(text);
  } catch (e) {
    return undefined;
  }
  if (
    x?.type !== "s3" ||
    typeof x.accessKeyId !== "string" ||
    typeof x.secretAccessKey !== "string"
  ) {
    return undefined;
  }
  const key: S3Key = {
    accessKeyId: x.accessKeyId,
    secretAccessKey: x.secretAccessKey,
  };
  return isCompleteS3Key(key) ? key : undefined;
};

/** Enough of a key ID to recognise it: "0051…0001". */
export const maskKeyId = (keyId: string): string =>
  keyId.length > 12
    ? `${keyId.slice(0, 4)}…${keyId.slice(-4)}`
    : keyId === ""
      ? ""
      : `${keyId.slice(0, 2)}…`;

////////////////////////////////////////////////////////////////////////////////
// Names in the keychain
////////////////////////////////////////////////////////////////////////////////

/** The rule of Obsidian's keychain for a secret's name. */
export const isValidSecretName = (name: string): boolean =>
  /^[a-z0-9-]{1,64}$/.test(name);

/** Reads a secret without recording an access where the keychain can do that. */
const peek = (store: SecretStore, name: string): string | null =>
  (typeof store.peekSecret === "function"
    ? store.peekSecret(name)
    : store.getSecret(name)) ?? null;

/** Every name the keychain knows, or an empty list if it cannot list them. */
const listedNames = (store: SecretStore): Set<string> => {
  try {
    const names = store.listSecrets();
    return new Set(Array.isArray(names) ? names : []);
  } catch (e) {
    return new Set();
  }
};

const MAX_SUFFIX = 100;

/**
 * Where to keep `value`: `base` if it is free or already holds this value,
 * else the first of `base-2`, `base-3`, ... that is. An existing secret with
 * another value is never overwritten.
 */
export const chooseSecretName = (
  store: SecretStore,
  base: string,
  value: string | undefined
): { name: string; exists: boolean } => {
  const listed = listedNames(store);
  for (let i = 1; i <= MAX_SUFFIX; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const current = peek(store, name);
    if (value !== undefined && current === value) {
      return { name, exists: true };
    }
    if (current === null && !listed.has(name)) {
      return { name, exists: false };
    }
  }
  throw new Error(`no free secret name for ${base}`);
};

/** The first of `base`, `base-2`, `base-3`, ... that is not taken. */
export const freeSecretName = (store: SecretStore, base: string): string =>
  chooseSecretName(store, base, undefined).name;

/**
 * The S3 keys in the keychain, by name. Every secret has to be looked at to
 * recognise them; nothing of the others is kept.
 */
export const listS3Keys = (
  store: SecretStore
): { name: string; accessKeyId: string }[] =>
  [...listedNames(store)].sort().flatMap((name) => {
    const key = decodeS3Key(peek(store, name));
    return key === undefined ? [] : [{ name, accessKeyId: key.accessKeyId }];
  });

/** Write a value under a name, then read it back. Throws when the read-back differs. */
const writeAndVerify = (store: SecretStore, name: string, value: string) => {
  store.setSecret(name, value);
  if (peek(store, name) !== value) {
    throw new Error(`secret ${name} did not read back as written`);
  }
};

/** Store an S3 key under a name, replacing what the name holds. Throws when it cannot be stored. */
export const writeS3Key = (store: SecretStore, name: string, key: S3Key) =>
  writeAndVerify(store, name, encodeS3Key(key));

////////////////////////////////////////////////////////////////////////////////
// Secrets named in the settings
////////////////////////////////////////////////////////////////////////////////

/** Keychain name of a secret in the settings ("" when none is chosen). */
export const getSecretName = (
  s: RemotelySavePluginSettings,
  field: SecretField
): string =>
  (field === "s3Key" ? s.s3.s3KeySecretName : s.passwordSecretName) ?? "";

const dropLegacyS3Names = (s: RemotelySavePluginSettings) => {
  // deleted, not emptied: the names must not stay in data.json
  delete s.s3.s3AccessKeyIDSecretName;
  delete s.s3.s3SecretAccessKeySecretName;
};

const hasLegacyS3Names = (s: RemotelySavePluginSettings) =>
  s.s3.s3AccessKeyIDSecretName !== undefined ||
  s.s3.s3SecretAccessKeySecretName !== undefined;

/** Name the secret to use ("" for none), and drop any older form of the same value. */
export const linkSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  name: string
) => {
  if (field === "s3Key") {
    s.s3.s3KeySecretName = name;
    s.s3.s3AccessKeyID = "";
    s.s3.s3SecretAccessKey = "";
    dropLegacyS3Names(s);
  } else {
    s.passwordSecretName = name;
    s.password = "";
  }
};

/** Whether the vault is encrypted: a password, or a keychain secret holding one, is set. */
export const hasEncryptionPassword = (s: RemotelySavePluginSettings) =>
  getSecretName(s, "password") !== "" || (s.password ?? "") !== "";

export type SecretResolutionReason =
  | "missing"
  | "empty"
  | "no_store"
  | "not_s3_key"
  | "unset";

const RESOLUTION_MESSAGES: Record<
  SecretResolutionReason,
  (name: string) => string
> = {
  missing: (name) => `secret ${name} not found in Obsidian's keychain`,
  empty: (name) => `secret ${name} in Obsidian's keychain is empty`,
  no_store: (name) =>
    `secret ${name} is set, but this Obsidian version has no keychain (needs 1.11.4 or later)`,
  not_s3_key: (name) =>
    `secret ${name} in Obsidian's keychain does not hold an S3 key`,
  unset: () => "no S3 key is set",
};

/**
 * A secret named in the settings cannot be read. Never replaced by an empty
 * value: an empty password against an encrypted remote must not reach the
 * sync engine. The message never contains a value.
 */
export class SecretResolutionError extends Error {
  readonly field: SecretField;
  readonly secretName: string;
  readonly reason: SecretResolutionReason;
  constructor(
    field: SecretField,
    secretName: string,
    reason: SecretResolutionReason
  ) {
    super(RESOLUTION_MESSAGES[reason](secretName));
    this.name = "SecretResolutionError";
    this.field = field;
    this.secretName = secretName;
    this.reason = reason;
  }
}

/** The value of the secret the settings name for `field`; there must be a name. */
const readNamedSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  store: SecretStore | undefined
): string => {
  const name = getSecretName(s, field);
  if (store === undefined) {
    throw new SecretResolutionError(field, name, "no_store");
  }
  const value = store.getSecret(name);
  if (value === null || value === undefined) {
    throw new SecretResolutionError(field, name, "missing");
  }
  if (value === "") {
    throw new SecretResolutionError(field, name, "empty");
  }
  return value;
};

/** The encryption password; "" when none is set. */
export const resolvePassword = (
  s: RemotelySavePluginSettings,
  store: SecretStore | undefined
): string =>
  getSecretName(s, "password") === ""
    ? s.password ?? ""
    : readNamedSecret(s, "password", store);

/**
 * The key ID and the secret access key while the settings name no S3 key yet:
 * plaintext values, else the two secrets of version 0.6.x. Either can be "".
 */
const looseS3Key = (
  s: RemotelySavePluginSettings,
  store: SecretStore | undefined
): S3Key => {
  const half = (plain: string | undefined, name: string | undefined) =>
    plain || (name && store !== undefined ? peek(store, name) : "") || "";
  return {
    accessKeyId: half(s.s3.s3AccessKeyID, s.s3.s3AccessKeyIDSecretName),
    secretAccessKey: half(
      s.s3.s3SecretAccessKey,
      s.s3.s3SecretAccessKeySecretName
    ),
  };
};

/** The S3 key; its parts can be "" only when the settings name no secret for it. */
export const resolveS3Key = (
  s: RemotelySavePluginSettings,
  store: SecretStore | undefined
): S3Key => {
  const name = getSecretName(s, "s3Key");
  if (name === "") {
    return looseS3Key(s, store);
  }
  const key = decodeS3Key(readNamedSecret(s, "s3Key", store));
  if (key === undefined) {
    throw new SecretResolutionError("s3Key", name, "not_s3_key");
  }
  return key;
};

/** Throws ("unset") when no S3 key was ever set, for a message the user can act on. */
export const assertS3KeySet = (
  s: RemotelySavePluginSettings,
  store: SecretStore | undefined
) => {
  if (
    getSecretName(s, "s3Key") === "" &&
    !isCompleteS3Key(looseS3Key(s, store))
  ) {
    throw new SecretResolutionError("s3Key", "", "unset");
  }
};

/**
 * A copy of the settings with every secret value filled in (names kept), for
 * the S3 client, the sync engine and the export link. Throws
 * SecretResolutionError when a named secret cannot be read, unless
 * `onMissing` is "empty" (only for comparisons, never for a sync).
 */
export const withResolvedSecrets = (
  s: RemotelySavePluginSettings,
  store: SecretStore | undefined,
  onMissing: "throw" | "empty" = "throw"
): RemotelySavePluginSettings => {
  const orEmpty = <T>(read: () => T, empty: T): T => {
    try {
      return read();
    } catch (e) {
      if (onMissing === "empty" && e instanceof SecretResolutionError) {
        return empty;
      }
      throw e;
    }
  };
  const out = cloneDeep(s);
  const key = orEmpty(() => resolveS3Key(s, store), {
    accessKeyId: "",
    secretAccessKey: "",
  });
  out.s3.s3AccessKeyID = key.accessKeyId;
  out.s3.s3SecretAccessKey = key.secretAccessKey;
  out.password = orEmpty(() => resolvePassword(s, store), "");
  return out;
};

////////////////////////////////////////////////////////////////////////////////
// Moving older forms into the keychain
////////////////////////////////////////////////////////////////////////////////

/** A secret that could not be moved into the keychain; it stays where it was. */
export interface SecretMigrationFailure {
  field: SecretField;
  message: string;
}

export interface SecretMigrationResult {
  /** The settings after the move; the input is not modified. */
  settings: RemotelySavePluginSettings;
  /** Whether `settings` differs from the input and needs saving. */
  changed: boolean;
  failures: SecretMigrationFailure[];
}

/** What still has to be moved for a field, as the text the keychain would hold; "" for nothing. */
const pendingSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  store: SecretStore
): string => {
  if (field === "password") {
    return s.password ?? "";
  }
  const key = looseS3Key(s, store);
  return isCompleteS3Key(key) ? encodeS3Key(key) : "";
};

/**
 * Move the secrets that are not in the keychain in their current form: the
 * plaintext values in the settings, and an S3 key that version 0.6.x kept as
 * two secrets.
 *
 * For each such secret:
 * - no name yet: store it under its default name (or a suffixed one, see
 *   chooseSecretName()), or under `preferredNames[field]` if that secret
 *   already holds the same value;
 * - a name whose secret is missing: store it under that name;
 * - a name whose secret holds the same value: nothing to store.
 * The value is read back, and only then is the name set and the plaintext
 * blanked. A failure leaves that secret as it was. A name whose secret holds
 * another value than a plaintext one is a conflict: both are left alone (the
 * name wins when the secret is read).
 *
 * The two secrets of version 0.6.x and their names stay for now: see
 * removeLegacyS3Secrets().
 *
 * Idempotent: a second run, or a run after a crash before the settings were
 * saved, finds the values already stored and reuses their names.
 */
export const migrateSecrets = (
  settings: RemotelySavePluginSettings,
  store: SecretStore,
  preferredNames: Partial<Record<SecretField, string>> = {}
): SecretMigrationResult => {
  const next = cloneDeep(settings);
  let changed = false;
  const failures: SecretMigrationFailure[] = [];

  for (const field of SECRET_FIELDS) {
    const currentName = getSecretName(next, field);
    const stored = currentName === "" ? null : peek(store, currentName);
    const hasPlaintext =
      field === "password"
        ? (next.password ?? "") !== ""
        : next.s3.s3AccessKeyID !== "" || next.s3.s3SecretAccessKey !== "";
    if (stored !== null && !hasPlaintext) {
      // in the keychain, and no older form left to deal with
      continue;
    }
    const value = pendingSecret(next, field, store);
    if (value === "") {
      continue;
    }
    try {
      if (stored !== null && stored !== value) {
        failures.push({
          field,
          message: `secret ${currentName} holds another value than the plugin data file; both are left as they are`,
        });
        continue;
      }
      const preferred = preferredNames[field] ?? "";
      const { name, exists } =
        currentName !== ""
          ? { name: currentName, exists: stored === value }
          : preferred !== "" && peek(store, preferred) === value
            ? { name: preferred, exists: true }
            : chooseSecretName(store, DEFAULT_SECRET_NAMES[field], value);
      if (!exists) {
        writeAndVerify(store, name, value);
      }
      if (field === "password") {
        next.passwordSecretName = name;
        next.password = "";
      } else {
        next.s3.s3KeySecretName = name;
        next.s3.s3AccessKeyID = "";
        next.s3.s3SecretAccessKey = "";
      }
      changed = true;
    } catch (e) {
      failures.push({
        field,
        message: (e as Error)?.message ?? String(e),
      });
    }
  }
  return { settings: changed ? next : settings, changed, failures };
};

/**
 * Drop the two secrets in which version 0.6.x kept the S3 key, once they are
 * superseded.
 *
 * To be called when the settings are loaded, before migrateSecrets(): that
 * the single S3 key can be read then proves that the keychain kept it over a
 * restart (Obsidian writes the keychain to disk later than setSecret()
 * returns). Until then the old secrets are the fallback, see looseS3Key().
 *
 * Only the default names of version 0.6.x are deleted from the keychain,
 * never a secret the user named or one the settings still use.
 */
export const removeLegacyS3Secrets = (
  settings: RemotelySavePluginSettings,
  store: SecretStore
): { settings: RemotelySavePluginSettings; changed: boolean } => {
  const name = getSecretName(settings, "s3Key");
  if (name === "" || decodeS3Key(peek(store, name)) === undefined) {
    return { settings, changed: false };
  }
  const listed = listedNames(store);
  for (const old of LEGACY_S3_SECRET_NAMES) {
    if (
      listed.has(old) &&
      old !== name &&
      old !== getSecretName(settings, "password")
    ) {
      store.deleteSecret?.(old);
    }
  }
  if (!hasLegacyS3Names(settings)) {
    return { settings, changed: false };
  }
  const next = cloneDeep(settings);
  dropLegacyS3Names(next);
  return { settings: next, changed: true };
};

////////////////////////////////////////////////////////////////////////////////
// Showing settings
////////////////////////////////////////////////////////////////////////////////

/** Names of settings with a secret value, also those of upstream's other services. */
const SECRET_KEY = /password|secret|token|credential|accesskey/i;
/** Settings that only name a secret in the keychain. */
const SECRET_NAME_KEY = /SecretName$/;

/** A copy of anything read from the settings file, for logs: secret values become "(hidden)". */
export const hideSecretValues = (x: unknown): unknown => {
  if (Array.isArray(x)) {
    return x.map(hideSecretValues);
  }
  if (typeof x !== "object" || x === null) {
    return x;
  }
  return Object.fromEntries(
    Object.entries(x).map(([key, value]) => [
      key,
      typeof value === "string" &&
      value !== "" &&
      SECRET_KEY.test(key) &&
      !SECRET_NAME_KEY.test(key)
        ? "(hidden)"
        : hideSecretValues(value),
    ])
  );
};
