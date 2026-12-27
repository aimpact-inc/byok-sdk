import { formatAgo, formatListTime, formatNames, t, tCount } from "../../i18n.ts";
import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { shortcutLabel } from "../../desktop.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  archiveChannel,
  archiveTopic,
  boardView,
  botById,
  botName,
  closeTopic,
  channelRead,
  hostReady,
  openChannelSheet,
  openThread,
  openTopic,
  pinTopic,
  postToChannel,
  reloadChannels,
  selectedChannelId,
  selectedChannelView,
  selectedTopicId,
  selectedTopicView,
  similarTopics,
  topicRead,
} from "../../store.ts";
import type { ChannelView, SimilarTopic, TopicDecision, TopicItem, TopicSummary, TopicView, TopicWorker } from "../../../../src/host/channels/view.ts";
import { STALL_MS } from "../threads/Inbox.tsx";
import { createCommand } from "../conversation/command.ts";
import { statusText } from "../threads/copy.ts";
import { StatusGlyph } from "../threads/StatusGlyph.tsx";
import { topicMentions, withMention } from "./mentions.ts";
import { TopicBudgetChip, TopicBudgetMenu } from "./TopicBudget.tsx";
import { ColumnHeader } from "../shell/ColumnHeader.tsx";
import { InspectorShowButton } from "../shell/InspectorToggle.tsx";
import { SidebarToggle } from "../shell/SidebarToggle.tsx";
import {
  Badge, Button, Collapsible, CollapsibleTrigger, DropdownMenu, DropdownMenuItem, Icon, InputGroup, InputGroupAddon,
  InputGroupTextarea, Spinner, showAlertDialog, type IconName,
} from "../../ui/index.ts";
import { BotAvatar, MarkdownView } from "../../components/index.ts";
import { cn } from "../../ui/index.ts";

const nameOf = (id: string) => botName(id) ?? id;
/** The Bots a post can call: every Bot the rail lists that is not archived. */
const callableBots = () => (boardView()?.bots ?? []).filter((bot) => !bot.archived).map((bot) => ({ id: bot.id, name: bot.name }));

/**
 * One channel in the centre (ADR-0080): a board of topics. The channel list shows while no topic is open; a topic opens in
 * its place under ‹ Back. The right panel lists every Bot's threads, so a topic's thread opens there and the topic stays.
 */
export function ChannelScreen() {
  return (
    <If when={selectedTopicId()} else={<ChannelTopics />}>
      {(topicId) => (
        // Keyed by topic: each topic gets a fresh composer, so a draft never carries over.
        <Each of={[topicId()]} key={(id) => id}>
          {() => <TopicScreen />}
        </Each>
      )}
    </If>
  );
}

/** A read's failure as one line with Retry, or a spinner while the first read runs. */
function ReadState(props: { error: unknown; testID: string }) {
  return (
    <If
      when={props.error === undefined ? null : bridgeErrorText(props.error)}
      else={
        <View class="flex-row items-center gap-2" accessibilityState={{ busy: true }}>
          <Spinner />
          <Text class="text-sm text-muted-foreground">{hostReady() ? t("channels.loading") : t("conversation.offline")}</Text>
        </View>
      }
    >
      {(failure) => (
        <View role="alert" testID={`${props.testID}-error`} class="flex-row items-center gap-3">
          <Text class="text-sm text-destructive flex-1">{t("channels.unavailable", { error: failure() })}</Text>
          <Button testID={`${props.testID}-retry`} variant="outline" size="sm" onPress={reloadChannels}>
            {t("common.retry")}
          </Button>
        </View>
      )}
    </If>
  );
}

// The channel's topic list.

function ChannelTopics() {
  const tag = signal<string | null>(null);
  return (
    <View testID="channel-section" class="flex-1">
      <If when={selectedChannelView()}>{(view) => <ChannelHeader view={view()} />}</If>
      <Scroll testID="channel-scroll" class="flex-1" contentClass="p-6 gap-5 max-w-4xl w-full self-center">
        <If when={selectedChannelView()} else={<ReadState error={channelRead.error()} testID="channel-view" />}>
          {(view) => (
            <Each of={[view().channel.id]} key={(id) => id}>
              {() => (
                <View class="gap-5">
                  <If when={view().channel.announcement}>
                    {(text) => (
                      <View testID="channel-announcement" class="flex-row gap-2.5 rounded-xl bg-muted px-4 py-3">
                        <Icon name="info" class="size-4 text-muted-foreground" />
                        <Text class="flex-1 text-sm text-foreground">{t("channels.announcement", { text: text() })}</Text>
                      </View>
                    )}
                  </If>
                  <PostComposer target={{ channelId: view().channel.id }} defaults={view().mainBotId === null ? [] : [view().mainBotId!]} main={view().mainBotId} />
                  <TopicList view={view()} tag={tag()} onTag={(next) => tag.set(next)} />
                </View>
              )}
            </Each>
          )}
        </If>
      </Scroll>
    </View>
  );
}

function ChannelHeader(props: { view: ChannelView }) {
  const archiving = createCommand();
  const archive = async () => {
    const answer = await showAlertDialog({
      title: t("channels.confirmArchive"),
      description: t("channels.confirmArchiveDetail", { name: props.view.channel.name }),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("channels.archive"), role: "destructive", id: "archive" },
      ],
      closeOnEscape: true,
    });
    if (answer.action === "archive") await archiving.run(() => archiveChannel(props.view.channel.id));
  };
  return (
    <View class="shrink-0">
      <ColumnHeader testID="channel-header" column="page" class="h-13 flex-row items-center justify-between gap-3 pl-2.5 pr-2.5">
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <SidebarToggle />
          <Icon name="hash" class="size-4 text-muted-foreground" />
          <Text role="header" accessibilityLevel={1} class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
            {props.view.channel.name}
          </Text>
        </View>
        <DropdownMenu
          testID="channel-more-menu"
          trigger={<Button variant="ghost" testID="channel-more" size="icon-sm" accessibilityLabel={t("shell.moreActions")}><Icon name="ellipsis" /></Button>}
        >
          <DropdownMenuItem testID="channel-edit" icon="pencil" onSelect={() => openChannelSheet({ mode: "edit", channelId: props.view.channel.id })}>{t("channels.edit")}</DropdownMenuItem>
          <DropdownMenuItem testID="channel-archive" icon="archive" disabled={archiving.busy()} onSelect={() => void archive()} variant="destructive">{t("channels.archive")}</DropdownMenuItem>
        </DropdownMenu>
        <InspectorShowButton />
      </ColumnHeader>
      <If when={archiving.error()}>
        <View role="alert" testID="channel-archive-error" class="px-5 pb-2">
          <Text class="text-xs text-destructive">{archiving.error()}</Text>
        </View>
      </If>
    </View>
  );
}

/** The channel's topics: what needs the owner first, then pinned, then the latest; archived ones fold away. `#tag` filters. */
function TopicList(props: { view: ChannelView; tag: string | null; onTag: (tag: string | null) => void }) {
  const archivedOpen = signal(false);
  const tags = () => [...new Set(props.view.topics.flatMap((topic) => topic.tags))];
  const shown = (archived: boolean) =>
    props.view.topics.filter((topic) => topic.archived === archived && (props.tag === null || topic.tags.includes(props.tag)));
  return (
    <View class="gap-2">
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Text role="header" accessibilityLevel={2} class="mr-2 text-sm font-medium text-foreground">{t("channels.topicsTitle")}</Text>
        <If when={tags().length > 0}>
          <View testID="channel-tags" role="group" accessibilityLabel={t("channels.tagFilter")} class="flex-row flex-wrap gap-1.5">
            <TagChip testID="channel-tag-all" label={t("channels.allTags")} selected={props.tag === null} onPress={() => props.onTag(null)} />
            <Each of={tags()} key={(tag) => tag}>
              {(tag) => (
                <TagChip testID={`channel-tag-${tag()}`} label={`#${tag()}`} selected={props.tag === tag()} onPress={() => props.onTag(props.tag === tag() ? null : tag())} />
              )}
            </Each>
          </View>
        </If>
      </View>
      <If when={shown(false).length > 0} else={<Text class="py-2 text-sm text-muted-foreground">{t("channels.noTopics")}</Text>}>
        <View role="list" accessibilityLabel={t("channels.topicsTitle")} class="gap-0">
          <Each of={shown(false)} key={(topic) => topic.id}>
            {(topic) => <TopicRow topic={topic()} />}
          </Each>
        </View>
      </If>
      <If when={shown(true).length > 0}>
        <Collapsible
          testID="channel-archived"
          open={archivedOpen()}
          trigger={
            <CollapsibleTrigger look="heading" testID="channel-archived-toggle" open={archivedOpen()} onOpenChange={(open) => archivedOpen.set(open)}>
              {tCount("channels.archivedTopics", shown(true).length)}
            </CollapsibleTrigger>
          }
        >
          <View role="list" accessibilityLabel={t("channels.archivedTitle")} class="gap-0">
            <Each of={shown(true)} key={(topic) => topic.id}>
              {(topic) => <TopicRow topic={topic()} />}
            </Each>
          </View>
        </Collapsible>
      </If>
    </View>
  );
}

function TagChip(props: { testID: string; label: string; selected: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      size="xs"
      variant={props.selected ? "default" : "secondary"}
      selected={props.selected}
      onPress={props.onPress}
      class={cn("rounded-full px-3", props.selected && "selected:bg-primary")}
    >
      {props.label}
    </Button>
  );
}

/** The first sentence of a reply, the topic's current conclusion in one line. */
function firstSentence(text: string): string {
  const line = text.replace(/[*_`#>]/g, "").split("\n").map((part) => part.trim()).find((part) => part !== "") ?? "";
  const end = line.search(/[。！？!?]|\.(\s|$)/u);
  return end === -1 ? line : line.slice(0, end + 1);
}

function TopicRow(props: { topic: TopicSummary }) {
  const id = () => `topic-row-${props.topic.id}`;
  const latest = () =>
    props.topic.latest.text.trim() === ""
      ? ""
      : props.topic.latest.from === "user"
      ? props.topic.latest.text.split("\n")[0]!
      : t("channels.latestReply", { bot: nameOf(props.topic.latest.from), text: firstSentence(props.topic.latest.text) });
  return (
    <View
      testID={id()}
      accessible
      role="button"
      focusable
      accessibilityLabel={t("channels.topicLabel", {
        title: props.topic.title,
        status: props.topic.archived ? t("channels.archived") : statusText(props.topic.status),
        replies: tCount("channels.replies", props.topic.replies),
        unread: props.topic.unread ? t("channels.unread") : "",
      })}
      onPress={() => openTopic(props.topic.id)}
      class="gap-1.5 rounded-md border-b border-border px-1 py-3.5 hover:bg-accent/50 active:bg-accent"
    >
      <View class="flex-row items-start gap-3">
        <If when={props.topic.pinned}>
          <Badge variant="secondary">{t("channels.pinned")}</Badge>
        </If>
        <Text class={cn("flex-1 min-w-0 line-clamp-1 text-sm text-foreground", props.topic.unread ? "font-semibold" : "font-medium")}>
          {props.topic.title}
        </Text>
        <Text class="text-xs text-muted-foreground">{formatListTime(props.topic.at)}</Text>
        <If when={props.topic.unread}>
          <View testID={`${id()}-unread`} accessibilityElementsHidden class="mt-1 size-2 rounded-full bg-status-unread" />
        </If>
      </View>
      <If when={latest()}>
        {(text) => <Text testID={`${id()}-latest`} class="line-clamp-1 text-sm text-muted-foreground">{text()}</Text>}
      </If>
      <View class="flex-row flex-wrap items-center gap-2.5">
        <View class="flex-row gap-1">
          <Each of={props.topic.bots} key={(bot) => bot}>
            {(bot) => <BotAvatar size="xs" bot={botById(bot()) ?? { name: bot() }} />}
          </Each>
        </View>
        <View testID={`${id()}-status`} class="flex-row items-center gap-1">
          <StatusGlyph status={props.topic.status} />
          <Text class="text-xs text-muted-foreground">{props.topic.archived ? t("channels.archived") : statusText(props.topic.status)}</Text>
        </View>
        <View class="flex-row items-center gap-1">
          <Icon name="message-square" class="size-3.5 text-muted-foreground" />
          <Text class="text-xs text-muted-foreground tabular-nums">{String(props.topic.replies)}</Text>
        </View>
        <If when={props.topic.budget}>
          {(budget) => <TopicBudgetChip testID={`${id()}-budget`} budget={budget()} />}
        </If>
        <Each of={props.topic.tags} key={(tag) => tag}>
          {(tag) => <Text class="text-xs text-muted-foreground">{`#${tag()}`}</Text>}
        </Each>
      </View>
    </View>
  );
}

// One topic.

function TopicScreen() {
  return (
    <View testID="topic-section" class="flex-1">
      <If when={selectedTopicView()}>{(view) => <TopicHeader view={view()} />}</If>
      <Scroll testID="topic-scroll" class="flex-1" contentClass="p-6 gap-5 max-w-4xl w-full self-center">
        <If when={selectedTopicView()} else={<ReadState error={topicRead.error()} testID="topic-view" />}>
          {(view) => (
            <View class="gap-5">
              <Workers view={view()} />
              <Decisions decisions={view().decisions} />
              <View role="list" accessibilityLabel={t("channels.items")} class="gap-0 pt-2">
                <Each of={speakerRuns(view().items, view().lastSeenAt)} key={(run) => run.key}>
                  {(run) => <SpeakerRun run={run()} />}
                </Each>
              </View>
            </View>
          )}
        </If>
      </Scroll>
      <If when={selectedTopicView()}>
        {(view) => (
          <View class="shrink-0 px-6 pb-5 pt-2 max-w-4xl w-full self-center">
            <If
              when={!view().topic.archived}
              else={<Text testID="topic-archived" class="px-1 text-sm text-muted-foreground">{t("channels.topicArchived")}</Text>}
            >
              <PostComposer
                target={{ topicId: view().topic.id }}
                defaults={defaultTargets(view())}
                main={view().mainBotId}
              />
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/** Who a follow-up that calls nobody goes to: the Bots working the topic, or else the Main Bot. */
function defaultTargets(view: TopicView): string[] {
  const live = new Set(callableBots().map((bot) => bot.id));
  const working = view.workers.map((worker) => worker.botId).filter((id) => live.has(id));
  return working.length > 0 ? working : view.mainBotId === null ? [] : [view.mainBotId];
}

function TopicHeader(props: { view: TopicView }) {
  const command = createCommand();
  const archive = async () => {
    const answer = await showAlertDialog({
      title: t("channels.confirmArchiveTopic"),
      description: t("channels.confirmArchiveTopicDetail", { title: props.view.topic.title }),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("channels.archiveTopic"), role: "destructive", id: "archive" },
      ],
      closeOnEscape: true,
    });
    if (answer.action === "archive") await command.run(() => archiveTopic(props.view.topic.id));
  };
  return (
    <View class="shrink-0">
      <ColumnHeader testID="topic-header" column="page" class="h-13 flex-row items-center justify-between gap-2 pl-2.5 pr-2.5">
        <SidebarToggle />
        <Button variant="ghost" testID="topic-back" size="icon-sm" accessibilityLabel={t("channels.back", { name: props.view.topic.channelName })} onPress={closeTopic}>
          <Icon name="chevron-left" />
        </Button>
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <Text role="header" accessibilityLevel={1} class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
            {props.view.topic.title}
          </Text>
          <Text class="min-w-0 shrink line-clamp-1 text-xs text-muted-foreground">{`# ${props.view.topic.channelName}`}</Text>
          <If when={props.view.topic.pinned}>
            <Badge variant="secondary" testID="topic-pinned">{t("channels.pinned")}</Badge>
          </If>
        </View>
        <If when={!props.view.topic.archived}>
          <TopicBudgetMenu topicId={props.view.topic.id} budget={props.view.topic.budget} />
          <DropdownMenu
            testID="topic-more-menu"
            trigger={<Button variant="ghost" testID="topic-more" size="icon-sm" accessibilityLabel={t("shell.moreActions")}><Icon name="ellipsis" /></Button>}
          >
            <DropdownMenuItem
              testID="topic-pin"
              icon="square-pen"
              disabled={command.busy()}
              onSelect={() => void command.run(() => pinTopic(props.view.topic.id, !props.view.topic.pinned))}
            >
              {props.view.topic.pinned ? t("channels.unpin") : t("channels.pin")}
            </DropdownMenuItem>
            <DropdownMenuItem testID="topic-archive" icon="archive" disabled={command.busy()} onSelect={() => void archive()} variant="destructive">
              {t("channels.archiveTopic")}
            </DropdownMenuItem>
          </DropdownMenu>
        </If>
        <InspectorShowButton />
      </ColumnHeader>
      <If when={command.error()}>
        <View role="alert" testID="topic-command-error" class="px-5 pb-2">
          <Text class="text-xs text-destructive">{command.error()}</Text>
        </View>
      </If>
    </View>
  );
}

/** The Bots working the topic, each with its status and the threads it opened; a thread opens in the right panel. */
function Workers(props: { view: TopicView }) {
  return (
    <If when={props.view.workers.length > 0}>
      <View testID="topic-workers" role="list" accessibilityLabel={t("channels.workers")} class="gap-2 rounded-xl border border-border px-4 py-3">
        <Each of={props.view.workers} key={(worker) => worker.botId}>
          {(worker) => <WorkerRow worker={worker()} />}
        </Each>
      </View>
    </If>
  );
}

/** Working with no new row for {@link STALL_MS}: the same "may be stuck" the overview's inbox shows. */
const stalled = (status: string, lastAt: number) => status === "working" && Date.now() - lastAt >= STALL_MS;

function WorkerRow(props: { worker: TopicWorker }) {
  return (
    <View testID={`topic-worker-${props.worker.botId}`} class="gap-1.5">
      <View class="flex-row items-center gap-2">
        <BotAvatar size="xs" bot={botById(props.worker.botId) ?? { name: props.worker.botId }} />
        <Text class="text-sm font-medium text-foreground">{nameOf(props.worker.botId)}</Text>
        <View class="flex-1" />
        <If when={stalled(props.worker.status, props.worker.lastAt)}>
          <StalledMark testID={`topic-worker-${props.worker.botId}-stalled`} lastAt={props.worker.lastAt} />
        </If>
        <StatusGlyph status={props.worker.status} />
        <Text testID={`topic-worker-${props.worker.botId}-status`} class="text-xs text-muted-foreground">{statusText(props.worker.status)}</Text>
      </View>
      <If when={props.worker.threads.length > 0}>
        <View class="flex-row flex-wrap gap-1.5 pl-7">
          <Each of={props.worker.threads} key={(thread) => thread.threadId}>
            {(thread) => (
              <Button
                testID={`topic-thread-${thread().threadId}`}
                size="xs"
                variant="outline"
                accessibilityLabel={t("channels.openThread", { title: thread().title, status: statusText(thread().status) })}
                onPress={() => openThread(props.worker.botId, thread().threadId)}
                class="rounded-full"
              >
                <StatusGlyph status={thread().status} />
                <Text class="text-xs text-foreground line-clamp-1">{thread().title}</Text>
                <If when={stalled(thread().status, thread().lastAt)}>
                  <View testID={`topic-thread-${thread().threadId}-stalled`}>
                    <Icon name="clock" class="size-3.5 text-warning" />
                  </View>
                </If>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** "Quiet for 40 min": a clock and the time since the last row, in the warning colour. */
function StalledMark(props: { testID: string; lastAt: number }) {
  return (
    <View testID={props.testID} accessible accessibilityLabel={t("channels.stalled", { time: formatAgo(props.lastAt) })} class="flex-row items-center gap-1">
      <Icon name="clock" class="size-3.5 text-warning" />
      <Text class="text-xs text-warning tabular-nums">{formatAgo(props.lastAt)}</Text>
    </View>
  );
}

const DECISION_ICON: Readonly<Record<TopicDecision["kind"], IconName>> = {
  choice: "circle-check",
  text: "message-square",
  approve: "check",
  decline: "x",
};

/**
 * What was decided in this topic, oldest first (#3049): the question muted, the answer beside it, a clock when the
 * question expired into its default and a shield when a standing rule approved it.
 */
function Decisions(props: { decisions: readonly TopicDecision[] }) {
  const open = signal(true);
  return (
    <If when={props.decisions.length > 0}>
      <Collapsible
        testID="topic-decisions"
        open={open()}
        trigger={
          <CollapsibleTrigger look="heading" testID="topic-decisions-toggle" open={open()} onOpenChange={(next) => open.set(next)}>
            {tCount("channels.decisions", props.decisions.length)}
          </CollapsibleTrigger>
        }
      >
        <View role="list" accessibilityLabel={t("channels.decisionsTitle")} class="gap-1.5 pt-2">
          <Each of={[...props.decisions]} key={(decision) => `${decision.at}:${decision.botId}:${decision.question}`}>
            {(decision, index) => (
              <View
                testID={`topic-decision-${index()}`}
                accessible
                accessibilityLabel={t("channels.decisionLabel", {
                  question: decision().question,
                  answer: decisionAnswer(decision()),
                  by: t(`channels.decisionBy.${decision().by}`),
                })}
                class="flex-row items-start gap-2"
              >
                <Icon name={DECISION_ICON[decision().kind]} class="mt-0.5 size-3.5 text-muted-foreground" />
                <Text class="min-w-0 flex-1 text-sm text-muted-foreground line-clamp-2">{decision().question}</Text>
                <Text class="max-w-[40%] text-sm font-medium text-foreground line-clamp-2">{decisionAnswer(decision())}</Text>
                <If when={decision().by !== "owner"}>
                  <Icon name={decision().by === "expiry" ? "clock" : "shield"} class="mt-0.5 size-3.5 text-muted-foreground" />
                </If>
                <Text class="w-12 text-right text-xs text-muted-foreground">{formatListTime(decision().at)}</Text>
              </View>
            )}
          </Each>
        </View>
      </Collapsible>
    </If>
  );
}

/** A decision's answer in words: the option or text, or Approved / Declined. */
function decisionAnswer(decision: TopicDecision): string {
  return decision.kind === "approve" ? t("channels.approved") : decision.kind === "decline" ? t("channels.declined") : decision.answer;
}

/** One speaker's consecutive items: the owner's posts, or one Bot's replies with the calls it made. */
interface Run {
  readonly key: string;
  readonly speaker: string;
  /** The run's place among the runs, so neighbours alternate light and dark. */
  readonly index: number;
  readonly items: readonly TopicItem[];
  /** The run at the foot of the timeline, where the rail stops. */
  readonly last: boolean;
  /** The first run the owner has not seen: a line marks where they left off. */
  readonly fresh: boolean;
}

/** How long one speaker's items stay one run; a later item starts a run with its own header and time. */
const RUN_WINDOW_MS = 10 * 60_000;

/**
 * Items in time order, cut where the speaker changes or the speaker paused longer than `RUN_WINDOW_MS`; a call joins
 * the run of the Bot whose reply made it.
 */
function speakerRuns(items: readonly TopicItem[], lastSeenAt: number | null = null): Run[] {
  const runs: { key: string; speaker: string; index: number; items: TopicItem[]; fresh: boolean }[] = [];
  let marked = false;
  for (const item of items) {
    const last = runs.at(-1);
    // The Host's own asks (a summary, a check) join the run before them, as a call joins its reply's run.
    const speaker = item.kind === "post" ? "user" : item.kind === "synthesis" || item.kind === "verify" ? last?.speaker ?? "user" : item.botId;
    const fresh = !marked && lastSeenAt !== null && item.at > lastSeenAt;
    if (fresh) marked = true;
    if (!fresh && last !== undefined && last.speaker === speaker && item.at - last.items.at(-1)!.at <= RUN_WINDOW_MS) last.items.push(item);
    else runs.push({ key: item.id, speaker, index: runs.length, items: [item], fresh });
  }
  return runs.map((run) => ({ ...run, last: run.index === runs.length - 1 }));
}

/**
 * One speaker's turn on the topic's timeline (owner 2026-12-11, after GitHub's timeline and Slack-style grouping):
 * everyone sits on the left, the avatar sits on a rail that runs down the page, and the name and time show once at the
 * start of the run. No boxes and no bubbles: the rail, the header and the space between runs say who is speaking. The
 * owner's runs carry the primary colour on their avatar, the one place colour marks a speaker.
 */
function SpeakerRun(props: { run: Run }) {
  const id = () => `topic-run-${props.run.key}`;
  const owner = () => props.run.speaker === "user";
  const replies = () => props.run.items.filter((item) => item.kind === "post" || item.kind === "reply").length;
  return (
    <>
    <If when={props.run.fresh}>
      <View testID="topic-last-seen" accessible accessibilityLabel={t("channels.lastSeen")} class="flex-row items-center gap-2 pb-4">
        <View class="h-px flex-1 bg-status-unread/60" />
        <Text class="text-xs font-medium text-status-unread">{t("channels.newSince")}</Text>
        <View class="h-px flex-1 bg-status-unread/60" />
      </View>
    </If>
    <View
      testID={id()}
      role="group"
      accessibilityLabel={
        owner()
          ? t("channels.ownerRunLabel", { posts: tCount("channels.posts", replies()) })
          : t("channels.runLabel", { name: nameOf(props.run.speaker), replies: tCount("channels.replies", replies()) })
      }
      class="flex-row gap-3"
    >
      <View class="items-center">
        <If
          when={!owner()}
          else={
            <View testID={`${id()}-avatar`} class="size-8 items-center justify-center rounded-full bg-bubble-user">
              <Icon name="user-round" class="size-4 text-bubble-user-foreground" />
            </View>
          }
        >
          <BotAvatar bot={botById(props.run.speaker) ?? { name: props.run.speaker }} testID={`${id()}-avatar`} />
        </If>
        <If when={!props.run.last}>
          <View class="mt-1.5 w-px flex-1 bg-border" />
        </If>
      </View>
      <View class={cn("flex-1 min-w-0 gap-2", props.run.last ? "pb-1" : "pb-7")}>
        <View class="h-8 flex-row items-center gap-2">
          <Text class="text-sm font-semibold text-foreground">{owner() ? t("channels.you") : nameOf(props.run.speaker)}</Text>
          <Text class="text-xs text-muted-foreground">{formatListTime(props.run.items[0]!.at)}</Text>
        </View>
        <Each of={[...props.run.items]} key={(item) => item.id}>
          {(item) => <RunItem item={item()} />}
        </Each>
      </View>
    </View>
    </>
  );
}

/** One item of a run: a post or a reply as text, then whom a post went to; a call is a small arrow to the called Bots. */
function RunItem(props: { item: TopicItem }) {
  const item = props.item;
  if (item.kind === "synthesis" || item.kind === "verify") {
    return (
      <View
        testID={`topic-item-${item.id}`}
        accessible
        accessibilityLabel={t(item.kind === "synthesis" ? "channels.synthesis" : "channels.verify", { targets: formatNames(item.targets.map(nameOf)) })}
        class="flex-row items-center gap-1.5"
      >
        <Icon name={item.kind === "synthesis" ? "sparkles" : "badge-check"} class="size-3.5 text-muted-foreground" />
        <Recipients bots={item.targets} names />
      </View>
    );
  }
  if (item.kind === "call") {
    return (
      <View
        testID={`topic-item-${item.id}`}
        accessible
        accessibilityLabel={t("channels.call", { bot: nameOf(item.botId), targets: formatNames(item.targets.map(nameOf)) })}
        class="flex-row items-center gap-1.5"
      >
        <Icon name="reply" class="size-3.5 text-muted-foreground" />
        <Recipients bots={item.targets} names />
      </View>
    );
  }
  if (item.kind === "post") {
    return (
      <View testID={`topic-item-${item.id}`} class="gap-1.5">
        <View selectable>
          <Text class="text-sm text-foreground">{item.text}</Text>
        </View>
        <View accessible accessibilityLabel={postTo(item)} class="flex-row items-center gap-1.5">
          <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
          <Recipients bots={item.targets} names />
        </View>
      </View>
    );
  }
  return (
    <View testID={`topic-item-${item.id}`}>
      <MarkdownView markdown={item.text} selectable />
    </View>
  );
}

/** Whom an owner post went to, in words for a screen reader. */
function postTo(item: Extract<TopicItem, { kind: "post" }>): string {
  return item.mentioned
    ? t("channels.postTo", { bots: formatNames(item.targets.map(nameOf)) })
    : t("channels.postToWorking", { bots: formatNames(item.targets.map(nameOf)) });
}

/** Who something goes to, as avatars, with the names when `names` is set. Callers carry the sentence for screen readers. */
function Recipients(props: { bots: readonly string[]; names?: boolean }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <View class="flex-row gap-0.5">
        <Each of={[...props.bots]} key={(bot) => bot}>
          {(bot) => <BotAvatar size="xs" bot={botById(bot()) ?? { name: bot() }} />}
        </Each>
      </View>
      <If when={props.names}>
        <Text class="text-xs text-foreground line-clamp-1">{formatNames(props.bots.map(nameOf))}</Text>
      </If>
    </View>
  );
}

// The composer, for a new topic and for a follow-up.

/**
 * A post's field: the `@` menu adds `@name`, Return sends, Shift-Return adds a line. The chip says who gets it: the Bots
 * it names, or else `defaults` (the Bots on the topic, or the Main Bot). The send keeps its action id until it succeeds
 * (`postToChannel`), so a retry of the same text adds no second post.
 */
function PostComposer(props: { target: { channelId: string } | { topicId: string }; defaults: readonly string[]; main: string | null }) {
  const text = signal("");
  const command = createCommand();
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  const fresh = "channelId" in props.target;
  const mentions = () => topicMentions(text(), callableBots());
  const disabled = () => !hostReady() || selectedChannelId() === null || props.defaults.length === 0 && mentions().length === 0;
  const send = async () => {
    const sent = text();
    if (sent.trim() === "" || command.busy() || disabled()) return;
    if ((await command.run(() => postToChannel(props.target, sent, mentions()))) && mounted && text() === sent) text.set("");
  };
  const recipients = () => (mentions().length > 0 ? mentions() : props.defaults);
  const to = () => {
    const named = mentions();
    if (named.length > 0) return t("channels.sendTo", { bots: formatNames(named.map(nameOf)) });
    if (props.defaults.length === 1 && props.defaults[0] === props.main) return t("channels.sendToMain", { bot: nameOf(props.main!) });
    return t("channels.sendToWorking", { bots: formatNames(props.defaults.map(nameOf)) });
  };
  const keys = () => ({ send: shortcutLabel("enter") });
  const placeholder = () => (!hostReady() ? t("conversation.hostOffline") : fresh ? t("channels.newTopic") : t("channels.reply"));
  return (
    <View class="gap-1.5">
      <InputGroup class="rounded-2xl" disabled={!hostReady()}>
        <InputGroupTextarea
          testID="channel-composer-input"
          accessibilityLabel={fresh ? t("channels.newTopic") : t("channels.reply")}
          placeholder={placeholder()}
          value={text()}
          disabled={!hostReady()}
          submitBehavior="submit"
          onChange={(e) => text.set(e.value)}
          onSubmit={() => void send()}
        />
        <InputGroupAddon>
          <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
            <If when={recipients().length > 0}>
              <View testID="channel-composer-to" accessible accessibilityLabel={to()} class="flex-row items-center gap-1 rounded-full bg-secondary py-0.5 pl-1 pr-2.5">
                <Recipients bots={recipients()} names />
              </View>
            </If>
            <DropdownMenu
              testID="channel-mention-menu"
              trigger={
                <Button testID="channel-mention" variant="ghost" size="icon-xs" accessibilityLabel={t("channels.mention")} disabled={!hostReady()} class="rounded-full">
                  <Text class="text-sm font-medium text-muted-foreground">@</Text>
                </Button>
              }
            >
              <Each of={callableBots()} key={(bot) => bot.id}>
                {(bot) => (
                  <DropdownMenuItem testID={`channel-mention-${bot().id}`} onSelect={() => text.set(withMention(text(), bot().name))}>
                    {bot().id === props.main ? t("channels.mentionMain", { bot: bot().name }) : bot().name}
                  </DropdownMenuItem>
                )}
              </Each>
            </DropdownMenu>
          </View>
          <Button
            testID="channel-send"
            size="sm"
            accessibilityHint={keys().send}
            loading={command.busy()}
            disabled={disabled() || text().trim() === ""}
            onPress={() => void send()}
            class="rounded-full"
          >
            <Icon name="arrow-up" />
            {fresh ? t("channels.post") : t("channels.replyButton")}
          </Button>
        </InputGroupAddon>
      </InputGroup>
      <If when={fresh ? (props.target as { channelId: string }).channelId : undefined}>
        {(channelId) => <SimilarTopics channelId={channelId()} text={text()} />}
      </If>
      <If when={command.error()}>
        <View role="alert" testID="channel-composer-error" class="px-4">
          <Text class="text-xs text-destructive">{command.error()}</Text>
        </View>
      </If>
    </View>
  );
}

/** How long the draft rests before the Host is asked for look-alike topics. */
const SIMILAR_DELAY_MS = 400;
const SIMILAR_MIN_CHARS = 4;

/**
 * Topics that read like the new topic's draft (#3049): up to three, each opening the topic. An archived one shows the
 * archive icon. Nothing shows until the Host finds one.
 */
function SimilarTopics(props: { channelId: string; text: string }) {
  const found = signal<readonly SimilarTopic[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = 0;
  effect(() => {
    const draft = props.text;
    const channelId = props.channelId;
    clearTimeout(timer);
    const ask = ++asked;
    if (draft.trim().length < SIMILAR_MIN_CHARS) {
      found.set([]);
      return;
    }
    timer = setTimeout(() => {
      void similarTopics(channelId, draft).then((topics) => {
        if (ask === asked) found.set(topics);
      }, () => undefined);
    }, SIMILAR_DELAY_MS);
  });
  cleanup(() => clearTimeout(timer));
  return (
    <If when={found().length > 0}>
      <View testID="channel-similar" role="list" accessibilityLabel={t("channels.similar")} class="flex-row flex-wrap items-center gap-1.5 px-1">
        <Icon name="search" class="size-3.5 text-muted-foreground" />
        <Each of={[...found()]} key={(topic) => topic.topicId}>
          {(topic) => (
            <Button
              testID={`channel-similar-${topic().topicId}`}
              size="xs"
              variant="outline"
              class="max-w-64 rounded-full"
              accessibilityLabel={t("channels.similarTopic", { title: topic().title })}
              onPress={() => openTopic(topic().topicId)}
            >
              <Icon name={topic().archived ? "archive" : "message-square"} />
              <Text class="min-w-0 shrink text-xs text-foreground truncate">{topic().title}</Text>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}
