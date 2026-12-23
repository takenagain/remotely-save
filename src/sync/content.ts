/**
 * Remote content of any size: small files at once, large ones in parts, so that memory use does
 * not grow with the file.
 */

import { PART_BYTES } from "./constants";
import type {
  FileContent,
  RemoteFile,
  RemoteObjectMeta,
  RemoteStore,
} from "./types";

/** True when openRemote() reads the file in parts. */
export const comesInParts = (remote: RemoteStore, file: RemoteFile) =>
  remote.readParts !== undefined &&
  (file.plainSize ?? file.storedSize) > PART_BYTES;

/** Reads the listed version of a file. Another version fails with "precondition". */
export const openRemote = async (
  remote: RemoteStore,
  file: RemoteFile
): Promise<{ content: FileContent; meta: RemoteObjectMeta }> => {
  const opts = { expectToken: file.token };
  if (remote.readParts !== undefined && comesInParts(remote, file)) {
    const { parts, meta } = await remote.readParts(file.key, opts);
    return { content: parts, meta };
  }
  const { bytes, meta } = await remote.read(file.key, opts);
  return { content: bytes, meta };
};
