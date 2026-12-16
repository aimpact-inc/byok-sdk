import { cleanup, Scroll, Text, View, type JSX, type ViewRef } from "nsh";
import type { BriefItem } from "../../../../../src/host/conversation/view.ts";
import { t, tCount } from "../../../i18n.ts";
import { docItem, openWidgetDetail } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { AnswerChip } from "./AnswerChip.tsx";
import { panelTabs, type WidgetShape } from "./surface.ts";
import { naturalHeight, WidgetSurface, widgetTitle, type RestoreFocus } from "./WidgetCard.tsx";

/** A Turn's brief as the renderer reads it: the brief and its blocks, the widgets of its thread it names. */
export type BriefShape = Omit<BriefItem, "folded">;

/** The brief's blocks, from its thread's view, in its order; a block the view no longer holds is left out. */
export function briefBlocks(botId: string, threadId: string, brief: BriefShape): WidgetShape[] {
  return brief.widgets.flatMap((key) => {
    const item = docItem({ botId, threadId, itemKey: key });
    return item?.kind === "widget" ? [item] : [];
  });
}

/** What a brief is called: its blocks' titles, in order (ADR-0090). */
export const briefTitle = (blocks: readonly WidgetShape[]): string =>
  blocks.map(widgetTitle).join(t("report.listSeparator"));

const briefFacts = (blocks: readonly WidgetShape[]): string =>
  [t("brief.kind"), tCount("report.count.blocks", blocks.length)].join(" · ");

/**
 * A Turn's brief in the conversation (ADR-0090): the data blocks of an answer whose model composed no report, folded
 * into one chip under the reply. A press opens them, one after another, in the right panel.
 */
export function BriefChip(props: { botId: string; threadId: string; item: BriefShape; onOpen: (restoreFocus: RestoreFocus) => void }) {
  const blocks = () => briefBlocks(props.botId, props.threadId, props.item);
  return (
    <AnswerChip
      testID={`brief-${props.item.key}`}
      icon="layout-dashboard"
      title={briefTitle(blocks())}
      facts={briefFacts(blocks())}
      accessibilityLabel={t("brief.openNamed", { title: briefTitle(blocks()) })}
      onOpen={props.onOpen}
    />
  );
}

/**
 * A brief's full view (ADR-0090): its blocks as one page, each under its title at its own height, with the way to its
 * Chart and Data tabs. The page scrolls; no block scrolls inside it.
 */
export function BriefDetails(props: { testID: string; botId: string; threadId: string; item: BriefShape; trailing?: JSX.Element }) {
  const blocks = () => briefBlocks(props.botId, props.threadId, props.item);
  return (
    <View testID={props.testID} class="flex-1 gap-3">
      <View class="flex-row items-start gap-1">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text role="header" accessibilityLevel={3} class="text-base font-semibold text-foreground">
            {briefTitle(blocks())}
          </Text>
          <Text class="text-xs text-muted-foreground">{briefFacts(blocks())}</Text>
        </View>
        {props.trailing}
      </View>
      <Scroll class="flex-1" contentClass="gap-6">
        <Each of={blocks()} key={(block) => block.key}>
          {(block) => {
            let opener: ViewRef | undefined;
            cleanup(() => {
              opener = undefined;
            });
            return (
              <View testID={`${props.testID}-${block().key}`} class="gap-2">
                <View class="flex-row items-center gap-1">
                  <Text role="header" accessibilityLevel={4} class="min-w-0 flex-1 text-sm font-semibold text-foreground truncate">
                    {widgetTitle(block())}
                  </Text>
                  <Button
                    testID={`${props.testID}-${block().key}-expand`}
                    variant="ghost"
                    size="sm"
                    accessibilityLabel={t("widget.expandCard", { title: widgetTitle(block()) })}
                    ref={(node) => {
                      opener = node;
                    }}
                    onPress={() => openWidgetDetail(props.botId, props.threadId, block().key, panelTabs(block())[0]!, () => opener?.focus())}
                  >
                    {t("widget.expand")}
                  </Button>
                </View>
                <If
                  when={block().surface !== null}
                  else={<Text class="text-xs text-muted-foreground">{t("widget.unavailable")}</Text>}
                >
                  <View class={naturalHeight(block())}>
                    <WidgetSurface botId={props.botId} item={block} testID={`${props.testID}-${block().key}-surface`} />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
