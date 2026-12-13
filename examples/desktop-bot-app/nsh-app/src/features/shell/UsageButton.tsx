import { signal, Text, View } from "nsh";
import { formatNumber, t } from "../../i18n.ts";
import type { RuntimeQuotaView } from "../../../../src/bridge/domains/usage.ts";
import { toBridgeCallError } from "../../bridge.ts";
import { openSettings, refreshUsage, usageView, type SettingsPage } from "../../store.ts";
import { Avatar, Button, Icon, Popover, Progress, Separator } from "../../ui/index.ts";
import { cn } from "../../ui/index.ts";

/** From this share of a window on, the line and the bar turn to the warning colour (P-Usage board). */
export const NEAR_LIMIT = 0.8;

/** One AI in the usage popover: its fullest window, or why it has none. */
export interface UsageSummary {
  runtimeId: string;
  label: string;
  plan: string | null;
  /** 0 to 1 of the fullest window; null without a window. */
  ratio: number | null;
  resetsAt: string | null;
  limited: boolean;
  state: "quota" | "signedOut" | "none";
}

export function usageSummary(runtime: RuntimeQuotaView): UsageSummary {
  const base = { runtimeId: runtime.runtimeId, label: runtime.label, plan: null, ratio: null, resetsAt: null, limited: false };
  const usage = runtime.usage;
  if (usage.kind === "available") {
    const fullest = usage.windows.reduce<(typeof usage.windows)[number] | null>(
      (top, window) => (top === null || window.usedRatio > top.usedRatio ? window : top),
      null,
    );
    return {
      ...base,
      plan: usage.plan ?? null,
      ratio: fullest === null ? null : Math.min(1, Math.max(0, fullest.usedRatio)),
      resetsAt: fullest?.resetsAt ?? null,
      limited: usage.rateLimited === true,
      state: fullest === null && usage.rateLimited !== true ? "none" : "quota",
    };
  }
  if (usage.kind === "reauth_required" || usage.kind === "unavailable") return { ...base, state: "signedOut" };
  return { ...base, state: "none" };
}

const percent = (ratio: number) => formatNumber(ratio, { style: "percent", maximumFractionDigits: 0 });

/** "1天21时" / "1d 21h": how long until `at` resets, in the popover's short form; null once past or unknown. */
export function shortReset(at: string | null, now = Date.now()): string | null {
  if (at === null) return null;
  const left = Date.parse(at) - now;
  if (!Number.isFinite(left) || left <= 0) return null;
  const days = Math.floor(left / 86_400_000);
  const hours = Math.floor((left % 86_400_000) / 3_600_000);
  const minutes = Math.floor((left % 3_600_000) / 60_000);
  if (days > 0) return t("usage.short.days", { days: formatNumber(days), hours: formatNumber(hours) });
  if (hours > 0) return t("usage.short.hours", { hours: formatNumber(hours), minutes: formatNumber(minutes) });
  return t("usage.short.minutes", { minutes: formatNumber(Math.max(1, minutes)) });
}

const near = (summary: UsageSummary) => summary.limited || (summary.ratio ?? 0) >= NEAR_LIMIT;

/** The share in words: "45%", "Limit reached", or "—". */
function shareText(summary: UsageSummary): string {
  if (summary.limited) return t("usage.rateLimited");
  return summary.ratio === null ? "—" : percent(summary.ratio);
}

/**
 * The sidebar's usage line and its compact popover (P-Usage board, owner 2026-12-07: compact only). The line names the
 * two fullest AIs; the popover lists each AI with its fullest window, when it resets and how much is used, and leads to
 * Settings › Usage and AI accounts. No AI shows nothing.
 */
export function UsageButton() {
  const open = signal(false);
  const refreshing = signal(false);
  const refreshError = signal<string | null>(null);
  const summaries = () => (usageView()?.runtimes ?? []).map(usageSummary);
  const headline = () =>
    summaries()
      .filter((summary) => summary.ratio !== null || summary.limited)
      .sort((a, b) => (b.limited ? 2 : (b.ratio ?? 0)) - (a.limited ? 2 : (a.ratio ?? 0)))
      .slice(0, 2);
  const go = (page: SettingsPage) => {
    open.set(false);
    openSettings(page);
  };
  const refresh = async () => {
    if (refreshing()) return;
    refreshing.set(true);
    refreshError.set(null);
    try {
      await refreshUsage();
    } catch (error) {
      refreshError.set(toBridgeCallError(error).message);
    } finally {
      refreshing.set(false);
    }
  };
  return (
    <If when={summaries().length > 0}>
      <View class="px-2 pb-1">
        <Popover
          testID="usage-popover"
          open={open()}
          onOpenChange={(next) => open.set(next)}
          placement="top"
          align="start"
          class="w-96 gap-1 p-2"
          trigger={
            <Button
              testID="usage-chip"
              variant="ghost"
              size="sm"
              class="h-auto w-full flex-col items-stretch justify-start gap-1 py-1.5"
              accessibilityLabel={t("usage.popover.title")}
            >
              <If when={headline().length > 0} else={
                <View class="flex-row items-center gap-1.5">
                  <Icon name="gauge" />
                  <Text class="text-xs text-muted-foreground">{t("usage.popover.title")}</Text>
                </View>
              }>
                {/* One line per AI, as the popover's rows: the name gives way first, the share never truncates. */}
                <Each of={headline()} key={(summary) => summary.runtimeId}>
                  {(summary) => (
                    <View testID={`usage-chip-${summary().runtimeId}`} class="flex-row items-center gap-2">
                      <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">{summary().label}</Text>
                      <If when={summary().ratio !== null}>
                        <Progress
                          class="w-12"
                          size="sm"
                          tone={near(summary()) ? "warning" : "default"}
                          value={Math.round((summary().ratio ?? 0) * 100)}
                          accessibilityLabel={summary().label}
                          valueText={shareText(summary())}
                        />
                      </If>
                      <Text
                        class={cn(
                          "shrink-0 text-right text-xs font-medium tabular-nums",
                          summary().limited ? "" : "min-w-8",
                          near(summary()) ? "text-warning" : "text-foreground",
                        )}
                      >
                        {shareText(summary())}
                      </Text>
                    </View>
                  )}
                </Each>
              </If>
            </Button>
          }
        >
          <View class="flex-row items-center gap-2 px-2 py-1">
            <Text class="flex-1 text-sm font-semibold text-foreground">{t("usage.popover.title")}</Text>
            <Button
              testID="usage-popover-refresh"
              variant="ghost"
              size="icon-sm"
              loading={refreshing()}
              accessibilityLabel={t("common.refresh")}
              onPress={() => void refresh()}
            >
              <Icon name="refresh-cw" />
            </Button>
          </View>
          <If when={refreshError()}>
            {(message) => <Text role="alert" class="px-2 text-xs text-destructive">{t("usage.unavailable", { error: message() })}</Text>}
          </If>
          <Each of={summaries()} key={(summary) => summary.runtimeId}>
            {(summary) => <UsageRow summary={summary()} onPress={() => go("agents")} />}
          </Each>
          <Separator class="my-1" />
          <Button testID="usage-popover-add-account" variant="ghost" size="sm" class="w-full justify-start" onPress={() => go("agents")}>
            <Icon name="plus" />
            <Text class="flex-1 text-sm text-foreground">{t("agents.account.add")}</Text>
            <Icon name="chevron-right" />
          </Button>
          <Button testID="usage-popover-accounts" variant="ghost" size="sm" class="w-full justify-start" onPress={() => go("agents")}>
            <Icon name="user-round" />
            <Text class="flex-1 text-sm text-foreground">{t("usage.popover.accounts")}</Text>
            <Icon name="chevron-right" />
          </Button>
        </Popover>
      </View>
    </If>
  );
}

function UsageRow(props: { summary: UsageSummary; onPress: () => void }) {
  const id = () => `usage-popover-${props.summary.runtimeId}`;
  const reset = () => shortReset(props.summary.resetsAt);
  const description = () => {
    const parts = [props.summary.label];
    if (props.summary.state === "signedOut") parts.push(t("usage.signedOut"));
    else parts.push(shareText(props.summary));
    const left = reset();
    if (left !== null) parts.push(t("usage.resetsIn", { time: left }));
    return parts.join(", ");
  };
  return (
    <Button
      testID={id()}
      variant="ghost"
      class="h-auto w-full justify-start gap-3 px-2 py-2"
      accessibilityLabel={description()}
      onPress={props.onPress}
    >
      <Avatar name={props.summary.label} class="size-7" />
      <View class="flex-1 min-w-0 flex-row items-baseline gap-1 overflow-hidden">
        <Text class="shrink-0 text-sm text-foreground">{props.summary.label}</Text>
        <If when={props.summary.plan}>
          {(plan) => <Text class="min-w-0 shrink text-xs text-muted-foreground line-clamp-1">· {plan()}</Text>}
        </If>
      </View>
      <If when={props.summary.state === "signedOut"}>
        <Text testID={`${id()}-signed-out`} class="text-xs text-warning">{t("usage.signedOut")}</Text>
      </If>
      <If when={props.summary.state !== "signedOut"}>
        <View class="flex-row items-center gap-2">
          <If when={reset()}>
            {(left) => <Text class="text-xs tabular-nums text-muted-foreground">{left()}</Text>}
          </If>
          <If when={props.summary.ratio !== null}>
            <Progress
                class="w-14"
                size="sm"
                tone={near(props.summary) ? "warning" : "default"}
                value={Math.round((props.summary.ratio ?? 0) * 100)}
                accessibilityLabel={props.summary.label}
                valueText={shareText(props.summary)}
              />
          </If>
          <Text
            testID={`${id()}-share`}
            class={cn("min-w-9 text-right text-sm font-medium tabular-nums", near(props.summary) ? "text-warning" : "text-foreground")}
          >
            {shareText(props.summary)}
          </Text>
        </View>
      </If>
      <Icon name="chevron-right" />
    </Button>
  );
}
