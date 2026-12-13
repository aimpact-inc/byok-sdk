import { CATALOG_COMPONENTS } from "@aimpact-inc/fin-ui-spec/adapters";
import { cleanup, computed, Scroll, Text, untracked, View, type ViewRef } from "nsh";
import { financeLabels } from "fin-ui";
import { GenUiItem, type ItemProjection, type RendererSource } from "nsh-gen-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import { appLocale, priceConventionOverride, t } from "../../../i18n.ts";
import { errorText } from "../../../statusCopy.ts";
import { itemActionDraft } from "../../../store.ts";
import { Button, Card, Separator, cn } from "../../../ui/index.ts";
import { catalogRegistry, itemAppearance, itemRenderer } from "./renderer.tsx";
import { acceptedActionsOf, childIds, contentOf, financeName, panelTabs, type PanelTab, type SurfaceContent, type WidgetShape } from "./surface.ts";

/**
 * Gives the focus back to an opener (Expand, Open report) while its card is mounted; afterwards it does nothing. The
 * owner calls it when it closes the panel, so the focus returns to the opener whatever the `Sheet` does.
 */
export type RestoreFocus = () => void;

/** Opens the detail panel on one of its tabs, with the way to give the focus back to the card's Expand button. */
export type ExpandPanel = (restoreFocus: RestoreFocus, tab: PanelTab) => void;

/** The component a widget's card draws: the standard `Card`'s child (past the caption column) or the fin-ui component. */
function bodyOf(content: SurfaceContent): SelectComponent | undefined {
  const byId = new Map(content.components.map((component) => [component.id, component]));
  const root = byId.get("root");
  if (root === undefined) return undefined;
  let body = byId.get(childIds(root)[0] ?? "");
  // The translator puts a `code` / `asOf` caption after the body in a `Column`.
  if (root.component === "Card" && body?.component === "Column" && childIds(body).length === 2 && byId.get(childIds(body)[1]!)?.variant === "caption") {
    body = byId.get(childIds(body)[0]!);
  }
  return body;
}

/**
 * One body height for each kind of widget, in every state and rev: the List moves the rows below a visible card whose
 * height changes (ADR-053 D2). Longer content scrolls inside the body. The shortest still holds the upgrade notice and
 * its Check for updates button.
 */
const STANDARD_HEIGHTS: Readonly<Record<string, string>> = {
  Text: "h-32",
  KeyValue: "h-32",
  Table: "h-48",
  Column: "h-40",
  List: "h-40",
  Row: "h-36",
  Badge: "h-20",
  Tabs: "h-56",
  Form: "h-56",
  Confirm: "h-40",
};

const FINANCE_HEIGHTS: Readonly<Record<string, string>> = {
  MetricCompare: "h-48",
  StatementChart: "h-72",
  PriceChart: "h-64",
  PriceTrend: "h-96",
  RelativeTrend: "h-72",
  FinancialTrend: "h-64",
  Shareholding: "h-56",
  PeerComparison: "h-80",
  MetricTable: "h-64",
  EventTimeline: "h-80",
  ChangeList: "h-64",
  KpiStrip: "h-80",
  ValuationSensitivity: "h-80",
};

export function bodyHeight(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const body = content === null ? undefined : bodyOf(content);
  if (body === undefined) return "h-24";
  return (financeName(body) !== null ? FINANCE_HEIGHTS[body.component] : STANDARD_HEIGHTS[body.component]) ?? "h-40";
}

/** A widget's name, as its Expand button, its detail panel and its Library tile say it. */
export function widgetTitle(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const root = content?.components.find((component) => component.id === "root");
  if (typeof root?.title === "string" && root.title !== "") return root.title;
  const body = content === null ? undefined : bodyOf(content);
  if (typeof body?.title === "string" && body.title !== "") return body.title;
  return widgetKind(item);
}

/** What kind of widget it is: fin-ui's name for its finance component, else a generic name. */
export function widgetKind(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const body = content === null ? undefined : bodyOf(content);
  const name = body === undefined ? null : financeName(body);
  return name === null ? t("widget.component.unknown") : financeLabels(appLocale()).components[CATALOG_COMPONENTS[name]];
}

/** gen-ui's read of a widget: the surface the transcript view carries, at the rev it is read. */
export function widgetSource(item: () => WidgetShape, act: RendererSource["act"]): RendererSource {
  return {
    read: async () => {
      const surface = untracked(item).surface;
      if (surface === null) throw new Error("A widget without a surface is not mounted");
      return surface;
    },
    act,
    // A widget's blocks have no Host retry; the refusal stays a renderer diagnostic.
    retryBlock: async () => {
      throw new Error("A widget block has no retry");
    },
  };
}

/** The projection gen-ui follows: the rev, and the accepted actions named by the components that send them. */
export const widgetProjection = (item: () => WidgetShape) =>
  computed<ItemProjection>(() => ({ rev: item().rev, acceptedActions: acceptedActionsOf(contentOf(item().surface), item().acceptedActions) }));

/** A widget mounted through gen-ui in its own renderer, rebuilt when the language or the price convention changes. */
export function WidgetSurface(props: { botId: string; item: () => WidgetShape; source: RendererSource; testID: string }) {
  const projection = widgetProjection(props.item);
  return (
    <Each of={[{ locale: appLocale(), convention: priceConventionOverride() }]} key={(each) => `${each.locale}:${each.convention ?? ""}`}>
      {(each) => (
        <GenUiItem
          renderer={itemRenderer(catalogRegistry(each().locale, each().convention), props.source)}
          botId={props.botId}
          itemKey={props.item().key}
          projection={projection}
          appearance={itemAppearance(props.testID)}
        />
      )}
    </Each>
  );
}

export interface WidgetCardProps {
  botId: string;
  item: WidgetShape;
  /** A submission from the surface: the owner confirms a destructive one first, then sends it (`thread.act`). */
  onAct: (action: string, values: Readonly<Record<string, unknown>>) => void;
  onExpand: ExpandPanel;
}

/**
 * One widget in the transcript (ADR-053 D2): its surface in a body of fixed height, the submission notice and Expand.
 * Each line keeps its height when it is blank, so no rev changes the card's height.
 */
export function WidgetCard(props: WidgetCardProps) {
  const key = () => props.item.key;
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
  const source = widgetSource(() => props.item, async (action) => props.onAct(action.name, action.context));
  // An acceptance at this rev wins over a failure a lost reply left behind.
  const notice = () => {
    if ((props.item.acceptedActions ?? []).length > 0) return { text: `✓ ${t("widget.notice.submitted")}`, failed: false };
    const draft = itemActionDraft(key());
    if (draft?.running) return { text: t("widget.notice.submitting"), failed: false };
    return draft?.error ? { text: `✕ ${errorText(draft.error)}`, failed: true } : { text: "", failed: false };
  };
  return (
    <Card size="sm" testID={`widget-${key()}`} class="w-full max-w-xl">
      <Scroll testID={`widget-${key()}-body`} class={bodyHeight(props.item)} contentClass="gap-2">
        <If
          when={props.item.surface !== null}
          else={<Text testID={`widget-${key()}-unavailable`} class="text-xs text-muted-foreground">{t("widget.unavailable")}</Text>}
        >
          <WidgetSurface botId={props.botId} item={() => props.item} source={source} testID={`widget-${key()}`} />
        </If>
      </Scroll>
      <View testID={`widget-${key()}-notice`} accessibilityLiveRegion="polite" class="h-4">
        <Text class={cn("text-xs", "truncate", notice().failed ? "text-destructive" : "text-muted-foreground")}>{notice().text}</Text>
      </View>
      <View class="gap-1.5">
        <Separator />
        <View class="h-6 flex-row items-center justify-end">
          <Button
            testID={`widget-${key()}-expand`}
            variant="ghost"
            size="sm"
            accessibilityLabel={t("widget.expandCard", { title: widgetTitle(props.item) })}
            ref={(node) => {
              opener = node;
            }}
            onPress={() => props.onExpand(restoreFocus, panelTabs(props.item)[0]!)}
          >
            {t("widget.expand")}
          </Button>
        </View>
      </View>
    </Card>
  );
}
