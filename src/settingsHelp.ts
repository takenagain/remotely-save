/**
 * The "?" button that holds a setting's explanation, so that the settings
 * screen stays short.
 */

import {
  ExtraButtonComponent,
  type Setting,
  type TooltipPlacement,
  displayTooltip,
} from "obsidian";

const TOOLTIP_CLASSES = ["remotely-save-help-tooltip"];
/** Obsidian waits a second by default. This button has no other use, so be quick. */
const HOVER_DELAY_MS = 150;

/** Above or below the button, where there is more room: some texts are long. */
const bestPlacement = (el: HTMLElement): TooltipPlacement => {
  const { top, bottom } = el.getBoundingClientRect();
  return top > el.win.innerHeight - bottom ? "top" : "bottom";
};

const addHelpButtonTo = (parent: HTMLElement, text: string) => {
  // The tooltip shows on hover, and is what a screen reader reads out.
  const button = new ExtraButtonComponent(parent)
    .setIcon("circle-help")
    .setTooltip(text, { classes: TOOLTIP_CLASSES, delay: HOVER_DELAY_MS });
  const el = button.extraSettingsEl;
  el.addClass("remotely-save-help");
  el.addEventListener("pointerenter", () => {
    // where setTooltip() keeps the placement; Obsidian reads it after this event
    el.dataset.tooltipPosition = bestPlacement(el);
  });
  // For touch screens, which have no hover, and for the keyboard.
  button.onClick(() =>
    displayTooltip(el, text, {
      placement: bestPlacement(el),
      classes: TOOLTIP_CLASSES,
    })
  );
};

/**
 * Adds the explanation of a setting. Call it before the setting's controls are
 * added: the button then sits just to the left of them.
 */
export const addHelp = (setting: Setting, text: string): Setting => {
  addHelpButtonTo(setting.controlEl, text);
  return setting;
};

/** The same for a heading, or a setting whose controls are not beside its name. */
export const addNameHelp = (setting: Setting, text: string): Setting => {
  addHelpButtonTo(setting.nameEl, text);
  return setting;
};
