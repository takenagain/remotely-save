/**
 * A text field for a secret value: hidden, with an eye button to show it.
 */

import { ExtraButtonComponent, type TextComponent } from "obsidian";

export const hideTextValue = (
  text: TextComponent,
  tooltips: { show: string; hide: string }
) => {
  const { inputEl } = text;
  const button = new ExtraButtonComponent(inputEl.parentElement!);
  inputEl.insertAdjacentElement("afterend", button.extraSettingsEl);
  const setVisible = (visible: boolean) => {
    inputEl.type = visible ? "text" : "password";
    button
      .setIcon(visible ? "eye" : "eye-off")
      .setTooltip(visible ? tooltips.hide : tooltips.show);
  };
  button.onClick(() => setVisible(inputEl.type === "password"));
  setVisible(false);
};
