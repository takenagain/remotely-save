/**
 * The plugin's secrets (S3 access key ID, S3 secret access key, vault
 * encryption password) in Obsidian's keychain (`app.secretStorage`,
 * Obsidian 1.11.4 and later).
 *
 * The settings hold the NAME of each secret; the value lives in the keychain
 * and is read when it is needed (sync, connectivity check, export).
 *
 * Without a keychain (older Obsidian), the values stay in the plaintext
 * fields of the settings, as before, and no name is set.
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

export type SecretField = "accessKeyId" | "secretAccessKey" | "password";

/** In the order they are migrated and shown. */
export const SECRET_FIELDS: readonly SecretField[] = [
  "accessKeyId",
  "secretAccessKey",
  "password",
];

/** Name each secret gets when it is first moved into the keychain. */
export const DEFAULT_SECRET_NAMES: Record<SecretField, string> = {
  accessKeyId: "remotely-save-s3-access-key-id",
  secretAccessKey: "remotely-save-s3-secret-access-key",
  password: "remotely-save-vault-password",
};

/** Where each secret's plaintext value and keychain name are kept in the settings. */
export const SECRET_SETTING_KEYS: Record<
  SecretField,
  { value: string; name: string }
> = {
  accessKeyId: {
    value: "s3.s3AccessKeyID",
    name: "s3.s3AccessKeyIDSecretName",
  },
  secretAccessKey: {
    value: "s3.s3SecretAccessKey",
    name: "s3.s3SecretAccessKeySecretName",
  },
  password: { value: "password", name: "passwordSecretName" },
};

/** Plaintext value of a secret in the settings ("" once it is in the keychain). */
export const getPlainSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField
): string => {
  switch (field) {
    case "accessKeyId":
      return s.s3?.s3AccessKeyID ?? "";
    case "secretAccessKey":
      return s.s3?.s3SecretAccessKey ?? "";
    case "password":
      return s.password ?? "";
  }
};

export const setPlainSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  value: string
) => {
  switch (field) {
    case "accessKeyId":
      s.s3.s3AccessKeyID = value;
      return;
    case "secretAccessKey":
      s.s3.s3SecretAccessKey = value;
      return;
    case "password":
      s.password = value;
      return;
  }
};

/** Keychain name of a secret in the settings ("" when none is chosen). */
export const getSecretName = (
  s: RemotelySavePluginSettings,
  field: SecretField
): string => {
  switch (field) {
    case "accessKeyId":
      return s.s3?.s3AccessKeyIDSecretName ?? "";
    case "secretAccessKey":
      return s.s3?.s3SecretAccessKeySecretName ?? "";
    case "password":
      return s.passwordSecretName ?? "";
  }
};

export const setSecretName = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  name: string
) => {
  switch (field) {
    case "accessKeyId":
      s.s3.s3AccessKeyIDSecretName = name;
      return;
    case "secretAccessKey":
      s.s3.s3SecretAccessKeySecretName = name;
      return;
    case "password":
      s.passwordSecretName = name;
      return;
  }
};

/** Whether the vault is encrypted: a password, or a keychain secret holding one, is set. */
export const hasEncryptionPassword = (s: RemotelySavePluginSettings) =>
  getSecretName(s, "password") !== "" || getPlainSecret(s, "password") !== "";

export type SecretResolutionReason = "missing" | "empty" | "no_store";

/**
 * A secret named in the settings cannot be read. Never replaced by an empty
 * value: an empty password against an encrypted remote must not reach the
 * sync engine.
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
    super(
      reason === "missing"
        ? `secret ${secretName} not found in Obsidian's keychain`
        : reason === "empty"
          ? `secret ${secretName} in Obsidian's keychain is empty`
          : `secret ${secretName} is set, but this Obsidian version has no keychain (needs 1.11.4 or later)`
    );
    this.name = "SecretResolutionError";
    this.field = field;
    this.secretName = secretName;
    this.reason = reason;
  }
}

/**
 * The value of one secret: from the keychain when the settings name one,
 * else the plaintext field ("" when nothing is set).
 */
export const resolveSecret = (
  s: RemotelySavePluginSettings,
  field: SecretField,
  store: SecretStore | undefined
): string => {
  const name = getSecretName(s, field);
  if (name === "") {
    return getPlainSecret(s, field);
  }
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
  const out = cloneDeep(s);
  for (const field of SECRET_FIELDS) {
    let value: string;
    try {
      value = resolveSecret(s, field, store);
    } catch (e) {
      if (onMissing === "empty" && e instanceof SecretResolutionError) {
        value = "";
      } else {
        throw e;
      }
    }
    setPlainSecret(out, field, value);
  }
  return out;
};

const MAX_SUFFIX = 100;

/** Every name the keychain knows, or an empty list if it cannot list them. */
const listedNames = (store: SecretStore): Set<string> => {
  try {
    const names = store.listSecrets();
    return new Set(Array.isArray(names) ? names : []);
  } catch (e) {
    return new Set();
  }
};

/**
 * Where to keep `value`: `base` if it is free or already holds this value,
 * else the first of `base-2`, `base-3`, ... that is. An existing secret with
 * another value is never overwritten.
 */
export const chooseSecretName = (
  store: SecretStore,
  base: string,
  value: string
): { name: string; exists: boolean } => {
  const listed = listedNames(store);
  for (let i = 1; i <= MAX_SUFFIX; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const current = store.getSecret(name);
    if (current === value) {
      return { name, exists: true };
    }
    if ((current === null || current === undefined) && !listed.has(name)) {
      return { name, exists: false };
    }
  }
  throw new Error(`no free secret name for ${base}`);
};

/** A secret that could not be moved into the keychain; its plaintext value is kept. */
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

/** Write a value under a name, then read it back. Throws when the read-back differs. */
const writeAndVerify = (
  store: SecretStore,
  name: string,
  value: string,
  alreadyThere: boolean
) => {
  if (!alreadyThere) {
    store.setSecret(name, value);
  }
  const back = store.getSecret(name);
  if (back !== value) {
    throw new Error(`secret ${name} did not read back as written`);
  }
};

/**
 * Move the plaintext secrets of the settings into the keychain.
 *
 * For each secret with a plaintext value:
 * - no name yet: store it under its default name (or a suffixed one, see
 *   chooseSecretName()), or under `preferredNames[field]` if that secret
 *   already holds the same value;
 * - a name whose secret is missing: store it under that name;
 * - a name whose secret holds the same value: nothing to store.
 * The value is read back, and only then is the name set and the plaintext
 * blanked. A failure leaves that secret's plaintext and name as they were.
 * A name whose secret holds another value is a conflict: both are left alone
 * (the name wins when the secret is read).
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
    const value = getPlainSecret(next, field);
    if (value === "") {
      continue;
    }
    const currentName = getSecretName(next, field);
    try {
      let name: string;
      let exists: boolean;
      if (currentName !== "") {
        const stored = store.getSecret(currentName);
        if (stored !== null && stored !== undefined && stored !== value) {
          failures.push({
            field,
            message: `secret ${currentName} holds another value than the plugin data file; both are left as they are`,
          });
          continue;
        }
        name = currentName;
        exists = stored === value;
      } else {
        const preferred = preferredNames[field] ?? "";
        if (preferred !== "" && store.getSecret(preferred) === value) {
          name = preferred;
          exists = true;
        } else {
          ({ name, exists } = chooseSecretName(
            store,
            DEFAULT_SECRET_NAMES[field],
            value
          ));
        }
      }
      writeAndVerify(store, name, value, exists);
      setSecretName(next, field, name);
      setPlainSecret(next, field, "");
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
