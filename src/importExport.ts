/**
 * Moving settings between devices with a link (or the QR code of that link).
 *
 * Link format, version 2:
 *
 *   obsidian://remotely-save?func=settings&v=2&from=<vault name>&d=<payload>
 *
 * - `d` is base64url (no padding) of the UTF-8 JSON of the transferable
 *   settings that differ from their defaults. On import, every transferable
 *   setting missing from `d` is reset to its default, so the result is the
 *   same as on the exporting device. Only a missing S3 key resets nothing.
 * - `from` is the exporting vault's name, shown before importing. It is not
 *   called `vault` on purpose: Obsidian reads `vault` to choose which vault
 *   opens the link, so a different vault name on the other device would stop
 *   the link before it reaches this plugin.
 *
 * Links from older versions (`data=<percent-encoded JSON>`, `vault=...`) are
 * still accepted. They carried part of the settings: only the transferable
 * settings they contain are applied, the rest is left as it is.
 *
 * Secrets: a link carries the VALUES of the S3 key and the password
 * (that is how a second device is set up), read from Obsidian's keychain at
 * export time (getExportableSettings()). Keychain names are device-local and
 * never exported. On import the values go into the receiving device's
 * keychain (applySettingsLinkWithSecrets()).
 */

import cloneDeep from "lodash/cloneDeep";
import isEqual from "lodash/isEqual";
import QRCode from "qrcode";
import { base64url } from "rfc4648";

import {
  COMMAND_URI,
  type RemotelySavePluginSettings,
  type S3Config,
} from "./baseTypes";
import {
  type SecretMigrationFailure,
  type SecretStore,
  getSecretName,
  linkSecret,
  migrateSecrets,
  withResolvedSecrets,
} from "./secrets";
import { DEFAULT_SETTINGS, normalizeSettings } from "./settingsModel";

/** Settings copied to another device. Device-only state and debug options are not. */
export const TRANSFERABLE_KEYS = [
  "password",
  "encryptionMethod",
  "syncDirection",
  "autoRunEveryMilliseconds",
  "initRunAfterMilliseconds",
  "syncOnSaveAfterMilliseconds",
  "enableStatusBarInfo",
  "conflictAction",
  "protectModifyPercentage",
  "deleteToWhere",
  "concurrency",
  "skipSizeLargerThan",
  "ignorePaths",
  "syncHiddenFolders",
  "syncConfigDir",
] as const satisfies readonly (keyof RemotelySavePluginSettings)[];

/** S3 settings copied to another device. */
export const TRANSFERABLE_S3_KEYS = [
  "s3Endpoint",
  "s3Region",
  "s3BucketName",
  "s3AccessKeyID",
  "s3SecretAccessKey",
  "remotePrefix",
  "forcePathStyle",
  "reverseProxyNoSignUrl",
] as const satisfies readonly (keyof S3Config)[];

export type TransferableKey = (typeof TRANSFERABLE_KEYS)[number];
export type TransferableS3Key = (typeof TRANSFERABLE_S3_KEYS)[number];

const LINK_PREFIX = `obsidian://${COMMAND_URI}?`;

type UnknownRecord = Record<string, unknown>;

const isRecord = (x: unknown): x is UnknownRecord =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** What a settings link carries, after decoding. */
export interface SettingsLinkContent {
  /** 2 for current links; 1 for links made by older versions. */
  version: 1 | 2;
  /** Name of the vault the link was exported from, when known. */
  fromVault?: string;
  /** Decoded settings object, not yet validated. */
  data: UnknownRecord;
}

export type ParseSettingsLinkResult =
  | { status: "ok"; result: SettingsLinkContent }
  | {
      status: "error";
      reason: "settings_link_error_notlink" | "settings_link_error_damaged";
    };

const encodePayload = (x: unknown) =>
  base64url.stringify(new TextEncoder().encode(JSON.stringify(x)), {
    pad: false,
  });

const decodePayload = (d: string): unknown =>
  JSON.parse(new TextDecoder().decode(base64url.parse(d, { loose: true })));

/**
 * The transferable settings that differ from the defaults.
 */
export const getTransferableSettings = (
  settings: RemotelySavePluginSettings
): UnknownRecord => {
  const out: UnknownRecord = {};
  for (const key of TRANSFERABLE_KEYS) {
    if (!isEqual(settings[key], DEFAULT_SETTINGS[key])) {
      out[key] = cloneDeep(settings[key]);
    }
  }
  const s3: UnknownRecord = {};
  for (const key of TRANSFERABLE_S3_KEYS) {
    if (!isEqual(settings.s3[key], DEFAULT_SETTINGS.s3[key])) {
      s3[key] = settings.s3[key];
    }
  }
  if (Object.keys(s3).length > 0) {
    out.s3 = s3;
  }
  return out;
};

/**
 * The settings to put in a link: the secret values are read from the
 * keychain. Throws SecretResolutionError when a named secret cannot be read,
 * rather than exporting a link that would clear it on the other device.
 */
export const getExportableSettings = (
  settings: RemotelySavePluginSettings,
  store: SecretStore | undefined
) => withResolvedSecrets(settings, store, "throw");

/** `settings` must hold the secret values: see getExportableSettings(). */
export const buildSettingsLink = (
  settings: RemotelySavePluginSettings,
  currentVaultName: string
) => {
  const params = [
    "func=settings",
    "v=2",
    `from=${encodeURIComponent(currentVaultName)}`,
    `d=${encodePayload(getTransferableSettings(settings))}`,
  ];
  return `${LINK_PREFIX}${params.join("&")}`;
};

/**
 * Link and QR code (PNG data URL) for the current settings, with the secret
 * values read from the keychain (see getExportableSettings()).
 *
 * Error correction level L keeps the code as sparse as possible: the code
 * is read from a screen, where nothing is damaged, and fewer, larger modules
 * are what a phone camera needs.
 */
export const exportSettingsLinkAndQrCode = async (
  settings: RemotelySavePluginSettings,
  currentVaultName: string,
  store: SecretStore | undefined
) => {
  const rawUri = buildSettingsLink(
    getExportableSettings(settings, store),
    currentVaultName
  );
  const imgUri = await QRCode.toDataURL(rawUri, {
    errorCorrectionLevel: "L",
    margin: 4,
    scale: 6,
    color: { dark: "#000000", light: "#ffffff" },
  });
  return { rawUri, imgUri };
};

/**
 * Decode the parameters of a settings link, as Obsidian passes them to a
 * protocol handler (already percent-decoded).
 */
export const parseSettingsLink = (
  params: Record<string, string | undefined>
): ParseSettingsLinkResult => {
  if (params === undefined || params === null || params.func !== "settings") {
    return { status: "error", reason: "settings_link_error_notlink" };
  }
  try {
    if (typeof params.d === "string" && params.d !== "") {
      const data = decodePayload(params.d);
      if (!isRecord(data)) {
        return { status: "error", reason: "settings_link_error_damaged" };
      }
      return {
        status: "ok",
        result: { version: 2, fromVault: params.from, data },
      };
    }
    if (typeof params.data === "string" && params.data !== "") {
      const data = JSON.parse(params.data);
      if (!isRecord(data)) {
        return { status: "error", reason: "settings_link_error_damaged" };
      }
      return {
        status: "ok",
        result: { version: 1, fromVault: params.vault, data },
      };
    }
  } catch (e) {
    return { status: "error", reason: "settings_link_error_damaged" };
  }
  return { status: "error", reason: "settings_link_error_notlink" };
};

/**
 * Same as parseSettingsLink(), for a link pasted as text.
 */
export const parseSettingsLinkText = (
  input: string
): ParseSettingsLinkResult => {
  const text = input.trim();
  if (!text.startsWith(LINK_PREFIX)) {
    return { status: "error", reason: "settings_link_error_notlink" };
  }
  // URLSearchParams decodes "+" as a space; links never contain a literal "+":
  // version 2 is base64url and version 1 was made with encodeURIComponent.
  const params = Object.fromEntries(
    new URLSearchParams(text.slice(LINK_PREFIX.length))
  );
  return parseSettingsLink(params);
};

const S3_KEY_PARTS: readonly TransferableS3Key[] = [
  "s3AccessKeyID",
  "s3SecretAccessKey",
];

/**
 * Whether a link sets the S3 key. A link without one, or with only half of it,
 * leaves the key of this device alone: it is no use to anyone without a key.
 */
const linkSetsS3Key = (link: SettingsLinkContent) => {
  const { s3 } = link.data;
  return (
    isRecord(s3) &&
    S3_KEY_PARTS.every((key) => typeof s3[key] === "string" && s3[key] !== "")
  );
};

/** Whether a link sets (or, for version 2, resets) the encryption password. */
const linkSetsPassword = (link: SettingsLinkContent) =>
  link.version === 2 || "password" in link.data;

/**
 * The settings after applying an imported link. The current settings are
 * not modified. Only transferable settings are taken from the link.
 *
 * A secret whose value comes from the link loses its keychain name here: the
 * value is in the plaintext field, ready for applySettingsLinkWithSecrets()
 * to store it (or to stay there without a keychain).
 */
export const applySettingsLink = (
  current: RemotelySavePluginSettings,
  link: SettingsLinkContent
): RemotelySavePluginSettings => {
  const settings = cloneDeep(current);
  const setsS3Key = linkSetsS3Key(link);
  if (setsS3Key) {
    linkSecret(settings, "s3Key", "");
  }
  if (linkSetsPassword(link)) {
    linkSecret(settings, "password", "");
  }

  const next = settings as unknown as UnknownRecord;
  const nextS3 = next.s3 as UnknownRecord;
  const data = link.data;
  const dataS3 = isRecord(data.s3) ? data.s3 : {};

  for (const key of TRANSFERABLE_KEYS) {
    if (key in data) {
      next[key] = cloneDeep(data[key]);
    } else if (link.version === 2) {
      next[key] = cloneDeep(DEFAULT_SETTINGS[key]);
    }
  }
  for (const key of TRANSFERABLE_S3_KEYS) {
    if (!setsS3Key && S3_KEY_PARTS.includes(key)) {
      continue;
    }
    if (key in dataS3) {
      nextS3[key] = dataS3[key];
    } else if (link.version === 2) {
      nextS3[key] = DEFAULT_SETTINGS.s3[key];
    }
  }
  // Values from the link are validated like values from disk.
  return normalizeSettings(next);
};

/**
 * applySettingsLink(), then the imported secret values go into this device's
 * keychain, under the same names as a migration would choose (src/secrets.ts),
 * preferring the name this device already uses when it holds the same value.
 * Without a keychain they stay in the plaintext fields. A secret that cannot
 * be stored is reported in `failures` and kept in its plaintext field.
 */
export const applySettingsLinkWithSecrets = (
  current: RemotelySavePluginSettings,
  link: SettingsLinkContent,
  store: SecretStore | undefined
): {
  settings: RemotelySavePluginSettings;
  failures: SecretMigrationFailure[];
} => {
  const next = applySettingsLink(current, link);
  if (store === undefined) {
    return { settings: next, failures: [] };
  }
  const res = migrateSecrets(next, store, {
    s3Key: getSecretName(current, "s3Key"),
    password: getSecretName(current, "password"),
  });
  return { settings: res.settings, failures: res.failures };
};

/**
 * The current settings with the secret values read from the keychain, to
 * compare with an imported link. A secret that cannot be read counts as
 * empty (so an imported value shows as a change).
 */
export const settingsForImportComparison = (
  current: RemotelySavePluginSettings,
  store: SecretStore | undefined
) => withResolvedSecrets(current, store, "empty");

/**
 * Transferable settings whose value differs between two settings objects,
 * as "key" or "s3.key".
 */
export const listChangedTransferableSettings = (
  before: RemotelySavePluginSettings,
  after: RemotelySavePluginSettings
) => {
  const changed: string[] = [];
  for (const key of TRANSFERABLE_S3_KEYS) {
    if (!isEqual(before.s3[key], after.s3[key])) {
      changed.push(`s3.${key}`);
    }
  }
  for (const key of TRANSFERABLE_KEYS) {
    if (!isEqual(before[key], after[key])) {
      changed.push(key);
    }
  }
  return changed;
};
