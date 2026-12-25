/**
 * Remote content of any size: small files at once, large ones in parts, so that memory use does
 * not grow with the file.
 */

import { isFallbackToken } from "./classify";
import { PART_BYTES } from "./constants";
import { SyncError } from "./errors";
import type {
  FileContent,
  RemoteFile,
  RemoteObjectMeta,
  RemoteStore,
} from "./types";

/**
 * True when openRemote() reads the file in parts. Without an ETag nothing would show that the
 * parts belong to one version, so such a file is read at once.
 */
export const comesInParts = (remote: RemoteStore, file: RemoteFile) =>
  remote.readParts !== undefined &&
  !isFallbackToken(file.token) &&
  (file.plainSize ?? file.storedSize) > PART_BYTES;

/**
 * Reads the listed version of a file. Another version fails with "precondition". `onPart` hears
 * the size of every part as it comes. After a stop, the next part does not start.
 */
export const openRemote = async (
  remote: RemoteStore,
  file: RemoteFile,
  onPart: (size: number) => void,
  signal?: AbortSignal
): Promise<{ content: FileContent; meta: RemoteObjectMeta }> => {
  const opts = { expectToken: file.token };
  if (remote.readParts !== undefined && comesInParts(remote, file)) {
    const { parts, meta } = await remote.readParts(file.key, opts);
    const content = async function* () {
      for await (const part of parts) {
        onPart(part.byteLength);
        if (signal?.aborted) {
          throw new SyncError("cancelled", "stopped between two parts");
        }
        yield part;
      }
    };
    return { content: content(), meta };
  }
  const { bytes, meta } = await remote.read(file.key, opts);
  return { content: bytes, meta };
};
