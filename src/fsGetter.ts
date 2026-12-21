import type { RemotelySavePluginSettings } from "./baseTypes";
import type { FakeFs } from "./fsAll";
import { FakeFsS3 } from "./fsS3";

/**
 * To avoid circular dependency, we need a new file here.
 * S3 is the only supported remote.
 */
export function getClient(
  settings: RemotelySavePluginSettings,
  vaultName: string,
  saveUpdatedConfigFunc: () => Promise<any>
): FakeFs {
  if (settings.serviceType !== "s3") {
    throw Error(`cannot init client for serviceType=${settings.serviceType}`);
  }
  return new FakeFsS3(settings.s3);
}
