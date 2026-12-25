/**
 * Engine constants (DESIGN.md sections 4.6, 8, 9 and AMENDMENTS-1). Values match
 * EngineConstants in types.ts.
 */

import type { EngineConstants } from "./types";

export const ENGINE_CONSTANTS: EngineConstants = {
  GUARD_MIN_COUNT: 10,
  TRANSFER_BYTE_BUDGET: 67108864,
  PART_BYTES: 8388608,
  PROBE_CONCURRENCY: 16,
  MAX_CONSECUTIVE_FAILURES: 10,
  MAX_PROBE_FAILURES: 50,
  IDENTITY_HASH_DOMAIN: "remotely-save-engine/identity/v1",
  MOSTLY_MISSING_MIN_BASE: 20,
  BYTE_COMPARE_MAX: 1048576,
  WATCHDOG_STALL_MS: 300000,
  REPEATED_SKIP_WARN_RUNS: 5,
};

export const GUARD_MIN_COUNT = ENGINE_CONSTANTS.GUARD_MIN_COUNT;
export const TRANSFER_BYTE_BUDGET = ENGINE_CONSTANTS.TRANSFER_BYTE_BUDGET;
/**
 * For the mobile app, which moves file content between its native side and the web view as text:
 * a byte in flight takes up to twelve bytes of memory, and the system ends an app that uses too
 * much.
 */
export const MOBILE_TRANSFER_BYTE_BUDGET = 25165824;
export const PART_BYTES = ENGINE_CONSTANTS.PART_BYTES;
export const PROBE_CONCURRENCY = ENGINE_CONSTANTS.PROBE_CONCURRENCY;
export const MAX_CONSECUTIVE_FAILURES =
  ENGINE_CONSTANTS.MAX_CONSECUTIVE_FAILURES;
export const MAX_PROBE_FAILURES = ENGINE_CONSTANTS.MAX_PROBE_FAILURES;
export const IDENTITY_HASH_DOMAIN = ENGINE_CONSTANTS.IDENTITY_HASH_DOMAIN;
export const MOSTLY_MISSING_MIN_BASE = ENGINE_CONSTANTS.MOSTLY_MISSING_MIN_BASE;
export const BYTE_COMPARE_MAX = ENGINE_CONSTANTS.BYTE_COMPARE_MAX;
export const WATCHDOG_STALL_MS = ENGINE_CONSTANTS.WATCHDOG_STALL_MS;
export const REPEATED_SKIP_WARN_RUNS = ENGINE_CONSTANTS.REPEATED_SKIP_WARN_RUNS;

/** A19: from this many files on, one more listing confirms that they are gone from the bucket. */
export const BULK_ABSENCE_MIN = 200;
/** A19: how many of those files are asked for one by one as well. */
export const ABSENCE_SAMPLE = 16;
/** A19: how long a stopped run may take to finish the files in progress. */
export const CANCEL_GRACE_MS = 10_000;

/** A11: how long a request may take: a minute, and one second for every 64 KiB of its body. */
export const requestTimeoutMs = (bodyBytes: number) =>
  60_000 + Math.ceil(bodyBytes / (64 * 1024)) * 1000;

/** A3: plain name whose encryption is stored in the encryption marker. */
export const MARKER_CHECK_NAME = "remotely-save-check";
/** A3: suffix of the marker key, next to the prefix. */
export const MARKER_SUFFIX = ".remotely-save.json";

/** A1: temp files of atomic local writes: `.<name>.rs-tmp-<random>`. */
export const TEMP_FILE_PATTERN = /^\..*\.rs-tmp-[A-Za-z0-9]+$/;
/** A1: temp files older than this are leftovers of a crash. */
export const TEMP_FILE_MAX_AGE_MS = 60 * 60 * 1000;
