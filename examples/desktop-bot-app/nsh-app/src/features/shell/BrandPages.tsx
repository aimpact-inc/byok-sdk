import { Scroll, Text, View } from "nsh";
import brandUi, { type BrandPage } from "../../../brand/ui.ts";
import { t } from "../../i18n.ts";
import { openBrandPage, route } from "../../store.ts";
import { Icon, Item, ItemContent, ItemMedia, ItemTitle, SERIF } from "../../ui/index.ts";
import { ColumnHeader } from "./ColumnHeader.tsx";

/**
 * A fork's own pages (ADR-0091 D2, `brand/ui.ts` `pages`): one sidebar row each under All, and the page in the centre
 * column under its title, laid out like a settings page.
 */

const PAGE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** Refuses the app's start on a malformed `pages` list, so a fork sees the mistake on its first run. */
export function validateBrandPages(pages: readonly BrandPage[] | undefined): void {
  const seen = new Set<string>();
  for (const page of pages ?? []) {
    if (!PAGE_ID.test(page.id)) throw new TypeError(`brand/ui.ts pages: invalid id ${JSON.stringify(page.id)}`);
    if (seen.has(page.id)) throw new TypeError(`brand/ui.ts pages: ${page.id} is listed twice`);
    seen.add(page.id);
    if (typeof page.render !== "function") throw new TypeError(`brand/ui.ts pages: ${page.id} needs render`);
  }
}

validateBrandPages(brandUi.pages);

const pages = (): readonly BrandPage[] => brandUi.pages ?? [];

/** The fork page the centre shows, or null. */
export function shownBrandPage(): BrandPage | null {
  const current = route();
  if (current.mode !== "page") return null;
  return pages().find((page) => page.id === current.page) ?? null;
}

/** The sidebar rows of the fork pages, below All. */
export function BrandPageRows() {
  return (
    <Each of={pages()} key={(page) => page.id}>
      {(page) => (
        <Item
          size="sm"
          testID={`shell-page-${page().id}`}
          selected={shownBrandPage()?.id === page().id}
          accessibilityLabel={t(page().label)}
          onPress={() => openBrandPage(page().id)}
          class="px-3 py-1.5"
        >
          <ItemMedia><Icon name={page().icon} class="size-4 text-muted-foreground" /></ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t(page().label)}</ItemTitle>
          </ItemContent>
        </Item>
      )}
    </Each>
  );
}

/** The centre column of a fork page. */
export function BrandPageScreen(props: { page: BrandPage }) {
  return (
    <View class="flex-1">
      <ColumnHeader column="page" class="h-13" />
      <Scroll testID={`page-${props.page.id}-scroll`} class="flex-1" contentClass="pl-16 pr-8 pb-12">
        <View class="w-full max-w-3xl gap-6">
          <Text testID="page-title" role="header" accessibilityLevel={1} class={`${SERIF} text-3xl font-semibold text-foreground`}>
            {t(props.page.label)}
          </Text>
          {props.page.render()}
        </View>
      </Scroll>
    </View>
  );
}
