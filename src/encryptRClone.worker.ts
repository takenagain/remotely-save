import { Cipher } from "@fyears/rclone-crypt";
import type { CipherAnswer, CipherRequest } from "./encryptRClone";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const cipher = new Cipher("base64");

/** Stored folder paths and their plain ones: most names share their folder with others. */
const folders = new Map<string, string>();

const decryptName = async (name: string): Promise<string> => {
  const slash = name.lastIndexOf("/");
  const last = await cipher.decryptFileName(name.slice(slash + 1));
  if (slash < 0) {
    return last;
  }
  const folder = name.slice(0, slash);
  let plain = folders.get(folder);
  if (plain === undefined) {
    plain = await decryptName(folder);
    folders.set(folder, plain);
  }
  return `${plain}/${last}`;
};

const answer = async (
  request: CipherRequest
): Promise<Omit<CipherAnswer, "id">> => {
  const { action, password, name, content } = request;
  switch (action) {
    case "prepare":
      await cipher.key(password!, "");
      return {};
    case "encryptName":
      return { name: await cipher.encryptFileName(name!) };
    case "decryptName":
      return { name: await decryptName(name!) };
    case "encryptContent":
      return {
        content: (await cipher.encryptData(new Uint8Array(content!), undefined))
          .buffer as ArrayBuffer,
      };
    case "decryptContent":
      return {
        content: (await cipher.decryptData(new Uint8Array(content!)))
          .buffer as ArrayBuffer,
      };
  }
};

scope.onmessage = async (event: MessageEvent<CipherRequest>) => {
  const { id } = event.data;
  try {
    const a = await answer(event.data);
    scope.postMessage(
      { ...a, id },
      a.content === undefined ? [] : [a.content]
    );
  } catch (e) {
    scope.postMessage({ id, error: e instanceof Error ? e.message : `${e}` });
  }
};
