import { t } from "../../i18n.ts";

/** The two plugins of a slot conflict by name, as the Host's `pluginSlotConflict` gives them (#3406). */
export interface SlotConflictNames {
  readonly first: { readonly name: string };
  readonly second: { readonly name: string };
}

/** Why the second plugin cannot be added: the first already shows the same results. */
export function slotConflictText(conflict: SlotConflictNames): string {
  return t("plugins.slotConflict", { first: conflict.first.name, second: conflict.second.name });
}
