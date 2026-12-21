import { strict as assert } from "assert";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * Narrow settings layout. Obsidian 1.15 stacks setting rows in containers up to 400px wide and
 * gives every control `width: 100%`, with the selector
 *   .setting-item:not(:is(.mod-toggle, ..., .mod-list *)) .setting-item-control button:not(.clickable-icon)
 * (specificity 0,4,1). In a wide row (text field plus button, such as the remote prefix) the
 * button must keep its own width, or it takes the whole row and squeezes the text field to
 * nothing. Live finding: on a 400px wide settings pane the prefix field was 18px wide.
 */
const OBSIDIAN_STACKED_BUTTON: [number, number, number] = [0, 4, 1];

const css = readFileSync(join(__dirname, "..", "styles.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  ""
);

/** Innermost rules as { selector, body }. */
const rules = (text: string) => {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push({ selector: m[1].trim(), body: m[2] });
  }
  return out;
};

/** Specificity of one selector (no :is/:where), :not() counts its argument. */
const specificity = (sel: string): [number, number, number] => {
  const s = sel.replace(/:not\(([^)]*)\)/g, " $1");
  const ids = (s.match(/#[\w-]+/g) ?? []).length;
  const classes =
    (s.match(/\.[\w-]+/g) ?? []).length +
    (s.match(/\[[^\]]+\]/g) ?? []).length +
    (s.match(/:(?!:)[\w-]+/g) ?? []).length;
  const elements = (s.match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return [ids, classes, elements];
};

const greater = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return false;
};

const wideButtonRules = (mobile: boolean) =>
  rules(css)
    .filter((r) => /width\s*:\s*auto/.test(r.body))
    .flatMap((r) => r.selector.split(","))
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.includes(".remotely-save-wide") &&
        /\bbutton\b/.test(s) &&
        s.startsWith(".is-mobile") === mobile
    );

describe("Settings styles: wide rows on narrow screens", () => {
  it("the button of a wide row keeps its width against Obsidian's stacked layout", () => {
    const sels = wideButtonRules(false);
    assert.ok(sels.length > 0, "no width:auto rule for wide-row buttons");
    assert.ok(
      sels.some((s) => greater(specificity(s), OBSIDIAN_STACKED_BUTTON)),
      `not specific enough: ${sels.join(" | ")}`
    );
  });

  it("the same holds on mobile", () => {
    const sels = wideButtonRules(true);
    assert.ok(sels.length > 0, "no width:auto rule for wide-row buttons on mobile");
    assert.ok(
      sels.some((s) => greater(specificity(s), OBSIDIAN_STACKED_BUTTON)),
      `not specific enough: ${sels.join(" | ")}`
    );
  });
});

/**
 * Plugin dialogs on phones. Obsidian 1.15 makes `.is-phone .modal-content` a flex column of
 * fixed height. Its children shrink instead of the dialog scrolling, and a child with
 * `overflow: hidden` (such as `.setting-item-description`) or a textarea can shrink below its
 * content. Live finding: on a 390px phone the export/import descriptions were cut to one or two
 * lines and the import field lost its bottom edge.
 */
describe("Dialog styles: content on phones", () => {
  it("the direct children of a plugin dialog do not shrink", () => {
    const noShrink = rules(css).filter(
      (r) =>
        /flex-shrink\s*:\s*0\b/.test(r.body) ||
        /flex\s*:\s*(none|0\s+0\b)/.test(r.body)
    );
    const sels = noShrink
      .flatMap((r) => r.selector.split(","))
      .map((s) => s.trim());
    assert.ok(
      sels.some((s) => /^\.remotely-save-modal\s*>\s*\*$/.test(s)),
      `no flex-shrink: 0 rule for .remotely-save-modal > *: ${sels.join(" | ")}`
    );
  });
});
