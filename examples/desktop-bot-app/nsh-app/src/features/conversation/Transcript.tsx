import { formatDate, formatNumber, t, tCount } from "../../i18n.ts";
import { errorText, failureText, turnConclusionText } from "../../statusCopy.ts";
import { cleanup, effect, List, signal, Text, untracked, View } from "nsh";
import type { ConversationItem, ForwardTarget, PromptItem, TurnEnd } from "../../../../src/host/conversation/view.ts";
import {
  actOnItem, forwardItem, hostReady, historyUnfolded, itemActionDraft, selectedBotId, setHistoryUnfolded, setItemActionValues, setWidgetConfirmation,
  submitAction, widgetConfirmation,
} from "../../store.ts";
import {
  detailsShown, docTabs, INSPECTOR_MIN_WINDOW_WIDTH, isDetailItem, openThread, openWidgetDetail, pruneDocTabs, setDetailsShown, widgetDetail,
  windowWidth, type DetailItem,
} from "../../store.ts";
import type { ThreadReportPart } from "../../../../src/host/threads/report.ts";
import { needsConfirmation, WidgetConfirmation, type ActionSubmission } from "./genui/actions.tsx";
import { WidgetDetailSheet } from "./genui/Details.tsx";
import { BriefChip } from "./genui/Brief.tsx";
import { FigureChip, UpdateLine } from "./genui/FigureChip.tsx";
import { ReportChip } from "./genui/ReportChip.tsx";
import { panelTabs, type PanelTab } from "./genui/surface.ts";
import { AcceptedLine, WidgetCard, type RestoreFocus } from "./genui/WidgetCard.tsx";
import { PageCard } from "./pages/PageCard.tsx";
import { WorkingRow } from "./WorkCard.tsx";
import { ThreadRefs } from "../threads/ThreadCard.tsx";
import { linkTasks, taskOfLink, transcriptTasks, type TaskRef } from "./taskLinks.ts";
import { ConfirmCard } from "../effects/ConfirmCard.tsx";
import { RunWithoutAskingLink } from "../settings/RunWithoutAsking.tsx";
import { refusalText, STATUS_ICONS, statusText, threadBotName, threadErrorText, threadName } from "../threads/copy.ts";
import { createCommand, type Command } from "./command.ts";
import { BotReactions } from "./Reactions.tsx";
import { Button, Card, cn, Dialog, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuItem, focusRing, Icon, Input, motion, Separator } from "../../ui/index.ts";
import { Bubble, copyText, MarkdownView } from "../../components/index.ts";
import { openChatLink } from "../browser/state.ts";
import { hideMessage, isHidden, loadHiddenMessages, plainText } from "./messageActions.ts";
import { MessageMenu, type MessageMenuOwner } from "./MessageMenu.tsx";
import { Starters } from "./Starters.tsx";
import { ChoiceMeta } from "./ChoiceMeta.tsx";

type Item<K extends ConversationItem["kind"]> = Extract<ConversationItem, { kind: K }>;

/** A row the latest clear folds away; `clear`, `working` and `question` rows never fold. */
const isFolded = (item: ConversationItem) => "folded" in item && item.folded;

/**
 * Whether an item is a row of its own (ADR-0090): a widget that a report or a brief holds, or that its running Turn is
 * still gathering, shows only there; a report of a running Turn shows once the Turn ended.
 */
const isRow = (item: ConversationItem) =>
  item.kind === "widget"
    ? item.shown.as === "action" || item.shown.as === "inline" || item.shown.as === "figure"
    : !(item.kind === "report" && item.gathering === true);

/** An answer's one object that opens in the right panel: a report of an ended Turn or a Turn's brief. */
const isAnswer = (item: ConversationItem) => (item.kind === "report" && item.gathering !== true) || item.kind === "brief";

function endLabel(end: TurnEnd): string {
  if (end.backgroundUnavailable) {
    return t("conversation.backgroundUnavailable");
  }
  return turnConclusionText(end.conclusion);
}

/** Where a message of this thread can go (`thread.forward`): the thread's forward targets and the command that sends it. */
interface Forwarding {
  readonly botId: string;
  readonly threadId: string;
  readonly targets: readonly ForwardTarget[];
  readonly command: Command;
}

/** The Forward menu of an input or a reply: one item per target thread, the Bot's name first for another Bot's `main`. */
function ForwardMenu(props: { itemKey: string; forwarding: Forwarding }) {
  const label = (target: ForwardTarget) =>
    target.botId === props.forwarding.botId ? threadName(target) : `${threadBotName(target.botId)} · ${threadName(target)}`;
  const forward = (target: ForwardTarget) =>
    void props.forwarding.command.run(() =>
      forwardItem({
        botId: props.forwarding.botId,
        threadId: props.forwarding.threadId,
        itemKey: props.itemKey,
        toBotId: target.botId,
        toThreadId: target.threadId,
      }),
    );
  return (
    <If when={props.forwarding.targets.length > 0}>
      <DropdownMenu
        testID={`conv-forward-${props.itemKey}`}
        trigger={
          <Button
            variant="ghost"
            testID={`conv-forward-${props.itemKey}-open`}
            size="icon-sm"
            accessibilityLabel={t("conversation.forward")}
            disabled={props.forwarding.command.busy() || !hostReady()}
          >
            <Icon name="external-link" class="text-muted-foreground" />
          </Button>
        }
      >
        <Each of={props.forwarding.targets} key={(target) => target.threadId}>
          {(target) => (
            <DropdownMenuItem
              testID={`conv-forward-${props.itemKey}-${target().threadId}`}
              onSelect={() => forward(target())}
            >{t("conversation.forwardTo", { thread: label(target()) })}</DropdownMenuItem>
          )}
        </Each>
      </DropdownMenu>
    </If>
  );
}

/**
 * The icons under a message (owner 2026-12-11): Copy, which puts the message's plain text on the clipboard and shows a
 * check while the system confirms it took it, then Forward where the message can go elsewhere.
 */
function MessageActions(props: { itemKey: string; text: string; forwardable: boolean; forwarding: Forwarding; menu: MessageMenuOwner }) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  const copy = async () => {
    if (timer !== undefined) clearTimeout(timer);
    copied.set(await props.menu.copy(props.text));
    if (copied()) timer = setTimeout(() => copied.set(false), 2000);
  };
  return (
    <View testID={`conv-actions-${props.itemKey}`} class="flex-row items-center gap-0.5">
      <Button
        variant="ghost"
        testID={`conv-copy-${props.itemKey}`}
        size="icon-sm"
        accessibilityLabel={copied() ? t("message.copied") : t("message.copy")}
        onPress={() => void copy()}
      >
        <If when={copied()} else={<Icon name="copy" class="text-muted-foreground" />}>
          <Icon name="check" class="text-success" />
        </If>
      </Button>
      <If when={props.forwardable}>
        <ForwardMenu itemKey={props.itemKey} forwarding={props.forwarding} />
      </If>
    </View>
  );
}

function InputRow(props: { item: () => Item<"input">; forwarding: Forwarding; menu: MessageMenuOwner }) {
  return (
    <View class="items-end gap-1">
      <View class="shrink min-w-0 max-w-[80%]">
        <MessageMenu itemKey={props.item().key} text={props.item().text} markdown={false} owner={props.menu}>
          {/* Not selectable: a selection would take the right click, and the menu's Copy copies the whole message. */}
          <Bubble testID={`conv-row-${props.item().key}`} class="min-w-0">
            <Text class="text-sm text-bubble-user-foreground">{props.item().text}</Text>
          </Bubble>
        </MessageMenu>
      </View>
      <MessageActions itemKey={props.item().key} text={props.item().text} forwardable={props.item().forwardable} forwarding={props.forwarding} menu={props.menu} />
      <BotReactions itemKey={props.item().key} reactions={props.item().reactions} />
      <If when={props.item().refused}>
        {(code) => (
          <Text testID={`conv-row-${props.item().key}-refused`} class="text-xs text-destructive">
            {t("conversation.inputRefused", { reason: refusalText(code()) })}
          </Text>
        )}
      </If>
    </View>
  );
}

/** A pressed link in a reply: a task's link opens that task beside the conversation, any other goes to `openChatLink`. */
function openReplyLink(url: string, elsewhere: boolean): void {
  const task = taskOfLink(url);
  if (task === null) openChatLink(url, elsewhere);
  else openThread(task.botId, task.threadId);
}

/**
 * The Bot's reply in its own muted bubble at the leading edge (owner 2026-12-12, Claude Projects style), each task it
 * names a link that opens that task.
 */
function ReplyRow(props: {
  item: () => Item<"reply">;
  /** The tasks the reply's Turn handed out, hung under the bubble and above the reply's actions. */
  handedOut: () => Item<"threads"> | undefined;
  tasks: () => readonly TaskRef[];
  forwarding: Forwarding;
  menu: MessageMenuOwner;
}) {
  return (
    <View class="items-start gap-1">
      <View class="shrink min-w-0 max-w-[88%]">
        <MessageMenu itemKey={props.item().key} text={props.item().text} markdown owner={props.menu}>
          <Bubble testID={`conv-row-${props.item().key}-bubble`} tone="bot" class="min-w-0">
            <MarkdownView
              testID={`conv-row-${props.item().key}`}
              markdown={linkTasks(props.item().text, props.tasks())}
              selectable
              reading
              onLinkPress={openReplyLink}
            />
          </Bubble>
        </MessageMenu>
      </View>
      <If when={props.handedOut()}>
        {(handed) => <ThreadRefs testID={`conv-row-${handed().key}`} threads={handed().threads} />}
      </If>
      <MessageActions itemKey={props.item().key} text={plainText(props.item().text)} forwardable={props.item().forwardable} forwarding={props.forwarding} menu={props.menu} />
    </View>
  );
}

/** Who a prompt came from, in words: a forward names its author and thread, the others their origin. */
function promptLabel(item: PromptItem): string {
  const forward = item.forward;
  if (item.origin !== "forward" || forward === undefined) return t(`conversation.prompt.${item.origin}`);
  const author = forward.author === "owner" ? t("conversation.prompt.you") : threadBotName(forward.from?.botId ?? "");
  return forward.from === undefined
    ? t("conversation.prompt.forwardFrom", { author })
    : t("conversation.prompt.forwardFromThread", { author, thread: threadName(forward.from) });
}

/** What one thread said to another (ADR-057): a Bot's opening request, a message from `main`, or threads' reports to `main`. */
const BETWEEN_THREADS: ReadonlySet<PromptItem["origin"]> = new Set(["thread_open", "thread_message", "thread_report"]);

/** The first line of a text with words in it, as one line of plain words. */
const firstLine = (text: string): string => text.split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find((line) => line !== "") ?? "";

/** A collapsed prompt's one line: who said it and, after it, the first words. */
function betweenThreadsLine(item: PromptItem): { label: string; preview: string } {
  return { label: promptLabel(item), preview: firstLine(item.text) };
}

/**
 * The request of a Turn no owner input of this thread wrote (ADR-057): a Bot's opening request, a forwarded message with
 * its note, another Bot's request, or a routine run. It is quoted, never shown as the owner's own bubble. What threads
 * say to each other starts folded to one line and opens on a press (DESIGN.md §24), so it never crowds the conversation.
 */
function PromptRow(props: { item: () => PromptItem }) {
  return (
    <If when={BETWEEN_THREADS.has(props.item().origin)} else={<QuotedPrompt item={props.item} />}>
      {() => <BetweenThreadsPrompt item={props.item} />}
    </If>
  );
}

function QuotedPrompt(props: { item: () => PromptItem }) {
  return (
    <View testID={`conv-row-${props.item().key}`} class="gap-1 border-l-2 border-border pl-3">
      <Text class="text-xs text-muted-foreground">{promptLabel(props.item())}</Text>
      <MarkdownView markdown={props.item().text} selectable onLinkPress={openChatLink} />
      <If when={props.item().forward?.note}>
        {(note) => <Text class="text-xs text-muted-foreground">{t("conversation.prompt.note", { note: note() })}</Text>}
      </If>
    </View>
  );
}

function BetweenThreadsPrompt(props: { item: () => PromptItem }) {
  return (
    <If when={props.item().reports?.length} else={<FoldedPrompt item={props.item} />}>
      {() => <ReportsPrompt item={props.item} />}
    </If>
  );
}

/**
 * The tasks that reported, as one quiet label hung over the Bot's answer by a hairline elbow (owner 2026-12-12, Claude
 * Projects style): the task's title for one, "N tasks" for several. A press opens what each one said.
 */
function ReportsPrompt(props: { item: () => PromptItem }) {
  const key = () => `prompt:${props.item().key}`;
  const open = () => detailsShown(key());
  const reports = () => props.item().reports ?? [];
  const label = () => (reports().length === 1 ? reports()[0]!.title : tCount("conversation.prompt.tasks", reports().length));
  const spoken = () => reports().map((report) => `${report.title}, ${statusText(report.status)}`).join("; ");
  return (
    <View testID={`conv-row-${props.item().key}`} class="gap-2">
      <View class="flex-row pl-5">
        <View class="w-3.5 self-stretch">
          <View class="mt-3.5 flex-1 rounded-tl-lg border-l border-t border-border" />
        </View>
        <View
          testID={`conv-row-${props.item().key}-toggle`}
          accessible
          role="button"
          focusable
          accessibilityLabel={reports().length === 1 ? spoken() : `${label()}: ${spoken()}`}
          accessibilityState={{ expanded: open() }}
          onPress={() => setDetailsShown(key(), !open())}
          class={cn("ml-1 h-7 min-w-0 shrink flex-row items-center rounded-md px-2 hover:bg-accent active:opacity-80", focusRing, motion.color)}
        >
          <Text class="min-w-0 shrink line-clamp-1 text-sm text-muted-foreground">{label()}</Text>
        </View>
      </View>
      <If when={open()}>
        {() => (
          <View testID={`conv-row-${props.item().key}-body`} class="gap-3 pb-1 pl-10">
            <Each of={reports()} key={(report) => report.threadId}>{(report) => <ReportPart report={report()} />}</Each>
          </View>
        )}
      </If>
    </View>
  );
}

/** What one thread said to another, folded to one line that opens on a press (DESIGN.md §24). */
function FoldedPrompt(props: { item: () => PromptItem }) {
  const key = () => `prompt:${props.item().key}`;
  const open = () => detailsShown(key());
  const line = () => betweenThreadsLine(props.item());
  return (
    <View testID={`conv-row-${props.item().key}`} class="gap-2 border-l-2 border-border pl-1">
      <View
        testID={`conv-row-${props.item().key}-toggle`}
        accessible
        role="button"
        focusable
        accessibilityLabel={line().preview === "" ? line().label : `${line().label}: ${line().preview}`}
        accessibilityState={{ expanded: open() }}
        onPress={() => setDetailsShown(key(), !open())}
        class={cn("min-h-8 flex-row items-center gap-1.5 rounded-md px-2 hover:bg-accent/50 active:bg-accent", focusRing, motion.color)}
      >
        <Icon name="chevron-right" class={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200", open() && "rotate-90")} />
        <Text class="min-w-0 shrink line-clamp-1 text-xs font-medium text-foreground">{line().label}</Text>
        <If when={!open() && line().preview !== ""}>
          {() => <Text class="min-w-0 flex-1 line-clamp-1 text-xs text-muted-foreground">{line().preview}</Text>}
        </If>
      </View>
      <If when={open()}>
        {() => (
          <View testID={`conv-row-${props.item().key}-body`} class="gap-3 pb-1 pl-2">
            <MarkdownView markdown={props.item().text} selectable onLinkPress={openChatLink} />
          </View>
        )}
      </If>
    </View>
  );
}

/** One thread's report, opened: the thread and where it stands, what it said, and a way to open the thread beside. */
function ReportPart(props: { report: ThreadReportPart }) {
  const status = () => STATUS_ICONS[props.report.status];
  return (
    <View class="gap-1">
      <View class="flex-row items-center gap-1.5">
        <Icon name={status().icon} class={cn("size-3.5 shrink-0", status().tone)} />
        <Text class="min-w-0 shrink line-clamp-1 text-xs font-medium text-foreground">{props.report.title}</Text>
        <Text class="shrink-0 text-xs text-muted-foreground">{statusText(props.report.status)}</Text>
        <View class="flex-1" />
        <Button
          testID={`conv-report-open-${props.report.threadId}`}
          variant="ghost"
          size="xs"
          onPress={() => {
            const botId = selectedBotId();
            if (botId !== null) openThread(botId, props.report.threadId);
          }}
        >
          {t("conversation.prompt.openThread")}
        </Button>
      </View>
      <MarkdownView markdown={props.report.summary} selectable onLinkPress={openChatLink} />
    </View>
  );
}

/** A clear: a separator line with when it happened; folded rows above it no longer reach the Bot. */
function ClearRow(props: { item: () => Item<"clear"> }) {
  const at = () => formatDate(props.item().at);
  return (
    <View
      testID={`conv-row-${props.item().key}`}
      accessible
      accessibilityLabel={t("conversation.clearedLabel", { at: at() })}
      class="flex-row items-center gap-3 py-1"
    >
      <View class="flex-1">
        <Separator />
      </View>
      <Text class="text-xs text-muted-foreground">{t("conversation.cleared", { at: at() })}</Text>
      <View class="flex-1">
        <Separator />
      </View>
    </View>
  );
}

/**
 * A Turn that ended without a reply: one quiet line (nothing here waits on the user), and the way to the setting that
 * stopped it when there is one. The button sits outside the line, which screen readers take as one element.
 */
function EndedRow(props: { item: () => Item<"ended"> }) {
  const detail = () => failureText(props.item().end.reason);
  const glyph = () => (props.item().end.conclusion === "failed" ? "✕" : "○");
  return (
    <View class="items-start gap-1.5">
      <View
        testID={`conv-row-${props.item().key}`}
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={detail() === undefined ? endLabel(props.item().end) : `${endLabel(props.item().end)}. ${detail()}`}
        class="gap-0.5"
      >
        <Text class="text-xs text-muted-foreground">{`${glyph()} ${endLabel(props.item().end)}`}</Text>
        <If when={detail()}>
          <Text class="text-xs text-muted-foreground">{detail()}</Text>
        </If>
      </View>
      <RunWithoutAskingLink testID={`conv-row-${props.item().key}-settings`} reason={props.item().end.reason} />
    </View>
  );
}

/** A choice answer as the owner saw it: its option's label, else the text as given. */
function answerLabel(options: readonly { readonly id: string; readonly label: string }[], answer: string): string {
  return options.find((option) => option.id === answer)?.label ?? answer;
}

function QuestionRow(props: { item: () => Item<"question"> }) {
  const botId = selectedBotId()!;
  const itemKey = () => props.item().key;
  const draft = () => itemActionDraft(itemKey());
  const busy = () => draft()?.running === true;
  const error = () => {
    const code = draft()?.error;
    return code == null ? null : errorText(code);
  };
  const answer = () => {
    const value = draft()?.values.answer;
    return typeof value === "string" ? value : "";
  };
  const question = () => props.item().question;
  const options = () => {
    const current = question();
    return current.answerKind === "single_choice" ? current.options : [];
  };
  /** The option the Bot recommends: drawn filled and named so, never preselected. */
  const recommended = () => {
    const current = question();
    return current.answerKind === "single_choice" ? current.recommended : undefined;
  };
  const choice = () => {
    const current = question();
    return current.answerKind === "single_choice" ? current : undefined;
  };
  /** The option K8 picks when the question expires unanswered. */
  const fallback = () => choice()?.expires?.default;
  const open = () => props.item().answer === undefined && props.item().closed !== true;
  const submit = (value: string) => void actOnItem({ botId, itemKey: itemKey(), action: "answer", values: { answer: value } });
  return (
    <Card size="sm">
      <Text class="text-sm text-foreground">{question().question}</Text>
      <If when={open() ? choice() : undefined}>
        {(current) => (
          <ChoiceMeta
            testID={`conv-question-${props.item().id}`}
            undoable={current().undoable}
            expiresAt={props.item().expiresAt}
            defaultLabel={current().options.find((option) => option.id === current().expires?.default)?.label}
          />
        )}
      </If>
      <If
        when={open()}
        else={
          <View class="flex-row items-center gap-1">
            <If when={props.item().answeredBy === "expiry"}>
              <View testID={`conv-question-${props.item().id}-expired`}>
                <Icon name="clock" class="size-3.5 text-muted-foreground" />
              </View>
            </If>
            <Text
              class="text-xs text-muted-foreground"
              accessibilityLabel={props.item().answeredBy === "expiry"
                ? t("choice.answeredOnExpiry", { answer: answerLabel(options(), props.item().answer ?? "") })
                : undefined}
            >
              {props.item().answer === undefined
                ? t("conversation.questionClosed")
                : t("conversation.answered", { answer: answerLabel(options(), props.item().answer ?? "") })}
            </Text>
          </View>
        }
      >
        <If
          when={question().answerKind === "single_choice"}
          else={
            <View class="flex-row items-center gap-2">
              <View class="flex-1">
                <Input
                  testID={`conv-answer-${props.item().id}`}
                  accessibilityLabel={t("conversation.answerLabel", { question: question().question })}
                  value={answer()}
                  disabled={busy()}
                  onChange={(e) => setItemActionValues(itemKey(), { answer: e.value })}
                  onSubmit={() => {
                    if (answer() !== "" && !busy()) {
                      submit(answer());
                    }
                  }}
                />
              </View>
              <Button
                testID={`conv-answer-${props.item().id}-submit`}
                loading={busy()}
                disabled={answer() === ""}
                onPress={() => submit(answer())}
              >
                {t("conversation.answer")}
              </Button>
            </View>
          }
        >
          <View class="flex-row flex-wrap items-center gap-2">
            <Each of={options()} key={(option) => option.id}>
              {(option) => (
                <Button
                  testID={`conv-answer-${props.item().id}-${option().id}`}
                  variant={option().id === recommended() ? "default" : "outline"}
                  disabled={busy()}
                  onPress={() => submit(option().id)}
                >
                  <If when={option().id === fallback()}>
                    <Icon name="clock" />
                  </If>
                  <Text>{option().id === recommended() ? t("conversation.recommendedOption", { label: option().label }) : option().label}</Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </If>
      <If when={error()}>
        <View role="alert" testID={`conv-answer-${props.item().id}-error`}>
          <Text class="text-xs text-destructive">{error()}</Text>
        </View>
      </If>
    </Card>
  );
}

/** What the transcript keeps for its widget and report rows, by item key (a widget's key is its id). */
interface WidgetOwner {
  botId: string;
  threadId: string;
  expand: (itemKey: string, restoreFocus: RestoreFocus, tab: PanelTab) => void;
  /** A submission from a widget's surface: a destructive one, or one with a confirmation, asks first. */
  act: (submission: ActionSubmission) => void;
}

function WidgetRow(props: { item: () => Item<"widget">; owner: WidgetOwner }) {
  const key = () => props.item().key;
  // An action card the Host accepted folds to one line (ADR-0090).
  const accepted = () => props.item().shown.as === "action" && (props.item().acceptedActions ?? []).length > 0;
  // A verified figure answers as a chip under the reply (ADR-0090 D5); reactive so `replaces` can switch modes.
  const figure = () => (props.item().shown.as === "figure" ? props.item().figure ?? null : null);
  return (
    <If
      when={figure()}
      else={
        <If
          when={!accepted()}
          else={<AcceptedLine item={props.item()} onExpand={(restoreFocus, tab) => props.owner.expand(key(), restoreFocus, tab)} />}
        >
          <WidgetCard
            botId={props.owner.botId}
            item={props.item()}
            mode={props.item().shown.as === "inline" ? "inline" : "action"}
            onAct={(action, values) => props.owner.act({ botId: props.owner.botId, itemKey: key(), rev: props.item().rev, action, values })}
            onExpand={(restoreFocus, tab) => props.owner.expand(key(), restoreFocus, tab)}
          />
        </If>
      }
    >
      {(shown) => (
        <FigureChip
          itemKey={key()}
          figure={shown()}
          onOpen={(restoreFocus) => props.owner.expand(key(), restoreFocus, panelTabs(props.item())[0]!)}
        />
      )}
    </If>
  );
}

/** One mounted row: its branch is chosen once, and it reads `item()` as the same key and kind update (a streaming draft). */
function RowFor(props: {
  botId: string;
  item: () => ConversationItem;
  tasks: () => readonly TaskRef[];
  handedOut: (replyKey: string) => Item<"threads"> | undefined;
  owner: WidgetOwner;
  forwarding: Forwarding;
  menu: MessageMenuOwner;
}) {
  switch (props.item().kind) {
    case "input":
      return <InputRow item={props.item as () => Item<"input">} forwarding={props.forwarding} menu={props.menu} />;
    case "reply":
      return (
        <ReplyRow
          item={props.item as () => Item<"reply">}
          handedOut={() => props.handedOut(props.item().key)}
          tasks={props.tasks}
          forwarding={props.forwarding}
          menu={props.menu}
        />
      );
    case "prompt":
      return <PromptRow item={props.item as () => PromptItem} />;
    case "clear":
      return <ClearRow item={props.item as () => Item<"clear">} />;
    case "working":
      return <WorkingRow item={props.item as () => Item<"working">} />;
    case "ended":
      return <EndedRow item={props.item as () => Item<"ended">} />;
    case "question":
      return <QuestionRow item={props.item as () => Item<"question">} />;
    case "widget":
      return <WidgetRow item={props.item as () => Item<"widget">} owner={props.owner} />;
    case "threads":
      return <ThreadRefs testID={`conv-row-${props.item().key}`} threads={(props.item() as Item<"threads">).threads} />;
    case "report": {
      const item = props.item as () => Item<"report">;
      return <ReportChip item={item()} onOpen={(restoreFocus) => props.owner.expand(item().key, restoreFocus, "report")} />;
    }
    case "brief": {
      const item = props.item as () => Item<"brief">;
      return (
        <BriefChip
          botId={props.botId}
          threadId={props.owner.threadId}
          item={item()}
          onOpen={(restoreFocus) => props.owner.expand(item().key, restoreFocus, "report")}
        />
      );
    }
    case "update": {
      const item = props.item as () => Item<"update">;
      return <UpdateLine item={item()} onOpen={(reportKey, restoreFocus) => props.owner.expand(reportKey, restoreFocus, "report")} />;
    }
    case "page":
      return <PageCard botId={props.botId} item={(props.item as () => Item<"page">)()} />;
    case "card":
      return <ConfirmCard item={props.item as () => Item<"card">} />;
  }
}

export interface TranscriptProps {
  botId: string;
  threadId: string;
  items: readonly ConversationItem[];
  /** Where an input or a reply of this thread can be forwarded (ADR-057 D4b). */
  forwardTargets: readonly ForwardTarget[];
  /**
   * The centre's conversation (ADR-0090): an answer's report or brief that lands while it shows opens in the right
   * panel, on a window wide enough for it. A thread in the right panel opens none: the panel is where it shows.
   */
  opensAnswers?: boolean;
}

/**
 * The conversation; rows above the latest clear fold behind one toggle (per Bot, in the store) and stay. An input K8
 * took and every reply offer Forward to the thread's forward targets; a forward opens the target thread.
 */
export function Transcript(props: TranscriptProps) {
  const forwarding: Forwarding = {
    get botId() { return props.botId; },
    get threadId() { return props.threadId; },
    get targets() { return props.forwardTargets; },
    command: createCommand(threadErrorText),
  };
  void loadHiddenMessages();
  /** What a bubble's Copy said: shown a moment as one polite line, a failure until the next copy. */
  const copyNotice = signal<"copied" | "failed" | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const deleting = signal<string | null>(null);
  const deleteFailed = signal(false);
  cleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });
  const menu: MessageMenuOwner = {
    get botId() { return props.botId; },
    get threadId() { return props.threadId; },
    copy: (text) => {
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyNotice.set(null);
      return copyText(text).then((result) => {
        // `requested`: the platform has not confirmed the clipboard took it, so no "Copied." (ADR-0055 D3).
        if (result === "requested") return false;
        copyNotice.set(result === "failed" ? "failed" : "copied");
        if (result === "written") copyTimer = setTimeout(() => copyNotice.set(null), 2000);
        return result === "written";
      });
    },
    remove: (itemKey) => {
      deleteFailed.set(false);
      deleting.set(itemKey);
    },
  };
  const confirmDelete = () => {
    const itemKey = deleting();
    if (itemKey === null) return;
    void hideMessage(props.botId, props.threadId, itemKey).then(
      () => deleting.set(null),
      () => deleteFailed.set(true),
    );
  };
  const shown = () => props.items.filter((item) => !((item.kind === "input" || item.kind === "reply") && isHidden(props.botId, props.threadId, item.key)));
  const folded = () => shown().filter(isFolded).length;
  /** The tasks this conversation handed out or heard from, named as links in its replies. */
  const tasks = () => transcriptTasks(props.botId, props.items);
  /** Task references right after a reply belong to it: they hang under its bubble, above its actions, in its row. */
  const handedOutBy = () => {
    const byReply = new Map<string, Item<"threads">>();
    const rows = visible();
    rows.forEach((item, index) => {
      const before = rows[index - 1];
      if (item.kind === "threads" && before?.kind === "reply") byReply.set(before.key, item);
    });
    return byReply;
  };
  const handedOut = (replyKey: string) => handedOutBy().get(replyKey);
  const rows = () => {
    const hung = new Set([...handedOutBy().values()].map((item) => item.key));
    return visible().filter((item) => isRow(item) && !hung.has(item.key));
  };
  const unfolded = () => historyUnfolded(props.botId);
  const visible = () => (unfolded() ? shown() : shown().filter((item) => !isFolded(item)));
  const widget = (key: string) =>
    visible().find((item): item is Item<"widget"> => item.kind === "widget" && item.key === key) ?? null;
  const detailItem = (itemKey: string) =>
    visible().find((item): item is DetailItem => isDetailItem(item) && item.key === itemKey) ?? null;

  // One confirmation at a time, kept in the store; this transcript draws it only when one of its widgets asked (the
  // centre and the right panel each hold a transcript). Its item is derived from the request, so the two never disagree.
  const asked = signal(false);
  const askedItem = () => {
    const request = widgetConfirmation();
    return request === null || !asked() ? null : widget(request.itemKey);
  };
  // The store keeps the open documents (#2702 D11, the right panel's document tabs). Each leaves with its widget or
  // report, and all leave with this transcript. The one shown is the narrow window's `Sheet`.
  const expandedItem = () => {
    const detail = widgetDetail();
    return detail === null || detail.botId !== props.botId || detail.threadId !== props.threadId ? null : detailItem(detail.itemKey);
  };
  // The confirmation closes when its request clears; the dialog gives the focus back to where it was.
  const closeConfirmation = () => {
    asked.set(false);
    setWidgetConfirmation(null);
  };
  // An item that a clear folds or the Host drops unmounts its overlay; its state goes too, so it does not reopen.
  effect(() => {
    if (widgetConfirmation() === null) asked.set(false);
    else if (asked() && askedItem() === null) untracked(closeConfirmation);
  });
  effect(() => {
    const mine = docTabs().filter((doc) => doc.botId === props.botId && doc.threadId === props.threadId);
    const held = new Set(mine.filter((doc) => detailItem(doc.itemKey) !== null).map((doc) => doc.itemKey));
    if (mine.length > held.size) untracked(() => pruneDocTabs(props.botId, props.threadId, (itemKey) => held.has(itemKey)));
  });
  // The documents stay with their thread, not with this transcript: a document shown in the right panel hides the
  // right panel's thread, whose transcript then unmounts (the store forgets them when their thread tab or Bot goes).
  cleanup(() => {
    if (untracked(asked)) setWidgetConfirmation(null);
  });

  // An answer that lands while this conversation shows opens beside it (ADR-0090), on a window wide enough for the
  // right panel and unless the panel shows another thread's document. Answers already there when it mounts do not.
  let answersSeen: Set<string> | null = null;
  effect(() => {
    const answers = shown().filter((item) => isAnswer(item) && !isFolded(item)).map((item) => item.key);
    if (answersSeen === null) {
      answersSeen = new Set(answers);
      return;
    }
    const seen = answersSeen;
    const landed = answers.filter((key) => !seen.has(key));
    for (const key of landed) seen.add(key);
    if (!props.opensAnswers || landed.length === 0) return;
    untracked(() => {
      const open = widgetDetail();
      const elsewhere = open?.open === true && (open.botId !== props.botId || open.threadId !== props.threadId);
      if (windowWidth() < INSPECTOR_MIN_WINDOW_WIDTH || elsewhere) return;
      openWidgetDetail(props.botId, props.threadId, landed.at(-1)!, "report", () => {});
    });
  });

  const submit = (submission: ActionSubmission) => void submitAction(submission);
  const owner: WidgetOwner = {
    botId: props.botId,
    get threadId() { return props.threadId; },
    expand: (itemKey, restoreFocus, tab) => openWidgetDetail(props.botId, props.threadId, itemKey, tab, restoreFocus),
    act: (submission) => {
      const item = untracked(() => widget(submission.itemKey));
      if (item === null) return;
      if (!needsConfirmation(item.actions[submission.action])) return submit(submission);
      asked.set(true);
      setWidgetConfirmation(submission);
    },
  };
  return (
    <View class="flex-1 min-h-0 gap-2">
      <If when={folded() > 0}>
        <Button
          testID="conv-fold-toggle"
          variant="ghost"
          size="sm"
          accessibilityHint={unfolded() ? t("conversation.hideEarlierHint") : t("conversation.showEarlierHint")}
          onPress={() => setHistoryUnfolded(props.botId, !unfolded())}
        >
          {t(unfolded() ? "conversation.hideEarlier" : "conversation.showEarlier", { count: formatNumber(folded()) })}
        </Button>
      </If>
      <If when={forwarding.command.error()}>
        {(message) => (
          <View testID="conv-forward-error" role="alert">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
      <If when={copyNotice()}>
        {(notice) => (
          <View testID="conv-copy-notice" role={notice() === "failed" ? "alert" : undefined} accessibilityLiveRegion="polite">
            <Text class={notice() === "failed" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
              {t(notice() === "failed" ? "message.copyFailed" : "message.copied")}
            </Text>
          </View>
        )}
      </If>
      <List
        testID="conv-transcript"
        role="list"
        accessibilityLabel={t("section.conversation")}
        class="flex-1 min-h-0"
        contentClass="gap-3 p-1"
        each={rows()}
        keyExtractor={(item) => item.key}
        estimatedItemSize={64}
        alignment="bottom"
        initialScrollAtEnd
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
        empty={
          // The Claude app's new chat: one line above the composer, then a few tasks to start from (§31).
          <View class="items-center gap-6 px-4 pb-10">
            <Text class="text-center text-2xl font-medium text-foreground">{t("conversation.noMessages")}</Text>
            <Starters botId={props.botId} threadId={props.threadId} />
          </View>
        }
      >
        {(item) => (
          // A List cell outlives its item: scrolling recycles it for another key, and the Host keeps `t<turnId>` when a
          // working Turn ends. Mounting per key and kind gives each row its own renderer and local state.
          <Each of={[item()]} key={(current) => `${current.key}:${current.kind}`}>
            {(current) => (
              <RowFor botId={props.botId} item={current} tasks={tasks} handedOut={handedOut} owner={owner} forwarding={forwarding} menu={menu} />
            )}
          </Each>
        )}
      </List>
      {/* Keyed by widget key: Confirm closes first, which unmounts this, and then submits the request it was given. */}
      <Each of={askedItem() === null ? [] : [askedItem()!]} key={(item) => item.key}>
        {(item) => (
          <If when={widgetConfirmation()}>
            {(request) => <WidgetConfirmation item={item()} request={request()} onClose={closeConfirmation} onSubmit={submit} />}
          </If>
        )}
      </Each>
      <If when={expandedItem()}>{(item) => <WidgetDetailSheet item={item()} />}</If>
      <Dialog
        testID="conv-delete-dialog"
        role="alertdialog"
        open={deleting() !== null}
        onOpenChange={(open) => {
          if (!open) deleting.set(null);
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("message.deleteTitle")}</DialogTitle>
        </DialogHeader>
        <If when={deleteFailed()}>
          <View role="alert" testID="conv-delete-error">
            <Text class="text-xs text-destructive">{t("message.deleteFailed")}</Text>
          </View>
        </If>
        <DialogFooter>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button testID="conv-delete-cancel" variant="outline" onPress={() => deleting.set(null)}>
              {t("common.cancel")}
            </Button>
            <Button testID="conv-delete-confirm" variant="destructive" onPress={confirmDelete}>
              {t("message.deleteConfirm")}
            </Button>
          </View>
        </DialogFooter>
      </Dialog>
    </View>
  );
}
