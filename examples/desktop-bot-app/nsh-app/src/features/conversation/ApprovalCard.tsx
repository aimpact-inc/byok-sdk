import { t } from "../../i18n.ts";
import { cleanup, effect, Text, untracked, View, type ViewRef } from "nsh";
import type { ToolApprovalView } from "../../../../src/host/conversation/view.ts";
import { claimApprovalFocus, workingCard } from "../../store.ts";
import { approvalDecisionControl } from "./decision.ts";
import { stepKind } from "./steps.ts";
import { Button, Card } from "../../ui/index.ts";

export interface ApprovalCardProps {
  /** The working row's current task id: read at each press, it changes when the Turn runs again. */
  taskId: () => string;
  approval: () => ToolApprovalView;
}

/**
 * One pending approval of the running Turn, asked in the conversation (#2697 D3): the question, the request it is about,
 * and the two answers (owner 2026-12-11: no explanatory lines, no ids). Reject comes first and takes the focus once, so
 * a held Return can only refuse.
 */
export function ApprovalCard(props: ApprovalCardProps) {
  const approvalId = () => props.approval().approvalId;
  const testID = () => `conv-approval-${approvalId()}`;
  // The tool waiting for its result is the one asking; without a card yet the request reads as a generic step.
  const kind = () => {
    const tool = workingCard(props.taskId())?.summary.activeTool;
    return tool === undefined ? "other" : stepKind(tool);
  };
  const decision = approvalDecisionControl(() => ({ taskId: props.taskId(), approvalId: approvalId() }));
  const busy = () => decision.running() !== null;

  let rejectButton: ViewRef | undefined;
  cleanup(() => {
    rejectButton = undefined;
  });
  effect(() => {
    const id = approvalId();
    untracked(() => {
      if (claimApprovalFocus(id)) rejectButton?.focus();
    });
  });

  return (
    <Card size="sm" variant="warning" testID={testID()} class="gap-2">
      <View role="group" accessibilityLabel={t(`conversation.approval.title.${kind()}`)} class="gap-2">
        <View class="flex-row items-center gap-2">
          <View accessibilityElementsHidden>
            <Text class="text-sm font-bold text-warning">!</Text>
          </View>
          <Text testID={`${testID()}-title`} role="header" accessibilityLevel={2} class="text-sm font-semibold text-foreground flex-1">
            {t(`conversation.approval.title.${kind()}`)}
          </Text>
        </View>
        <If when={props.approval().summary}>
          {(summary) => <Text testID={`${testID()}-summary`} class="text-sm text-foreground line-clamp-3">{summary()}</Text>}
        </If>
        <If when={decision.error()}>
          {(error) => (
            <View testID={`${testID()}-error`} role="alert">
              <Text class="text-xs text-destructive">{error()}</Text>
            </View>
          )}
        </If>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <Button
            testID={`${testID()}-reject`}
            variant="secondary"
            loading={decision.running() === "reject"}
            disabled={busy()}
            ref={(node) => {
              rejectButton = node;
            }}
            onPress={() => void decision.decide("reject")}
          >
            {t(`conversation.approval.reject.${kind()}`)}
          </Button>
          <Button
            testID={`${testID()}-always`}
            variant="outline"
            disabled={busy()}
            onPress={() => void decision.decide("approve", true)}
          >
            {t("conversation.approval.always")}
          </Button>
          <Button
            testID={`${testID()}-approve`}
            loading={decision.running() === "approve"}
            disabled={busy()}
            onPress={() => void decision.decide("approve")}
          >
            {t(`conversation.approval.approve.${kind()}`)}
          </Button>
        </View>
      </View>
    </Card>
  );
}
