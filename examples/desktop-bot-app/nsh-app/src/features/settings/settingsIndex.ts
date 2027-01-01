import brand from "../../../../brand.config.ts";
import { t } from "../../i18n.ts";
import type { SettingsPage } from "../../store.ts";

/** A setting the settings search finds by name: the page it is on and its label there, which names its `Row` or `Section`. */
export interface IndexedSetting {
  readonly page: SettingsPage;
  readonly label: string;
}

/** The settings that always show on their page, in page order. A row that shows only in some state is not listed. */
export function indexedSettings(): IndexedSetting[] {
  const on = (page: SettingsPage, labels: readonly string[]) => labels.map((label) => ({ page, label }));
  return [
    ...on("general", [
      t("language.label"),
      t("settings.theme"),
      t("priceConvention.label"),
      t("settings.nextPrompt"),
      t("notify.label"),
      t("notify.done"),
      t("notify.sound"),
      t("notify.insist"),
      t("notify.quiet"),
      t("notify.phone"),
      t("loginItem.open", { product: brand.productName }),
      t("settings.keepAwake"),
      t("dreaming.models"),
    ]),
    ...on("agents", [t("agents.keysRow"), t("providers.orderLabel"), t("import.ccSwitch.title"), t("import.magpie.title")]),
    ...on("abilities", [t("abilities.browser.title"), t("abilities.desktop.title"), t("abilities.alone.label")]),
    ...on("updates", [t("update.auto")]),
  ];
}

/** The settings whose name holds `query` (case-folded); an empty query finds none. */
export function findSettings(query: string): IndexedSetting[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return [];
  return indexedSettings().filter((setting) => setting.label.toLocaleLowerCase().includes(needle));
}
