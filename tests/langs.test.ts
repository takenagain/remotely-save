import { strict as assert } from "assert";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/**
 * Texts of the interface. English is the reference: a key that is missing in another language is
 * shown in English, so the other files may have fewer keys, but never keys English lacks.
 */
const srcDir = join(__dirname, "..", "src");
const langsDir = join(srcDir, "langs");

const load = (file: string): Record<string, string> =>
  JSON.parse(readFileSync(join(langsDir, file), "utf8"));

const placeholders = (text: string) =>
  [...new Set(text.match(/\{\{\{?\w+\}?\}\}/g) ?? [])].sort();

const en = load("en.json");
const others = readdirSync(langsDir).filter(
  (f) => f.endsWith(".json") && f !== "en.json"
);

describe("Interface texts", () => {
  it("every English text is used in the code", () => {
    const code = (readdirSync(srcDir, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts"))
      .map((f) => readFileSync(join(srcDir, f), "utf8"))
      .join("\n");
    // built from the engine's abort reason and phase in src/main.ts
    const dynamic = /^syncrun_(abort|phase)_/;
    const unused = Object.keys(en).filter(
      (key) => !dynamic.test(key) && !new RegExp(`["\`]${key}["\`]`).test(code)
    );
    assert.deepEqual(unused, []);
  });

  for (const file of others) {
    it(`${file} has no keys that English lacks, and the same placeholders`, () => {
      const texts = load(file);
      assert.deepEqual(
        Object.keys(texts).filter((key) => !(key in en)),
        []
      );
      for (const [key, text] of Object.entries(texts)) {
        assert.deepEqual(placeholders(text), placeholders(en[key]), key);
      }
    });
  }

  it("texts shown as plain text have no HTML", () => {
    // the one text with a link, turned into HTML in src/settings.ts
    const html = new Set(["settings_viewconsolelog_desc"]);
    for (const file of ["en.json", ...others]) {
      const withTags = Object.entries(load(file)).filter(
        ([key, text]) => !html.has(key) && /<\/?[a-z]+[^>]*>/i.test(text)
      );
      assert.deepEqual(withTags, [], file);
    }
  });
});
