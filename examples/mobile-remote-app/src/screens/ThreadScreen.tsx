import { cleanup, Scroll, signal, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Icon,
  Input,
  Spinner,
} from "nsh-design";
import { Text } from "nsh-design/typography";
import type { PhoneConversationItem } from "@byok-sdk/example-desktop-bot-app/phone-contract";
import { bottomBarInsetClass } from "../platform/safe-area.ts";
import {
  approvalDecisionKey,
  cardDecisionKey,
  questionDecisionKey,
  type MobileAppStore,
} from "../state/store.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

export interface ThreadScreenProps {
  store: MobileAppStore;
  botId: string;
  threadId: string;
  onOpenReport: (botId: string, itemKey: string, title: string) => void;
}

function itemRenderKey(item: PhoneConversationItem): string {
  switch (item.kind) {
    case "question":
      return `${item.key}:${item.answer ?? ""}:${item.closed ? "c" : "o"}`;
    case "card":
      return `${item.key}:${item.phase}`;
    case "working":
      return `${item.key}:${item.turnId}:${item.approvals?.map((a) => a.approvalId).join(",") ?? ""}`;
    default:
      return item.key;
  }
}

/**
 * Thread view: live streaming drafts, send (`thread.send`), cancel (`thread.cancel`),
 * report summaries (`thread.report`), and Host-authoritative inline Asks / cards.
 */
export function ThreadScreen(props: ThreadScreenProps) {
  const composerText = signal("");
  const sending = signal(false);
  const questionAnswers = signal<Readonly<Record<string, string>>>({});

  void props.store.selectThread(props.botId, props.threadId);
  cleanup(() => {
    if (props.store.selectedThreadId() === props.threadId) {
      props.store.clearSelectedThread();
    }
  });

  const thread = () => {
    const active = props.store.activeThread();
    if (!active || active.botId !== props.botId || active.threadId !== props.threadId) return null;
    return active;
  };

  const liveDraft = () => props.store.liveDrafts()[`${props.botId}:${props.threadId}`] ?? null;
  const cancellableTurnId = () => thread()?.cancellable[0] ?? null;

  const handleSend = async () => {
    const text = composerText().trim();
    if (!text || sending()) return;
    sending.set(true);
    try {
      const ok = await props.store.sendTurn(props.botId, props.threadId, text);
      if (ok) composerText.set("");
    } finally {
      sending.set(false);
    }
  };

  const renderItem = (item: PhoneConversationItem) => {
    switch (item.kind) {
      case "input":
        return (
          <View class="items-end">
            <View
              testID={`msg-input-${item.key}`}
              class="max-w-[85%] rounded-2xl bg-secondary px-3.5 py-2.5"
            >
              <Text class="text-sm text-secondary-foreground">{item.text}</Text>
            </View>
          </View>
        );

      case "reply":
        return (
          <Card testID={`msg-reply-${item.key}`} size="sm">
            <CardContent class="py-3">
              <Text class="text-sm text-foreground">{item.text}</Text>
            </CardContent>
          </Card>
        );

      case "prompt":
        return (
          <View class="rounded-xl border border-border bg-muted px-3.5 py-2.5 gap-1">
            <Text class="text-xs font-medium text-muted-foreground">{item.origin}</Text>
            <Text class="text-sm text-foreground">{item.text}</Text>
          </View>
        );

      case "working": {
        const draftText = () => {
          const live = liveDraft();
          if (live && live.turnId === item.turnId) return live.draft.text;
          return item.draft?.text ?? "";
        };
        return (
          <Card testID={`msg-working-${item.turnId}`} size="sm">
            <CardHeader>
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Spinner class="size-4" />
                  <Text class="text-xs font-medium text-muted-foreground">Working</Text>
                </View>
                <Button
                  testID={`cancel-turn-${item.turnId}`}
                  size="xs"
                  variant="outline"
                  disabled={props.store.connectionState() !== "ready"}
                  onPress={() => void props.store.cancelTurn(item.turnId)}
                >
                  <Icon name="square" size={12} />
                  Stop
                </Button>
              </View>
            </CardHeader>
            <If when={draftText().length > 0}>
              <CardContent class="pt-0">
                <Text testID="live-draft-text" class="text-sm text-foreground">
                  {draftText()}
                </Text>
              </CardContent>
            </If>
            <If when={(item.approvals?.length ?? 0) > 0 && item.taskId !== undefined}>
              <CardContent class="gap-2 pt-0">
                <Each of={item.approvals ?? []} key={(a) => a.approvalId}>
                  {(approval) => {
                    const key = () => approvalDecisionKey(item.taskId!, approval().approvalId);
                    const locked = () => props.store.actionsDisabled(key());
                    return (
                      <View class="rounded-lg border border-border bg-muted p-3 gap-2.5">
                        <Text class="text-sm font-medium text-foreground">
                          {approval().summary ?? "Approve tool action"}
                        </Text>
                        <View class="flex-row gap-2">
                          <Button
                            testID={`inline-approve-${approval().approvalId}`}
                            size="sm"
                            class="flex-1"
                            disabled={locked()}
                            onPress={() => void props.store.approveTool(item.taskId!, approval().approvalId)}
                          >
                            Approve
                          </Button>
                          <Button
                            testID={`inline-reject-${approval().approvalId}`}
                            size="sm"
                            variant="outline"
                            class="flex-1"
                            disabled={locked()}
                            onPress={() => void props.store.rejectTool(item.taskId!, approval().approvalId)}
                          >
                            Reject
                          </Button>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </CardContent>
            </If>
          </Card>
        );
      }

      case "ended":
        return (
          <View class="items-center py-1">
            <Badge variant="outline">{item.end.conclusion}</Badge>
          </View>
        );

      case "card": {
        const key = cardDecisionKey(item.id);
        const isPending = item.phase === "pending";
        const locked = () => props.store.actionsDisabled(key);
        const note = () => props.store.unconfirmedNote(key);
        return (
          <Card testID={`thread-card-${item.id}`} size="sm">
            <CardHeader>
              <View class="flex-row items-center justify-between gap-2">
                <Badge variant={isPending ? "default" : "secondary"}>
                  {isPending ? "Confirm" : item.phase}
                </Badge>
                <If when={note() !== null}>
                  <Badge variant="destructive">Not confirmed</Badge>
                </If>
              </View>
              <CardTitle>{item.summary}</CardTitle>
            </CardHeader>
            <If when={isPending}>
              <CardFooter class="flex-row gap-2 pt-0">
                <Button
                  testID={`thread-confirm-${item.id}`}
                  size="sm"
                  class="flex-1"
                  disabled={locked()}
                  onPress={() => void props.store.decideCard(item.id, "confirmed")}
                >
                  Confirm
                </Button>
                <Button
                  testID={`thread-decline-${item.id}`}
                  size="sm"
                  variant="outline"
                  class="flex-1"
                  disabled={locked()}
                  onPress={() => void props.store.decideCard(item.id, "rejected")}
                >
                  Decline
                </Button>
              </CardFooter>
            </If>
          </Card>
        );
      }

      case "question": {
        const key = questionDecisionKey(props.botId, item.key);
        const isPending = item.answer === undefined && !item.closed;
        const locked = () => props.store.actionsDisabled(key);
        const currentAnswer = () => {
          const explicit = questionAnswers()[item.key];
          if (explicit !== undefined) return explicit;
          return item.question.answerKind === "single_choice" ? item.question.recommended : "";
        };
        const setAnswer = (val: string) =>
          questionAnswers.update((prev) => ({ ...prev, [item.key]: val }));

        return (
          <Card testID={`thread-question-${item.key}`} size="sm">
            <CardHeader>
              <Badge variant={isPending ? "default" : "secondary"}>
                {item.answer !== undefined ? "Answered" : item.closed ? "Closed" : "Question"}
              </Badge>
              <CardTitle>{item.question.question}</CardTitle>
            </CardHeader>
            <CardContent class="gap-2 pt-0">
              <If when={item.answer !== undefined}>
                <Text class="text-sm text-muted-foreground">{item.answer}</Text>
              </If>
              <If when={isPending && item.question.answerKind === "single_choice"}>
                <View class="gap-2">
                  <Each
                    of={item.question.answerKind === "single_choice" ? [...item.question.options] : []}
                    key={(opt) => opt.id}
                  >
                    {(opt) => (
                      <Button
                        testID={`thread-q-opt-${item.key}-${opt().id}`}
                        size="sm"
                        variant={currentAnswer() === opt().id ? "secondary" : "outline"}
                        disabled={locked()}
                        onPress={() => setAnswer(opt().id)}
                      >
                        {opt().label}
                      </Button>
                    )}
                  </Each>
                </View>
              </If>
              <If when={isPending && item.question.answerKind === "text"}>
                <Input
                  testID={`thread-q-input-${item.key}`}
                  value={currentAnswer()}
                  onChange={(e) => setAnswer(e.value)}
                  placeholder="Your answer"
                />
              </If>
            </CardContent>
            <If when={isPending}>
              <CardFooter class="pt-0">
                <Button
                  testID={`thread-q-send-${item.key}`}
                  size="sm"
                  class="flex-1"
                  disabled={locked() || currentAnswer().trim().length === 0}
                  onPress={() => void props.store.answerQuestion(props.botId, item.key, currentAnswer().trim())}
                >
                  Answer
                </Button>
              </CardFooter>
            </If>
          </Card>
        );
      }

      case "report":
        return (
          <Card testID={`thread-report-${item.key}`} size="sm">
            <CardContent class="py-3">
              <Button
                testID={`open-report-${item.key}`}
                variant="outline"
                onPress={() => props.onOpenReport(props.botId, item.key, item.title)}
              >
                <Icon name="file-text" />
                {item.title}
                <Icon name="chevron-right" />
              </Button>
            </CardContent>
          </Card>
        );

      case "widget":
        return (
          <View class="flex-row items-center gap-2 rounded-lg border border-border bg-muted px-3 py-2">
            <Icon name="monitor" size={14} class="text-muted-foreground" />
            <Text class="text-xs text-muted-foreground">
              {item.component} · Desktop view
            </Text>
          </View>
        );

      case "clear":
      case "threads":
        return null;
    }
  };

  return (
    <View testID="thread-screen" class="flex-1 bg-background">
      <Scroll
        testID="thread-scroll"
        keyboardShouldPersistTaps="handled"
        class="flex-1"
        contentClass="px-4 pt-3 pb-4 gap-3"
        refreshing={props.store.refreshing()}
        onRefresh={() => void props.store.refresh()}
      >
        <ConnectionBanner store={props.store} />

        <If when={thread() !== null}>
          <Each of={thread()?.items ?? []} key={itemRenderKey}>
            {(item) => renderItem(item())}
          </Each>
        </If>
      </Scroll>

      <View class={`border-t border-border bg-background ${bottomBarInsetClass()}`}>
        <View class="flex-row items-center gap-2 px-3 py-2.5">
          <View class="flex-1">
            <Input
              testID="thread-composer-input"
              value={composerText()}
              onChange={(e) => composerText.set(e.value)}
              placeholder="Message…"
              returnKeyType="send"
              onSubmit={() => void handleSend()}
            />
          </View>
          <If
            when={cancellableTurnId() !== null && composerText().trim().length === 0}
            else={
              <Button
                testID="thread-send-btn"
                disabled={sending() || composerText().trim().length === 0 || props.store.connectionState() !== "ready"}
                onPress={() => void handleSend()}
              >
                <Icon name="send" />
                Send
              </Button>
            }
          >
            <Button
              testID="thread-stop-btn"
              variant="destructive"
              disabled={props.store.connectionState() !== "ready"}
              onPress={() => {
                const id = cancellableTurnId();
                if (id) void props.store.cancelTurn(id);
              }}
            >
              <Icon name="square" />
              Stop
            </Button>
          </If>
        </View>
      </View>
    </View>
  );
}
