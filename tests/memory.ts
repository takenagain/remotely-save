import { setFlagsFromString } from "v8";
import { runInNewContext } from "vm";

/** Frees what nothing refers to any more. A test then looks at its WeakRefs. */
export const collectGarbage = async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    gc();
  }
};
