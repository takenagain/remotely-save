/**
 * Moving settings between devices with a link (or the QR code of that link).
 *
 * Link format, version 3:
 *
 *   obsidian://remotely-save?func=settings&v=3&from=<vault name>&s=<payload>
 *
 * - `s` is base64url (no padding) of the UTF-8 JSON of the transferable
 *   settings that differ from DEFAULTS_BEFORE_0_8. On import, every
 *   transferable setting missing from `s` is reset to its value there, so the
 *   result is the same as on the exporting device, whichever versions the two
 *   devices have.
 * - `from` is the exporting vault's name, shown before importing. It is not
 *   called `vault` on purpose: Obsidian reads `vault` to choose which vault
 *   opens the link, so a different vault name on the other device would stop
 *   the link before it reaches this plugin.
 *
 * Secrets: a link never has the S3 key or the encryption password, and an
 * import never changes those of the receiving device. A link only says that
 * the exporting device has a password (`encrypted`): a device without one
 * then asks for it, instead of uploading files that are not encrypted.
 *
 * Links from older versions are still accepted, but not the secrets in them:
 * - Version 2 (`d=<payload>`, before 0.7.1) had them in readable form. The
 *   payload has another name since, so that those versions refuse a new link:
 *   they would clear the password of the receiving device for lack of one.
 * - Version 1 (`data=<percent-encoded JSON>`, `vault=...`) carried part of the
 *   settings: only the transferable settings it contains are applied, the rest
 *   is left as it is.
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
import { DEFAULT_SECRET_NAMES, hasEncryptionPassword } from "./secrets";
import { DEFAULTS_BEFORE_0_8, normalizeSettings } from "./settingsModel";

/** Settings copied to another device. Secrets, device-only state and debug options are not. */
export const TRANSFERABLE_KEYS = [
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
  "remotePrefix",
  "forcePathStyle",
  "reverseProxyNoSignUrl",
] as const satisfies readonly (keyof S3Config)[];

/** A setting that is copied, as "key" or "s3.key". */
export type TransferableSetting =
  | (typeof TRANSFERABLE_KEYS)[number]
  | `s3.${(typeof TRANSFERABLE_S3_KEYS)[number]}`;

/** Whether a setting, as "key" or "s3.key", is copied. */
export const isTransferable = (key: string) =>
  (
    [
      ...TRANSFERABLE_KEYS,
      ...TRANSFERABLE_S3_KEYS.map((x) => `s3.${x}`),
    ] as string[]
  ).includes(key);

const LINK_PREFIX = `obsidian://${COMMAND_URI}?`;

type UnknownRecord = Record<string, unknown>;

const isRecord = (x: unknown): x is UnknownRecord =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** What a settings link carries, after decoding. */
export interface SettingsLinkContent {
  /** 3 for current links; 2 and 1 for links made by older versions. */
  version: 1 | 2 | 3;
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

/** What a link carries: the transferable settings that differ from DEFAULTS_BEFORE_0_8. */
const getPayload = (settings: RemotelySavePluginSettings): UnknownRecord => {
  const out: UnknownRecord = {};
  for (const key of TRANSFERABLE_KEYS) {
    if (!isEqual(settings[key], DEFAULTS_BEFORE_0_8[key])) {
      out[key] = cloneDeep(settings[key]);
    }
  }
  const s3: UnknownRecord = {};
  for (const key of TRANSFERABLE_S3_KEYS) {
    if (!isEqual(settings.s3[key], DEFAULTS_BEFORE_0_8.s3[key])) {
      s3[key] = settings.s3[key];
    }
  }
  if (Object.keys(s3).length > 0) {
    out.s3 = s3;
  }
  if (hasEncryptionPassword(settings)) {
    out.encrypted = true;
  }
  return out;
};

export const buildSettingsLink = (
  settings: RemotelySavePluginSettings,
  currentVaultName: string
) => {
  const params = [
    "func=settings",
    "v=3",
    `from=${encodeURIComponent(currentVaultName)}`,
    `s=${encodePayload(getPayload(settings))}`,
  ];
  return `${LINK_PREFIX}${params.join("&")}`;
};

/**
 * The QR code of a link, as a PNG data URL.
 *
 * Error correction level L keeps the code as sparse as possible: the code
 * is read from a screen, where nothing is damaged, and fewer, larger modules
 * are what a phone camera needs.
 */
export const settingsLinkToQrCode = (link: string): Promise<string> =>
  QRCode.toDataURL(link, {
    errorCorrectionLevel: "L",
    margin: 4,
    scale: 6,
    color: { dark: "#000000", light: "#ffffff" },
  });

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
  let version: SettingsLinkContent["version"];
  let data: unknown;
  try {
    if (params.s) {
      version = 3;
      data = decodePayload(params.s);
    } else if (params.d) {
      version = 2;
      data = decodePayload(params.d);
    } else if (params.data) {
      version = 1;
      data = JSON.parse(params.data);
    } else {
      return { status: "error", reason: "settings_link_error_notlink" };
    }
  } catch (e) {
    return { status: "error", reason: "settings_link_error_damaged" };
  }
  if (!isRecord(data)) {
    return { status: "error", reason: "settings_link_error_damaged" };
  }
  const fromVault = version === 1 ? params.vault : params.from;
  return { status: "ok", result: { version, fromVault, data } };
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
  // the payload is base64url, and in version 1 it was made with encodeURIComponent.
  const params = Object.fromEntries(
    new URLSearchParams(text.slice(LINK_PREFIX.length))
  );
  return parseSettingsLink(params);
};

/** Whether the exporting device has an encryption password. */
const isFromEncryptedDevice = ({ data }: SettingsLinkContent) =>
  data.encrypted === true ||
  // older versions put the password itself in the link
  (typeof data.password === "string" && data.password !== "");

/**
 * The settings after applying an imported link. The current settings are
 * not modified. Only transferable settings are taken from the link.
 */
export const applySettingsLink = (
  current: RemotelySavePluginSettings,
  link: SettingsLinkContent
): RemotelySavePluginSettings => {
  const next = cloneDeep(current) as unknown as UnknownRecord;
  const nextS3 = next.s3 as UnknownRecord;
  const data = link.data;
  const dataS3 = isRecord(data.s3) ? data.s3 : {};
  const isPartial = link.version === 1;

  for (const key of TRANSFERABLE_KEYS) {
    if (key in data) {
      next[key] = cloneDeep(data[key]);
    } else if (!isPartial) {
      next[key] = cloneDeep(DEFAULTS_BEFORE_0_8[key]);
    }
  }
  for (const key of TRANSFERABLE_S3_KEYS) {
    if (key in dataS3) {
      nextS3[key] = dataS3[key];
    } else if (!isPartial) {
      nextS3[key] = DEFAULTS_BEFORE_0_8.s3[key];
    }
  }
  if (isFromEncryptedDevice(link) && !hasEncryptionPassword(current)) {
    // Syncing stops until this device has a password under this name, or the
    // user chooses another one.
    next.passwordSecretName = DEFAULT_SECRET_NAMES.password;
  }
  // Values from the link are validated like values from disk.
  return normalizeSettings(next);
};

/** The transferable settings whose value differs between two settings objects. */
export const listChangedTransferableSettings = (
  before: RemotelySavePluginSettings,
  after: RemotelySavePluginSettings
): TransferableSetting[] => [
  ...TRANSFERABLE_S3_KEYS.filter(
    (key) => !isEqual(before.s3[key], after.s3[key])
  ).map((key) => `s3.${key}` as const),
  ...TRANSFERABLE_KEYS.filter((key) => !isEqual(before[key], after[key])),
];
