/**
 * Hasher port over the Web Crypto API (crypto.subtle), available in Obsidian on every platform.
 */

import type { Hasher } from "../types";

export const webHasher: Hasher = {
  sha256Hex: async (text) => {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text)
    );
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  },
};
