import { Scroll, signal, View } from "nsh";
import { Alert, AlertTitle, Badge, Button, Card, CardContent, CardFooter, CardHeader, CardTitle, Icon, Input, Spinner } from "nsh-design";
import { Text } from "nsh-design/typography";
import { SAFE_AREA_BOTTOM_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore, UnifiedAsk } from "../state/store.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

export interface AskDetailScreenProps {
  store: MobileAppStore;
  askKey: string;
}

/**
 * Single Ask / approval / confirmation card detail screen.
 * One primary action (`default`), one secondary (`outline`), disabled whenever
 * Host state is stale or reconciling (ADR-0079 D7).
 */
export function AskDetailScreen(props: AskDetailScreenProps) {
  const selectedOption = signal<string | null>(null);
  const freeText = signal("");

  const ask = (): UnifiedAsk | undefined => props.store.findAsk(props.askKey);
  const locked = () => props.store.actionsDisabled(props.askKey);
  const busy = () => props.store.isDecisionInFlight(props.askKey);
  const unconfirmed = () => props.store.unconfirmedNote(props.askKey);

  return (
    <Scroll
      testID="ask-detail-screen"
      keyboardShouldPersistTaps="handled"
      class="flex-1 bg-background"
      contentClass={`px-4 pt-3 pb-8 gap-4 ${SAFE_AREA_BOTTOM_CLASS}`}
    >
      <ConnectionBanner store={props.store} />

      <If when={unconfirmed() !== null}>
        <Alert testID="ask-unconfirmed-alert" variant="warning">
          <AlertTitle>{unconfirmed()!}</AlertTitle>
        </Alert>
      </If>

      <If
        when={ask() !== undefined}
        else={
          <Card>
            <CardContent class="items-center gap-2 py-8">
              <Icon name="circle-check" size={28} class="text-muted-foreground" />
              <Text class="text-base font-medium text-foreground">Resolved</Text>
            </CardContent>
          </Card>
        }
      >
        {() => {
          const item = () => ask()!;

          if (item().kind === "approval") {
            const approval = () => item() as Extract<UnifiedAsk, { kind: "approval" }>;
            const isPending = () => approval().status === "pending";
            return (
              <Card testID="approval-detail-card">
                <CardHeader>
                  <View class="flex-row items-center justify-between gap-2">
                    <Badge variant={isPending() ? "default" : "secondary"}>
                      {approval().status === "pending"
                        ? "Pending"
                        : approval().status === "approved"
                          ? "Approved"
                          : approval().status === "rejected"
                            ? "Rejected"
                            : "Resolved"}
                    </Badge>
                    <If when={approval().botId !== undefined}>
                      <Text class="text-xs text-muted-foreground">{approval().botId}</Text>
                    </If>
                  </View>
                  <CardTitle>{approval().summary}</CardTitle>
                </CardHeader>

                <If when={isPending()}>
                  <CardFooter class="flex-row gap-3 pt-2">
                    <Button
                      testID="ask-approve-btn"
                      class="flex-1"
                      disabled={locked()}
                      onPress={() => void props.store.approveTool(approval().taskId, approval().approvalId)}
                    >
                      <If when={busy()} else={<Icon name="check" />}>
                        <Spinner class="size-4" />
                      </If>
                      Approve
                    </Button>
                    <Button
                      testID="ask-reject-btn"
                      variant="outline"
                      class="flex-1"
                      disabled={locked()}
                      onPress={() => void props.store.rejectTool(approval().taskId, approval().approvalId)}
                    >
                      Reject
                    </Button>
                  </CardFooter>
                </If>
              </Card>
            );
          }

          if (item().kind === "card") {
            const card = () => item() as Extract<UnifiedAsk, { kind: "card" }>;
            const isPending = () => card().phase === "pending";
            const statusText = () => {
              const phase = card().phase;
              if (phase === "pending") return "Pending";
              if (phase === "rejected" || phase === "cancelled") return "Declined";
              if (phase === "expired") return "Expired";
              if (phase === "failed") return "Failed";
              if (phase === "resolved") return "Resolved";
              return "Confirmed";
            };
            return (
              <Card testID="confirm-detail-card">
                <CardHeader>
                  <View class="flex-row items-center justify-between gap-2">
                    <Badge variant={isPending() ? "default" : "secondary"}>{statusText()}</Badge>
                    <If when={card().undoability === "not-undoable"}>
                      <Badge variant="destructive">Cannot undo</Badge>
                    </If>
                  </View>
                  <CardTitle>{card().summary}</CardTitle>
                </CardHeader>

                <If when={isPending()}>
                  <CardFooter class="flex-row gap-3 pt-2">
                    <Button
                      testID="card-confirm-btn"
                      class="flex-1"
                      disabled={locked()}
                      onPress={() => void props.store.decideCard(card().cardId, "confirmed")}
                    >
                      <If when={busy()} else={<Icon name="check" />}>
                        <Spinner class="size-4" />
                      </If>
                      Confirm
                    </Button>
                    <Button
                      testID="card-decline-btn"
                      variant="outline"
                      class="flex-1"
                      disabled={locked()}
                      onPress={() => void props.store.decideCard(card().cardId, "rejected")}
                    >
                      Decline
                    </Button>
                  </CardFooter>
                </If>
              </Card>
            );
          }

          const questionAsk = () => item() as Extract<UnifiedAsk, { kind: "question" }>;
          const isPending = () => questionAsk().answer === undefined && !questionAsk().closed;
          const qSpec = () => questionAsk().question;
          const chosen = () => {
            const spec = qSpec();
            if (selectedOption() !== null) return selectedOption()!;
            if (spec?.answerKind === "single_choice") return spec.recommended;
            return "";
          };

          const choiceOptions = () => {
            const spec = qSpec();
            return spec?.answerKind === "single_choice" ? spec.options : [];
          };

          return (
            <Card testID="question-detail-card">
              <CardHeader>
                <Badge variant={isPending() ? "default" : "secondary"}>
                  {questionAsk().answer !== undefined ? "Answered" : questionAsk().closed ? "Closed" : "Question"}
                </Badge>
                <CardTitle>{questionAsk().prompt}</CardTitle>
              </CardHeader>

              <CardContent class="gap-3">
                <If when={questionAsk().answer !== undefined}>
                  <View class="rounded-lg bg-muted px-3 py-2.5">
                    <Text class="text-sm font-medium text-foreground">{questionAsk().answer}</Text>
                  </View>
                </If>

                <If when={isPending() && qSpec()?.answerKind === "single_choice"}>
                  <View class="gap-2">
                    <Each of={choiceOptions()} key={(opt) => opt.id}>
                      {(opt) => {
                        const isSelected = () => chosen() === opt().id;
                        return (
                          <Button
                            testID={`question-opt-${opt().id}`}
                            variant={isSelected() ? "secondary" : "outline"}
                            disabled={locked()}
                            onPress={() => selectedOption.set(opt().id)}
                          >
                            <Icon name={isSelected() ? "circle-dot" : "circle"} />
                            {opt().label}
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </If>

                <If when={isPending() && qSpec()?.answerKind !== "single_choice"}>
                  <Input
                    testID="question-text-input"
                    value={freeText()}
                    onChange={(e) => freeText.set(e.value)}
                    placeholder="Your answer"
                    returnKeyType="send"
                  />
                </If>
              </CardContent>

              <If when={isPending()}>
                <CardFooter class="pt-2">
                  <Button
                    testID="question-answer-btn"
                    class="flex-1"
                    disabled={
                      locked()
                      || (qSpec()?.answerKind === "single_choice" ? chosen().length === 0 : freeText().trim().length === 0)
                    }
                    onPress={() => {
                      const val = qSpec()?.answerKind === "single_choice" ? chosen() : freeText().trim();
                      void props.store.answerQuestion(questionAsk().botId, questionAsk().itemKey, val);
                    }}
                  >
                    <If when={busy()} else={<Icon name="send" />}>
                      <Spinner class="size-4" />
                    </If>
                    Answer
                  </Button>
                </CardFooter>
              </If>
            </Card>
          );
        }}
      </If>
    </Scroll>
  );
}
