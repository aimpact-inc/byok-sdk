import { t } from "../../i18n.ts";
import { effect, Scroll, signal, Text, untracked, View } from "nsh";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  backToThreadList,
  closeThread,
  effectsView,
  hostReady,
  markThreadViewed,
  openThread,
  renameThread,
  reopenThread,
  selectedBot,
  panelThreadRead,
  panelThreadView,
  showEffectsPreview,
} from "../../store.ts";
import type { BotView, ConversationItem, ThreadView } from "../../../../src/host/conversation/view.ts";
import { ProgressCount, StatusGlyph } from "../threads/StatusGlyph.tsx";
import { progressLabel, statusLine, threadErrorText, threadFacts, threadName } from "../threads/copy.ts";
import type { MentionTarget } from "../threads/mention.ts";
import { createCommand } from "./command.ts";
import { Composer, type SuggestedMessages } from "./Composer.tsx";
import { Transcript } from "./Transcript.tsx";
import { Button, Icon, Input, Spinner } from "../../ui/index.ts";

/**
 * One thread's conversation and its message field (DESIGN.md §23, §24): the centre's `main`, or a thread in the right
 * panel's Threads tab, where the owner talks to that thread directly (owner 2026-12-08). A closed thread says so above its
 * composer, with Reopen: a message to a closed thread reopens it and then sends (ADR-057 D7). Showing a thread that is
 * ready for review marks it viewed (ADR-057 D6).
 */
export function ThreadChat(props: { bot: BotView; current: ThreadView; testID: string; class: string; opensAnswers?: boolean }) {
  markViewedWhileShown(() => props.current);
  const current = () => props.current;
  return (
    <View testID={props.testID} class={props.class}>
      <If when={props.bot.archived}>
        <Text testID="conv-archived" class="text-xs text-muted-foreground">{t("conversation.archivedHint")}</Text>
      </If>
      <Transcript
        botId={current().botId}
        threadId={current().threadId}
        items={current().items}
        forwardTargets={current().forwardTargets}
        opensAnswers={props.opensAnswers === true}
      />
      <View class="shrink-0 gap-3">
        <If when={current().thread.state === "closed"}>
          <ClosedThread thread={current()} archived={props.bot.archived} />
        </If>
        <Composer
          botId={current().botId}
          threadId={current().threadId}
          closed={current().thread.state === "closed"}
          mentionTargets={mentionTargets(current())}
          cancellable={current().cancellable}
          archived={props.bot.archived}
          hostRunning={hostReady()}
          bot={props.bot}
          suggested={suggested(current())}
        />
      </View>
    </View>
  );
}

/** A row that only shows what the reply over it found: its Turn's figures, report, brief or updated reports (ADR-0090). */
const showsAnswer = (item: ConversationItem) =>
  item.kind === "report" || item.kind === "brief" || item.kind === "update" || (item.kind === "widget" && item.shown.as !== "action");

/** The next messages the thread's last reply suggested, while only its own answer follows it and nothing runs. */
function suggested(current: ThreadView): SuggestedMessages | undefined {
  const last = current.items.findLast((item) => !showsAnswer(item));
  if (last?.kind !== "reply" || last.suggestions === undefined || current.cancellable.length > 0) return undefined;
  return { replyKey: last.key, messages: last.suggestions };
}

/** What the composer's `@` completes: the Bot's other open threads among the thread's forward targets (DESIGN.md §25). */
function mentionTargets(current: ThreadView): MentionTarget[] {
  return current.forwardTargets
    .filter((target) => target.botId === current.botId)
    .map((target) => ({ threadId: target.threadId, name: threadName(target) }));
}

/**
 * A thread opened in the right panel's Threads tab (owner 2026-12-08, as Claude Projects' Threads panel): ‹ Back to the
 * list and its head, then its conversation and message field, beside the centre's `main`. It reads the thread when it
 * shows; until the read lands it shows a spinner, and a thread the Bot no longer lists says so.
 */
export function ThreadPane() {
  const view = () => panelThreadView();
  const failure = () => {
    const error = panelThreadRead.error();
    return error === undefined || view() !== undefined ? null : bridgeErrorText(error);
  };
  return (
    <View testID="inspector-thread" class="flex-1 min-h-0">
      <If
        when={view()}
        else={
          <Scroll class="flex-1" contentClass="px-2 pt-2 pb-4 gap-3">
            <BackButton />
            <If
              when={view() === null}
              else={
                <If
                  when={failure()}
                  else={
                    <View class="flex-row items-center gap-2 px-2" accessibilityState={{ busy: true }}>
                      <Spinner />
                      <Text class="text-sm text-muted-foreground">{t("conversation.loadingBot")}</Text>
                    </View>
                  }
                >
                  {(message) => (
                    <View role="alert" testID="inspector-thread-error" class="px-2">
                      <Text class="text-sm text-destructive">{t("conversation.unavailable", { error: message() })}</Text>
                    </View>
                  )}
                </If>
              }
            >
              <View testID="conv-thread-missing" class="px-2">
                <Text class="text-sm text-muted-foreground">{t("threads.missing")}</Text>
              </View>
            </If>
          </Scroll>
        }
      >
        {(current) => (
          <View class="flex-1 min-h-0">
            <ThreadRow current={current()} />
            <If when={selectedBot()}>
              {(bot) => (
                <ThreadChat
                  bot={bot()}
                  current={current()}
                  testID="conversation-thread-tab"
                  class="flex-1 min-h-0 px-3 pt-3 pb-3 gap-3"
                />
              )}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/** ‹ Back: the Threads tab shows its list again (as Claude Projects' Threads panel). */
function BackButton() {
  return (
    <Button testID="inspector-thread-back" variant="ghost" size="icon-sm" accessibilityLabel={t("threads.backToList")} onPress={backToThreadList}>
      <Icon name="chevron-left" />
    </Button>
  );
}

/**
 * Marks the thread shown viewed while it is ready for review (ADR-057 D6), once for each Turn end that made it so. The
 * key is that end's position (`reviewSeq`), not the transcript time: a Turn can end without writing a row.
 */
function markViewedWhileShown(shown: () => ThreadView | undefined): void {
  const marked = new Set<string>();
  effect(() => {
    const current = shown();
    if (current === undefined || current.thread.status !== "ready_for_review" || !hostReady()) return;
    const id = current.threadId;
    const key = `${id}:${current.thread.reviewSeq ?? ""}`;
    if (marked.has(key)) return;
    marked.add(key);
    // A failed mark leaves the thread ready for review; the next view of it marks again.
    untracked(() => void markThreadViewed(id).catch(() => marked.delete(key)));
  });
}

/** The Host's limit of a thread title, in code points (ADR-057, `THREAD_TITLE_MAX_LENGTH`). */
const TITLE_MAX = 80;

/**
 * The head of a thread in the right panel (DESIGN.md §23, owner 2026-12-08): ‹ Back to the list, the title (Rename edits
 * it in place), the status line, and Close or Reopen. Under it, the facts beside the status: which AI works on it and why the Bot chose
 * it, that it started over, that it changed the Bot's memory, and a link to its browser and computer steps in Preview.
 * A thread a Bot opened names the thread it was opened from, which pressing opens here in its place.
 */
function ThreadRow(props: { current: ThreadView }) {
  const command = createCommand(threadErrorText);
  const thread = () => props.current.thread;
  const closed = () => thread().state === "closed";
  const toggle = () => void command.run(() => (closed() ? reopenThread(thread().id) : closeThread(thread().id)));
  const editing = signal<string | null>(null);
  const saveTitle = () => {
    const title = editing()?.trim() ?? "";
    if (title === "" || command.busy()) return;
    if (title === thread().title) {
      editing.set(null);
      return;
    }
    void command.run(() => renameThread(thread().id, title)).then(() => {
      if (command.error() === null) editing.set(null);
    });
  };
  const facts = () => threadFacts(thread());
  const steps = () => (effectsView()?.threadPreviews[thread().id] ?? []).length;
  return (
    <View class="shrink-0">
      <View testID="conv-thread-row" class="gap-0.5 pl-2 pr-2 pt-2 pb-2">
        <View class="min-h-8 flex-row items-center gap-1">
          <BackButton />
          <If
            when={editing() !== null}
            else={
              <View class="min-w-0 flex-1 flex-row items-center gap-1">
                <Text role="header" accessibilityLevel={2} class="min-w-0 shrink text-sm font-semibold text-foreground truncate">
                  {threadName(thread())}
                </Text>
                <Button
                  testID="conv-thread-rename"
                  variant="ghost"
                  size="icon-sm"
                  accessibilityLabel={t("threads.rename")}
                  disabled={!hostReady() || closed()}
                  onPress={() => editing.set(thread().title ?? "")}
                >
                  <Icon name="pencil" />
                </Button>
              </View>
            }
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-1">
              <View class="min-w-0 flex-1">
                <Input
                  testID="conv-thread-title-input"
                  size="sm"
                  autoFocus
                  value={editing() ?? ""}
                  maxLength={TITLE_MAX}
                  accessibilityLabel={t("threads.renameLabel")}
                  onChange={(e) => editing.set(e.value)}
                  onSubmit={saveTitle}
                />
              </View>
              <Button testID="conv-thread-rename-save" variant="ghost" size="icon-sm" accessibilityLabel={t("common.save")} loading={command.busy()} onPress={saveTitle}>
                <Icon name="check" />
              </Button>
              <Button testID="conv-thread-rename-cancel" variant="ghost" size="icon-sm" accessibilityLabel={t("common.cancel")} onPress={() => editing.set(null)}>
                <Icon name="x" />
              </Button>
            </View>
          </If>
          <Button
            testID={closed() ? "conv-thread-reopen" : "conv-thread-close"}
            variant="ghost"
            size="sm"
            loading={command.busy() && editing() === null}
            disabled={!hostReady()}
            onPress={toggle}
          >
            {t(closed() ? "threads.reopen" : "threads.close")}
          </Button>
        </View>
        <View class="flex-row items-center gap-1.5 pl-9">
          <StatusGlyph status={thread().status} testID="conv-thread-working" />
          <Text
            testID="conv-thread-status"
            accessibilityLabel={[statusLine(thread()), ...(thread().progress === undefined ? [] : [progressLabel(thread().progress!)])].join(", ")}
            class="text-xs min-w-0 flex-1 text-muted-foreground truncate"
          >
            {statusLine(thread())}
          </Text>
          <ProgressCount progress={thread().progress} testID="conv-thread-progress" />
        </View>
      </View>
      <If when={facts().length > 0 || steps() > 0}>
        <View testID="conv-thread-facts" class="flex-row flex-wrap items-center gap-x-3 gap-y-1 pl-11 pr-4 pb-2">
          <If when={facts().length > 0}>
            <Text testID="conv-thread-facts-text" class="text-xs text-muted-foreground">{facts().join(" · ")}</Text>
          </If>
          <If when={steps() > 0}>
            <Button testID="conv-thread-preview" variant="link" size="sm" onPress={showEffectsPreview}>
              {t("threads.showSteps")}
            </Button>
          </If>
        </View>
      </If>
      <If when={thread().parent}>
        {(parent) => (
          <View class="flex-row items-center gap-1 pl-11 pr-4 pb-2">
            <Text class="text-xs text-muted-foreground">{t("threads.openedFrom")}</Text>
            <Button
              testID="conv-thread-parent"
              variant="link"
              size="sm"
              onPress={() => openThread(props.current.botId, parent().threadId)}
            >
              {threadName(parent())}
            </Button>
          </View>
        )}
      </If>
      <If when={command.error()}>
        {(message) => (
          <View testID="conv-thread-error" role="alert" class="px-4 pb-2">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** A closed thread's line above the composer (ADR-057 D7): a message reopens it, and Reopen reopens it without one. */
function ClosedThread(props: { thread: ThreadView; archived: boolean }) {
  const command = createCommand(threadErrorText);
  return (
    <View testID="conv-thread-closed" class="gap-2 items-start px-4">
      <Text class="text-sm text-muted-foreground">{t("threads.closedNotice")}</Text>
      <Button
        testID="conv-thread-closed-reopen"
        variant="outline"
        size="sm"
        loading={command.busy()}
        disabled={props.archived || !hostReady()}
        onPress={() => void command.run(() => reopenThread(props.thread.threadId))}
      >
        {t("threads.reopen")}
      </Button>
      <If when={command.error()}>
        {(message) => (
          <View role="alert">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
    </View>
  );
}
