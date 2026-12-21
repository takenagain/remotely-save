/**
 * Error type thrown by the ports (types.ts SyncPortError), and helpers to read the kind of any
 * thrown value.
 */

import type { SyncErrorKind, SyncPortError } from "./types";

export class SyncError extends Error implements SyncPortError {
  readonly syncErrorKind: SyncErrorKind;
  readonly httpStatus?: number;

  constructor(kind: SyncErrorKind, message: string, httpStatus?: number) {
    super(message);
    this.name = "SyncError";
    this.syncErrorKind = kind;
    this.httpStatus = httpStatus;
  }
}

/** The kind carried by a thrown value, or "unknown". */
export const errorKind = (e: unknown): SyncErrorKind => {
  const k = (e as { syncErrorKind?: unknown } | null)?.syncErrorKind;
  return typeof k === "string" ? (k as SyncErrorKind) : "unknown";
};

export const errorMessage = (e: unknown): string => {
  if (e instanceof Error) {
    return e.message;
  }
  return String(e);
};
