import { formatElapsed, formatNumber, t, tCount } from "../../i18n.ts";
import { failureText } from "../../statusCopy.ts";
import { cleanup, Text, View } from "nsh";
import type { ConversationItem } from "../../../../src/host/conversation/view.ts";
import { clockNow, holdClock, workingCard } from "../../store.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { stepCount, stepLines } from "./steps.ts";
import { Card } from "../../ui/index.ts";
import { MarkdownView } from "../../components/index.ts";
import { openChatLink } from "../browser/state.ts";
import { RunWithoutAskingLink } from "../settings/RunWithoutAsking.tsx";

type WorkingItem = Extract<ConversationItem, { kind: "working" }>;

/**
 * The running Turn (#2697 D4): "Working on it · <elapsed>", or what keeps it from starting, and the Turn's number in its thread (#2847), its latest steps in words, a line when it waits for an
 * approval; then one approval card per pending approval and the streaming draft. The task id comes from the latest view on every read: a Turn that runs again has a new one.
 */
export function WorkingRow(props: { item: () => WorkingItem }) {
  cleanup(holdClock());
  const taskId = () => props.item().taskId;
  const card = () => {
    const id = taskId();
    return id === undefined ? undefined : workingCard(id);
  };
  const draft = () => props.item().draft;
  const approvals = () => props.item().approvals ?? [];
  const heading = () => {
    const reason = props.item().blocked;
    if (reason === undefined) return t("conversation.workingOnIt");
    if (reason === "budget_exhausted") return t("threads.reason.blockedLimit");
    const detail = failureText(reason);
    return detail === undefined ? t("conversation.waiting") : t("conversation.waitingDetail", { reason: detail });
  };
  const elapsed = () => {
    const startedAt = props.item().startedAt;
    return startedAt === undefined ? null : t("conversation.elapsed", { time: formatElapsed(clockNow() - startedAt) });
  };
  const ordinal = () => card()?.turnOrdinal;
  const steps = () => stepLines(card());
  const testID = () => `conv-work-${props.item().turnId}`;
  return (
    <View class="gap-3">
      <Card size="sm" testID={testID()} class="gap-2">
        <View accessibilityState={{ busy: true }} class="gap-2">
          <View class="flex-row items-center gap-2">
            <View accessibilityElementsHidden>
              <Text class="text-sm text-muted-foreground">◐</Text>
            </View>
            <Text class="text-sm font-medium text-foreground">{heading()}</Text>
            <If when={elapsed()}>
              {(text) => (
                <Text testID={`${testID()}-elapsed`} class="text-sm text-muted-foreground tabular-nums">
                  {text()}
                </Text>
              )}
            </If>
            <If when={ordinal()}>
              {(n) => (
                <Text testID={`${testID()}-ordinal`} class="ml-auto text-xs text-muted-foreground tabular-nums">
                  {t("conversation.turnOrdinal", { n: formatNumber(n()) })}
                </Text>
              )}
            </If>
          </View>
          <If when={props.item().gathered}>
            {(count) => (
              <Text testID={`${testID()}-gathered`} accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">
                {tCount("conversation.gathered", count())}
              </Text>
            )}
          </If>
          <View role="list" accessibilityLabel={t("conversation.steps")} class="gap-1.5">
            <Each of={steps()} key={(line) => line.key}>
              {(line) => (
                <View accessible accessibilityLabel={`${line().text} ${stepCount(line())}`.trim()} class="flex-row items-center gap-2">
                  <View class="w-4 items-center" accessibilityElementsHidden>
                    <Text class="text-sm text-muted-foreground">{line().glyph}</Text>
                  </View>
                  <Text class="text-sm text-foreground">{line().text}</Text>
                  <If when={line().count > 1}>
                    <Text class="text-sm text-muted-foreground tabular-nums">{stepCount(line())}</Text>
                  </If>
                </View>
              )}
            </Each>
            <If when={approvals().length > 0}>
              <View accessible accessibilityLabel={t("conversation.waitingApproval")} class="flex-row items-center gap-2">
                <View class="w-4 items-center" accessibilityElementsHidden>
                  <Text class="text-sm font-bold text-warning">!</Text>
                </View>
                <Text class="text-sm text-foreground">{t("conversation.waitingApproval")}</Text>
              </View>
            </If>
          </View>
        </View>
        <RunWithoutAskingLink testID={`${testID()}-settings`} reason={props.item().blocked} />
      </Card>
      <If when={taskId()}>
        <Each of={approvals()} key={(approval) => approval.approvalId}>
          {(approval) => (
            <ApprovalCard taskId={() => taskId()!} approval={approval} />
          )}
        </Each>
      </If>
      <If when={draft()}>
        {(current) => (
          <MarkdownView testID={`conv-draft-${props.item().turnId}`} markdown={current().text} streaming streamingCaret onLinkPress={openChatLink} />
        )}
      </If>
      <If when={draft()?.state === "failed"}>
        <Text class="text-xs text-muted-foreground">{t("conversation.draftFailed")}</Text>
      </If>
    </View>
  );
}
