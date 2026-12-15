import { cleanup, Text, View, type ViewRef } from "nsh";
import type { Figure } from "../../../../../src/host/genui/wire.ts";
import type { ConversationItem } from "../../../../../src/host/conversation/view.ts";
import { priceClass, type PriceDirection } from "../../../components/price.ts";
import { appLocale, formatNumber, priceConventionOverride, t } from "../../../i18n.ts";
import { cn, focusRing, Icon, motion } from "../../../ui/index.ts";
import type { RestoreFocus } from "./WidgetCard.tsx";

type WidgetItem = Extract<ConversationItem, { kind: "widget" }>;

/** The value as the figure's kind writes it: a percent with its sign, large counts and amounts compact. */
export function figureValue(figure: Figure): string {
  if (figure.kind === "percent") return `${formatNumber(figure.value, { maximumFractionDigits: 2 })}%`;
  if (figure.kind === "count" || figure.kind === "amount") {
    return formatNumber(figure.value, { notation: "compact", maximumFractionDigits: 2 });
  }
  return formatNumber(figure.value, { maximumFractionDigits: 3 });
}

const directionOf = (value: number): PriceDirection => (value > 0 ? "up" : value < 0 ? "down" : "flat");
const ARROWS: Readonly<Record<PriceDirection, string>> = { up: "▲", down: "▼", flat: "" };

/** The change with its arrow, so the direction never rests on color alone: "▲2.35%", "▼0.42". */
export function figureChange(change: NonNullable<Figure["change"]>): string {
  const size = formatNumber(Math.abs(change.value), { maximumFractionDigits: 2, minimumFractionDigits: change.unit === "percent" ? 2 : 0 });
  return `${ARROWS[directionOf(change.value)]}${size}${change.unit === "percent" ? "%" : ""}`;
}

/** What a screen reader hears: the figure, its move in words, its time, and that a press opens its source. */
function figureLabel(figure: Figure): string {
  const value = [figureValue(figure), figure.currency].filter(Boolean).join(" ");
  const move = figure.change === undefined
    ? ""
    : t(`figure.${directionOf(figure.change.value)}`, { change: figureChange(figure.change).replace(/^[▲▼]/, "") });
  return t("figure.open", { label: figure.label, value: move === "" ? value : `${value}, ${move}`, asOf: figure.asOf });
}

/**
 * A Turn's answer that is one or two verified numbers (ADR-0090 D5, DESIGN.md §43): each a chip under the Bot's reply
 * with what it is of, its value, its move (an arrow and the user's price colors) and its time. The numbers are a data
 * tool's, so the chip is set apart from the reply's words; a press opens the block it comes from in the right panel.
 */
export function FigureChip(props: { item: WidgetItem; onOpen: (restoreFocus: RestoreFocus) => void }) {
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const figure = () => props.item.figure!;
  const id = () => `figure-${props.item.key}`;
  return (
    <View testID={id()} class="w-full flex-row">
      <View
        testID={`${id()}-open`}
        ref={(node) => {
          opener = node;
        }}
        accessible
        role="button"
        focusable
        accessibilityLabel={figureLabel(figure())}
        onPress={() => props.onOpen(() => opener?.focus())}
        class={cn(
          "h-9 max-w-full flex-row items-center gap-2 rounded-lg border border-border bg-card px-3 hover:bg-accent active:opacity-80",
          motion.color,
          focusRing,
        )}
      >
        <Text testID={`${id()}-label`} class="text-sm text-muted-foreground truncate">{figure().label}</Text>
        <Text testID={`${id()}-value`} class="text-sm font-semibold tabular-nums text-card-foreground">
          {[figureValue(figure()), figure().currency].filter(Boolean).join(" ")}
        </Text>
        <If when={figure().change}>
          {(change) => (
            <Text
              testID={`${id()}-change`}
              class={cn("text-xs font-medium tabular-nums", priceClass(directionOf(change().value), appLocale(), priceConventionOverride()))}
            >
              {figureChange(change())}
            </Text>
          )}
        </If>
        <Text testID={`${id()}-asof`} class="text-xs text-muted-foreground">{figure().asOf}</Text>
        <View accessibilityElementsHidden>
          <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
        </View>
      </View>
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
