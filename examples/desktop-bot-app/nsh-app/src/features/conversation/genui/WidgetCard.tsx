import { cleanup, computed, Scroll, Text, View, type JSX, type ViewRef } from "nsh";
import { GenUiSurface, type ComponentFallbackProps, type ItemProjection, type SurfaceActionEvent } from "nsh-gen-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { appLocale, priceConventionOverride, t } from "../../../i18n.ts";
import { errorText } from "../../../statusCopy.ts";
import { itemActionDraft } from "../../../store.ts";
import { Button, Card, Separator, cn } from "../../../ui/index.ts";
import { isDataTableComponent } from "./data-catalog.tsx";
import { findGenUiDomainPlugin } from "./domain-plugin.ts";
import {
  catalogRegistry,
  logSurfaceDiagnostic,
  openSurfaceLink,
  readerState,
  renderSurfaceFallback,
  standardStrings,
  UpgradeRequired,
} from "./renderer.tsx";
import {
  acceptedActionsOf,
  childIds,
  contentOf,
  panelTabs,
  surfaceMessageOf,
  upgradeRequiredOf,
  type PanelTab,
  type SurfaceContent,
  type SurfaceShape,
  type WidgetShape,
} from "./surface.ts";

/**
 * Gives the focus back to an opener (Expand, Open report) while its card is mounted; afterwards it does nothing. The
 * owner calls it when it closes the panel, so the focus returns to the opener whatever the `Sheet` does.
 */
export type RestoreFocus = () => void;

/** Opens the detail panel on one of its tabs, with the way to give the focus back to the card's Expand button. */
export type ExpandPanel = (restoreFocus: RestoreFocus, tab: PanelTab) => void;

/** The component a widget's card draws: the standard `Card`'s child (past the caption column) or the Host-bound component. */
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

export function bodyHeight(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const body = content === null ? undefined : bodyOf(content);
  if (body === undefined) return "h-24";
  if (isDataTableComponent(body)) return "h-56";
  const pluginHeight = findGenUiDomainPlugin(body)?.bodyHeight?.(body);
  return pluginHeight ?? STANDARD_HEIGHTS[body.component] ?? "h-40";
}

/**
 * A block's own height where it shows at its natural height (ADR-0090): a domain chart canvas keeps the height its
 * drawing needs (`inlineHeight`), and cards, data tables, and all other blocks take the height of their content.
 */
export function naturalHeight(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const body = content === null ? undefined : bodyOf(content);
  if (body === undefined) return "";
  if (isDataTableComponent(body)) return "";
  return findGenUiDomainPlugin(body)?.inlineHeight?.(body) ?? "";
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

/** What kind of widget it is: `DataTable` table label, registered domain label, else a generic name. */
export function widgetKind(item: WidgetShape): string {
  const content = contentOf(item.surface);
  const body = content === null ? undefined : bodyOf(content);
  if (body === undefined) return t("widget.component.unknown");
  if (isDataTableComponent(body)) return t("widget.component.table");
  return findGenUiDomainPlugin(body)?.componentLabel(body, appLocale()) ?? t("widget.component.unknown");
}

/** The projection gen-ui follows: the rev, and the accepted actions named by the components that send them. */
export const widgetProjection = (item: () => SurfaceShape) =>
  computed<ItemProjection>(() => ({ rev: item().rev, acceptedActions: acceptedActionsOf(contentOf(item().surface), item().acceptedActions) }));

/**
 * A widget mounted through Rust `<GenUiSurface>` (pure data-in / events-out), rebuilt when the language or the price
 * convention changes while external `readerState` survives across remounts and `List` recycling. `renderFallback`
 * replaces the app's fallback of a block that cannot be drawn; it receives the app's own to build on.
 */
export function WidgetSurface(props: {
  botId: string;
  item: () => SurfaceShape;
  onAction?: (event: SurfaceActionEvent) => void;
  renderFallback?: (payload: ComponentFallbackProps, appFallback: (payload: ComponentFallbackProps) => JSX.Element) => JSX.Element;
  testID: string;
}) {
  const projection = widgetProjection(props.item);
  const fallbackOf = (locale: RoleLocale) => {
    const appFallback = renderSurfaceFallback(locale);
    const own = props.renderFallback;
    return own === undefined ? appFallback : (payload: ComponentFallbackProps) => own(payload, appFallback);
  };
  const surface = () => surfaceMessageOf(props.item().surface);
  const upgradeRequired = () => upgradeRequiredOf(props.item().surface);
  return (
    <Each of={[{ locale: appLocale(), convention: priceConventionOverride() }]} key={(each) => `${each.locale}:${each.convention ?? ""}`}>
      {(each) => (
        <GenUiSurface
          botId={props.botId}
          itemKey={props.item().key}
          surface={surface()}
          upgradeRequired={upgradeRequired()}
          projection={projection()}
          readerState={readerState}
          catalogRegistry={catalogRegistry(each().locale, each().convention)}
          profile
          strings={standardStrings()}
          renderFallback={fallbackOf(each().locale)}
          renderUpgradeRequired={() => <UpgradeRequired testID={`${props.testID}-upgrade`} />}
          onAction={props.onAction}
          onDiagnostic={logSurfaceDiagnostic}
          onOpenLink={(event) => openSurfaceLink(event.url)}
        />
      )}
    </Each>
  );
}

export interface WidgetCardProps {
  botId: string;
  item: WidgetShape;
  /**
   * `action` (the default): a card that asks the owner to decide, of one height in every state and rev (ADR-053 D2).
   * `inline`: an answer's one data block under its reply, at its
   * natural height, nothing scrolling inside (ADR-0090).
   */
  mode?: "action" | "inline";
  /** A submission from the surface: the owner confirms a destructive one first, then sends it (`thread.act`). */
  onAct: (action: string, values: Readonly<Record<string, unknown>>) => void;
  onExpand: ExpandPanel;
}

/**
 * One widget in the transcript. An action card (ADR-053 D2): its surface in a body of fixed height, the submission
 * notice and Expand; each line keeps its height when it is blank, so no rev changes the card's height. An inline block
 * (ADR-0090): its surface at its natural height, then Expand.
 */
export function WidgetCard(props: WidgetCardProps) {
  return (
    <If when={props.mode === "inline"} else={<ActionCard {...props} />}>
      <InlineBlock {...props} />
    </If>
  );
}

/**
 * An action card in the conversation once the Host committed its submission (ADR-0090): one line that says so, with
 * Expand; the action's key and its idempotency are unchanged.
 */
export function AcceptedLine(props: { item: WidgetShape; onExpand: ExpandPanel }) {
  const key = () => props.item.key;
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
  return (
    <View testID={`widget-${key()}`} class="h-8 w-full max-w-xl flex-row items-center gap-2 px-1">
      <Text testID={`widget-${key()}-notice`} class="min-w-0 flex-1 text-sm text-muted-foreground truncate">
        {t("widget.submittedNamed", { title: widgetTitle(props.item) })}
      </Text>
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
  );
}

function InlineBlock(props: WidgetCardProps) {
  const key = () => props.item.key;
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
  return (
    <View testID={`widget-${key()}`} class="w-full max-w-xl gap-1">
      <View testID={`widget-${key()}-body`} class={cn("gap-2", naturalHeight(props.item))}>
        <If
          when={props.item.surface !== null}
          else={<Text testID={`widget-${key()}-unavailable`} class="text-xs text-muted-foreground">{t("widget.unavailable")}</Text>}
        >
          <WidgetSurface botId={props.botId} item={() => props.item} testID={`widget-${key()}`} />
        </If>
      </View>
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
  );
}

function ActionCard(props: WidgetCardProps) {
  const key = () => props.item.key;
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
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
          <WidgetSurface
            botId={props.botId}
            item={() => props.item}
            onAction={(event) => props.onAct(event.name, event.context)}
            testID={`widget-${key()}`}
          />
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
