import { formatDate, formatNumber, t } from "../../i18n.ts";
import { signal, Text, View } from "nsh";
import { openAllowedExternalUrl } from "../../links.ts";
import { openSettings, usageView } from "../../store.ts";
import type { ProductMeterRow, ProductMeterView, BrainQuotaView } from "../../../../src/bridge/domains/usage.ts";
import { Badge, Button, Icon, Progress } from "../../ui/index.ts";
import { shortReset } from "../shell/UsageButton.tsx";
import { Row, Section } from "./SettingsLayout.tsx";

type BrainUsage = BrainQuotaView["usage"];
type UsageWindow = Extract<BrainUsage, { kind: "available" }>["windows"][number];

const percent = (ratio: number) => formatNumber(Math.min(1, Math.max(0, ratio)), { style: "percent", maximumFractionDigits: 0 });

/** "Resets in 1d 21h" for a future instant, else its date. */
function resetText(at: string | undefined | null): string | null {
  if (at === undefined || at === null) return null;
  const left = shortReset(at);
  if (left !== null) return t("usage.resetsIn", { time: left });
  const time = Date.parse(at);
  return Number.isFinite(time) ? t("usage.resetAt", { time: formatDate(time) }) : null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Window lengths of the ids Claude Code reports without one, so every window can be named in the app's language. */
const WINDOW_LENGTH: Record<string, number> = { five_hour: 5 * HOUR, seven_day: 7 * DAY, seven_day_opus: 7 * DAY, seven_day_sonnet: 7 * DAY };

/** "5-hour limit", "Weekly limit": a window named by its length; the AI's own label only when the length is unknown. */
function windowName(window: UsageWindow): string {
  const length = window.durationMs ?? (window.id === undefined ? undefined : WINDOW_LENGTH[window.id]);
  if (length === undefined) return window.label;
  if (length === 7 * DAY) return t("usage.window.week");
  if (length % DAY === 0) return t("usage.window.days", { days: formatNumber(length / DAY) });
  if (length % HOUR === 0) return t("usage.window.hours", { hours: formatNumber(length / HOUR) });
  return window.label;
}

/** The subscription `brainId` reports, when its quota could be read; null otherwise (signed out, own keys, not read). */
function availableUsage(brainId: string): Extract<BrainUsage, { kind: "available" }> | null {
  const usage = usageView()?.brains.find((brain) => brain.brainId === brainId)?.usage;
  return usage?.kind === "available" ? usage : null;
}

/** The plan name an AI's own app reports ("Max", "Pro"), for the badge beside its name on AI accounts. */
export function planOf(brainId: string): string | null {
  return availableUsage(brainId)?.plan ?? null;
}

/**
 * AI accounts (settings review 2026-12-10, ADR-065 D3; Mira-style side by side, owner 2026-12-11): an AI's quota inside
 * its own row, its windows side by side (5-hour beside weekly, more wrap below), each its name and share used, a thin
 * bar and when it resets, as its own app reports it, read on this computer and never sent anywhere. Nothing shows when
 * the quota was not read; a reached limit says so in words.
 */
export function AgentUsage(props: { brainId: string }) {
  return (
    <If when={availableUsage(props.brainId)}>
      {(usage) => (
        <View testID={`usage-brain-${props.brainId}`} class="w-80 gap-1.5">
          <If when={usage().rateLimited}>
            <Text class="text-xs text-warning">{t("usage.rateLimited")}</Text>
          </If>
          <View class="flex-row flex-wrap gap-x-4 gap-y-2">
            <Each of={usage().windows} key={(window) => window.id ?? window.label}>
              {(window) => <WindowTile brainId={props.brainId} window={window()} />}
            </Each>
          </View>
          <If when={usage().credits?.balance}>
            {(balance) => <Text class="text-xs text-muted-foreground">{t("usage.credits", { balance: balance() })}</Text>}
          </If>
        </View>
      )}
    </If>
  );
}

function WindowTile(props: { brainId: string; window: UsageWindow }) {
  const name = () => {
    const scope = props.window.scope;
    const window = windowName(props.window);
    return scope !== undefined && scope.kind !== "account" ? t("usage.windowFor", { window, model: scope.name }) : window;
  };
  const ratio = () => Math.min(1, Math.max(0, props.window.usedRatio));
  const reset = () => resetText(props.window.resetsAt);
  const used = () => t("usage.used", { percent: percent(ratio()) });
  const valueText = () => {
    const resets = reset();
    return resets === null ? used() : t("usage.usedAndReset", { used: used(), reset: resets });
  };
  return (
    <View testID={`usage-window-${props.brainId}-${props.window.id ?? props.window.label}`} class="w-36 gap-1">
      <View class="flex-row items-baseline gap-2">
        <Text class="flex-1 min-w-0 line-clamp-1 text-xs text-muted-foreground">{name()}</Text>
        <Text class={`text-xs font-medium tabular-nums ${ratio() >= 0.8 ? "text-warning" : "text-foreground"}`}>{percent(ratio())}</Text>
      </View>
      <Progress
        size="sm"
        tone={ratio() >= 0.8 ? "warning" : "default"}
        value={Math.round(ratio() * 100)}
        accessibilityLabel={name()}
        valueText={valueText()}
      />
      <If when={reset()}>
        {(text) => <Text class="line-clamp-1 text-xs tabular-nums text-muted-foreground">{text()}</Text>}
      </If>
    </View>
  );
}

/**
 * AI accounts' plan section (ADR-065 D3): the product's own meter when the build has one, and its billing page in the
 * browser. Nothing here is a price: the app does no billing arithmetic.
 */
export function PlanSection() {
  return (
    <If when={usageView()}>
      {(view) => (
        <>
          <If when={view().productMeter}>
            {(meter) => <ProductMeterSection meter={meter()} billingUrl={view().billingUrl} />}
          </If>
          <If when={view().productMeter === null ? view().billingUrl : null}>
            {(url) => (
              <Section title={t("usage.plan")}>
                <BillingRow url={url()} />
              </Section>
            )}
          </If>
        </>
      )}
    </If>
  );
}

function ProductMeterSection(props: { meter: ProductMeterView; billingUrl: string | null }) {
  const title = () => (props.meter.status === "available" && props.meter.title ? props.meter.title : t("usage.plan"));
  return (
    <Section
      testID="usage-product"
      title={title()}
      trailing={
        props.meter.status === "available" && props.meter.planLabel ? (
          <Badge variant="secondary" accessibilityLabel={props.meter.planLabel}>{props.meter.planLabel}</Badge>
        ) : undefined
      }
    >
      <If when={props.meter.status === "disconnected"}>
        <Row label={t("usage.meter.disconnected")}>
          <Button testID="usage-product-connect" variant="outline" size="sm" onPress={() => openSettings("connectors")}>
            {t("usage.meter.connect")}
          </Button>
        </Row>
      </If>
      <If when={props.meter.status === "unavailable" ? props.meter : null}>
        {(unavailable) => (
          <Row testID="usage-product-unavailable">
            <Text role="alert" class="flex-1 text-xs text-destructive">{t("usage.meter.unavailable", { error: unavailable().message })}</Text>
          </Row>
        )}
      </If>
      <If when={props.meter.status === "available" ? props.meter : null}>
        {(available) => (
          <>
            <If when={available().rows.length === 0}>
              <Row>
                <Text class="flex-1 text-xs text-muted-foreground">{t("usage.meter.empty")}</Text>
              </Row>
            </If>
            <Each of={available().rows} key="index">
              {(row) => <MeterRow row={row()} />}
            </Each>
          </>
        )}
      </If>
      <If when={props.billingUrl}>
        {(url) => <BillingRow url={url()} />}
      </If>
    </Section>
  );
}

function MeterRow(props: { row: ProductMeterRow }) {
  const amount = (value: number) => t("usage.meter.amount", { value: formatNumber(value), unit: props.row.unit });
  const value = () => {
    const parts = [props.row.limit === null
      ? amount(props.row.used)
      : t("usage.meter.ofLimit", { used: formatNumber(props.row.used), limit: amount(props.row.limit) })];
    if (props.row.pending > 0) parts.push(t("usage.meter.pending", { amount: amount(props.row.pending) }));
    const reset = resetText(props.row.reset);
    if (reset !== null) parts.push(reset);
    return parts.join(" · ");
  };
  return (
    <Row testID={`usage-meter-${props.row.label}`}>
      <If
        when={props.row.limit}
        else={
          <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-2">
            <Text class="flex-1 min-w-32 text-sm text-foreground">{props.row.label}</Text>
            <Text class="text-xs tabular-nums text-muted-foreground">{value()}</Text>
          </View>
        }
      >
        {(limit) => (
          <Progress
            class="flex-1 min-w-0"
            value={Math.round(Math.min(1, props.row.used / limit()) * 100)}
            label={props.row.label}
            valueText={value()}
          />
        )}
      </If>
    </Row>
  );
}

/** ADR-065 D3c: the plan page opens in the browser, only an https link on the brand's own origins. */
function BillingRow(props: { url: string }) {
  const failed = signal(false);
  return (
    <Row label={t("usage.billing")} status={failed() ? t("usage.billingFailed") : undefined}>
      <Button
        testID="usage-billing"
        variant="outline"
        size="sm"
        onPress={() => void openAllowedExternalUrl(props.url).then((opened) => failed.set(!opened))}
      >
        <Icon name="external-link" />
        {t("usage.billingOpen")}
      </Button>
    </Row>
  );
}
