import { Text, View, type JSX } from "nsh";
import type { ToolviewItem } from "../../../../../src/host/conversation/view.ts";
import { t } from "../../../i18n.ts";
import type { SurfaceShape } from "./surface.ts";
import { WidgetSurface } from "./WidgetCard.tsx";

/** A plugin tool result as the transcript carries it (`chat.toolview`, #3406). */
export type ToolviewShape = Omit<ToolviewItem, "folded">;

/** The result as the Host kept it: readable, and selectable, without the plugin. */
function ResultText(props: { testID: string; text: string }): JSX.Element {
  return (
    <View testID={props.testID} selectable class="rounded-lg bg-muted px-3 py-2">
      <Text class="text-xs font-mono text-foreground">{props.text}</Text>
    </View>
  );
}

/** The plugin's card, drawn like an inline block; a leaf that cannot be drawn shows its notice and the result's text. */
function ToolviewCard(props: { botId: string; item: ToolviewShape; card: NonNullable<ToolviewShape["card"]> }): JSX.Element {
  const shape: SurfaceShape = { key: props.item.key, rev: 1, surface: props.card.surface };
  return (
    <WidgetSurface
      botId={props.botId}
      item={() => shape}
      testID={`toolview-${props.item.key}`}
      renderFallback={(payload, appFallback) => (
        <View class="gap-2">
          {appFallback(payload)}
          <ResultText testID={`toolview-${props.item.key}-text`} text={props.item.text} />
        </View>
      )}
    />
  );
}

/** A result the Host would not draw as its plugin's card: the plugin's name, the notice, and the result's text. */
function RefusedCard(props: { item: ToolviewShape }): JSX.Element {
  return (
    <View testID={`toolview-${props.item.key}-refused`} class="gap-2 rounded-xl border border-border bg-card p-4">
      <View class="gap-1">
        <Text class="text-sm font-semibold text-foreground">{props.item.source}</Text>
        <Text class="text-xs text-muted-foreground">{`✕ ${t("report.block.notDrawn")}`}</Text>
      </View>
      <ResultText testID={`toolview-${props.item.key}-text`} text={props.item.text} />
    </View>
  );
}

/** A result whose plugin no longer shows it: the plugin's name as the Host kept it, then the text. */
function PlainResult(props: { item: ToolviewShape }): JSX.Element {
  return (
    <View testID={`toolview-${props.item.key}-plain`} class="gap-1">
      <Text class="text-xs text-muted-foreground">{props.item.source}</Text>
      <ResultText testID={`toolview-${props.item.key}-text`} text={props.item.text} />
    </View>
  );
}

/**
 * One plugin tool result in the conversation, under its Turn's status row. While the plugin's slot is active the Host
 * sends its card; a result the Host's check refused comes with no card and shows its notice; once the slot is gone,
 * the same result reads as text. Nothing here depends on the plugin being installed.
 */
export function ToolviewRow(props: { botId: string; item: () => ToolviewShape }): JSX.Element {
  return (
    <View testID={`toolview-${props.item().key}`} class="w-full max-w-xl">
      <If
        when={props.item().card}
        else={
          <If when={props.item().card === null} else={<PlainResult item={props.item()} />}>
            <RefusedCard item={props.item()} />
          </If>
        }
      >
        {(card) => <ToolviewCard botId={props.botId} item={props.item()} card={card()} />}
      </If>
    </View>
  );
}
