import type { Vault } from "obsidian";

import {
  DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX,
} from "./baseTypes";
import { readAllSyncPlanRecordTextsByVault } from "./localdb";
import type { InternalDBs } from "./localdb";
import { mkdirpInVault } from "./misc";

/**
 * A stored sync run as read back from the local DB (see RemotelySavePlugin.reportSyncResult):
 * the result summary and the engine's plan. "Only change" keeps the items that do something.
 */
interface StoredSyncRun {
  result?: unknown;
  plan?: { items?: { action?: string }[]; skipped?: unknown[] };
}

const getSubsetOfSyncPlan = (x: string, onlyChange: boolean) => {
  if (!onlyChange) {
    return x;
  }
  const y: StoredSyncRun = JSON.parse(x);
  if (y.plan?.items !== undefined) {
    y.plan.items = y.plan.items.filter((item) => item.action !== "noop");
  }
  return JSON.stringify(y, null, 2);
};

export const exportVaultSyncPlansToFiles = async (
  db: InternalDBs,
  vault: Vault,
  vaultRandomID: string,
  howMany: number,
  onlyChange: boolean,
  /** Folder to write into, with a trailing "/". Callers pass the plugin's own hidden folder,
   * which is never synced, so debug output never shows up in the vault. */
  folder: string
): Promise<string> => {
  console.info("exporting sync plans");
  await mkdirpInVault(folder, vault);
  const records = await readAllSyncPlanRecordTextsByVault(db, vaultRandomID);
  let md = "";
  if (records.length === 0) {
    md = "No sync plans history found";
  } else {
    if (howMany <= 0) {
      md =
        "Sync plans found:\n\n" +
        records
          .map(
            (x) => "```json\n" + getSubsetOfSyncPlan(x, onlyChange) + "\n```\n"
          )
          .join("\n");
    } else {
      md =
        "Sync plans found:\n\n" +
        records
          .map(
            (x) => "```json\n" + getSubsetOfSyncPlan(x, onlyChange) + "\n```\n"
          )
          .slice(0, howMany)
          .join("\n");
    }
  }
  const ts = Date.now();
  const filePath = `${folder}${DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX}${ts}.md`;
  await vault.adapter.write(filePath, md, { mtime: ts });
  console.info("finish exporting sync plans");
  return filePath;
};
