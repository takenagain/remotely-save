/**
 * HistoryStore over IndexedDB through localforage (DESIGN.md section 13). A database of its
 * own, "remotelysave-engine", separate from the old "remotelysavedb".
 */

import localforage from "localforage";
import type {
  BaseChange,
  BaseRecord,
  HistoryMeta,
  HistoryStore,
} from "../types";

export const HISTORY_DB_NAME = "remotelysave-engine";

const baseKey = (vaultId: string, key: string) => `${vaultId}\t${key}`;

export class IdbHistoryStore implements HistoryStore {
  private readonly meta: LocalForage;
  private readonly base: LocalForage;

  constructor() {
    this.meta = localforage.createInstance({
      name: HISTORY_DB_NAME,
      storeName: "meta",
    });
    this.base = localforage.createInstance({
      name: HISTORY_DB_NAME,
      storeName: "base",
    });
  }

  async loadMeta(vaultId: string): Promise<HistoryMeta | null> {
    return (await this.meta.getItem<HistoryMeta>(vaultId)) ?? null;
  }

  /** A4: with identityHash, records written under another identity are not returned. */
  async loadBase(
    vaultId: string,
    identityHash?: string
  ): Promise<BaseRecord[]> {
    const prefix = `${vaultId}\t`;
    const res: BaseRecord[] = [];
    await this.base.iterate<BaseRecord, void>((value, key) => {
      if (
        key.startsWith(prefix) &&
        (identityHash === undefined || value.identityHash === identityHash)
      ) {
        res.push(value);
      }
    });
    return res;
  }

  async apply(vaultId: string, changes: BaseChange[]): Promise<void> {
    await Promise.all(
      changes.map((c) =>
        c.kind === "upsert"
          ? this.base.setItem(baseKey(vaultId, c.record.key), c.record)
          : this.base.removeItem(baseKey(vaultId, c.key))
      )
    );
  }

  async saveMeta(meta: HistoryMeta): Promise<void> {
    await this.meta.setItem(meta.vaultId, meta);
  }

  /** A4: records first, meta last, so a crash mid-reset leaves no usable stale history. */
  async reset(vaultId: string): Promise<void> {
    const prefix = `${vaultId}\t`;
    const keys = (await this.base.keys()).filter((k) => k.startsWith(prefix));
    await Promise.all(keys.map((k) => this.base.removeItem(k)));
    await this.meta.removeItem(vaultId);
  }
}
