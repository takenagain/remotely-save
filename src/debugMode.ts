import type { Vault } from "obsidian";

import { DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX } from "./baseTypes";
import type { InternalDBs } from "./localdb";
import { syncPlanRecordTextsByVault } from "./localdb";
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
  const y: StoredSyncRun = JSON.parse(x);
  if (onlyChange && y.plan?.items !== undefined) {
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
  const filePath = `${folder}${DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX}${Date.now()}.md`;
  let n = 0;
  for await (const text of syncPlanRecordTextsByVault(db, vaultRandomID)) {
    if (n === 0) {
      await vault.adapter.write(filePath, "Sync plans found:\n");
    }
    await vault.adapter.append(
      filePath,
      `\n\`\`\`json\n${getSubsetOfSyncPlan(text, onlyChange)}\n\`\`\`\n`
    );
    n++;
    if (n === howMany) {
      break; // 0 or less means all of them
    }
  }
  if (n === 0) {
    await vault.adapter.write(filePath, "No sync plans history found");
  }
  console.info("finish exporting sync plans");
  return filePath;
};
