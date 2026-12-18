import { cleanup, Text, View, type ViewRef } from "nsh";
import type { ConversationItem } from "../../../../../src/host/conversation/view.ts";
import { appLocale, priceConventionOverride, t } from "../../../i18n.ts";
import { cn, focusRing, Icon, motion } from "../../../ui/index.ts";
import { genUiDomainPlugins } from "./domain-plugin.ts";
import type { RestoreFocus } from "./WidgetCard.tsx";

/**
 * A Turn's answer that is one or two verified numbers (ADR-0090 D5, DESIGN.md §43): drawn by fin-ui's `FigureChip`
 * (with `SourceLine` underneath when `source` is present) through the optional domain UI plugin so a no-finance build
 * loads zero `fin-ui`. A press opens the block it comes from in the right panel and restores focus on close.
 */
export function FigureChip(props: { itemKey: string; figure: object; onOpen: (restoreFocus: RestoreFocus) => void }) {
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const id = () => `figure-${props.itemKey}`;
  const render = () => {
    for (const plugin of genUiDomainPlugins()) {
      const rendered = plugin.renderFigure?.({
        id: id(),
        figure: props.figure,
        locale: appLocale(),
        convention: priceConventionOverride(),
        onPress: () => props.onOpen(() => opener?.focus()),
        onRef: (node) => {
          opener = node;
        },
      });
      if (rendered !== undefined) return rendered;
    }
    return null;
  };
  return (
    <View testID={id()} class="w-full items-start">
      {render()}
    </View>
  );
}

/**
 * A Turn that updated reports of earlier Turns (ADR-0090 D6, DESIGN.md §43): a board's refresh says only what changed.
 * The reply says how; this line names each report it updated and opens it where it is kept: its board tab once pinned.
 */
export function UpdateLine(props: {
  item: Extract<ConversationItem, { kind: "update" }>;
  onOpen: (reportKey: string, restoreFocus: RestoreFocus) => void;
}) {
  return (
    <View testID={`update-${props.item.key}`} class="w-full gap-1">
      <Each of={props.item.reports} key={(report) => report.key}>
        {(report) => {
          let opener: ViewRef | undefined;
          cleanup(() => {
            opener = undefined;
          });
          return (
            <View
              testID={`update-${props.item.key}-${report().key}`}
              ref={(node) => {
                opener = node;
              }}
              accessible
              role="button"
              focusable
              accessibilityLabel={t("update.open", { title: report().title })}
              onPress={() => props.onOpen(report().key, () => opener?.focus())}
              class={cn("min-h-8 flex-row items-center gap-2 self-start rounded-md px-1 hover:bg-accent active:opacity-80", motion.color, focusRing)}
            >
              <Icon name="refresh-cw" class="size-3.5 text-muted-foreground" />
              <Text class="text-sm text-muted-foreground">{t("update.line", { title: report().title })}</Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
