import { formatAgo, formatNumber, formattingLocale, t, tCount } from "../../i18n.ts";
import { Scroll, Text, View, type JSX } from "nsh";
import type { ArtifactItem, BotView } from "../../../../src/host/conversation/view.ts";
import type { RoutineView } from "../../../../src/host/routines/view.ts";
import type { ThreadStatus, ThreadSummary } from "../../../../src/host/threads/project.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  boardView,
  botById,
  chooseBot,
  hostReady,
  openThread,
  overviewBots,
  overviewLibraries,
  overviewRoutines,
  reloadBoardView,
} from "../../store.ts";
import { detailText, progressText, threadBotName, threadName } from "./copy.ts";
import { StatusGlyph } from "./StatusGlyph.tsx";
import { artifactTile, pressArtifact } from "./Artifacts.tsx";
import { Inbox } from "./Inbox.tsx";
import { ColumnHeader } from "../shell/ColumnHeader.tsx";
import { SidebarToggle } from "../shell/SidebarToggle.tsx";
import { InspectorShowButton } from "../shell/InspectorToggle.tsx";
import { NoBotsHero } from "../shell/EmptyStates.tsx";
import { BotAvatar } from "../../components/index.ts";
import { Badge, Button, Card, Icon, Item, ItemContent, ItemMedia, SERIF, Spinner, cn, focusRing, motion } from "../../ui/index.ts";

/** The most recent results the overview shows. */
const RESULT_LIMIT = 4;
/** The most routines "Coming up today" lists. */
const UPCOMING_LIMIT = 5;

/**
 * The overview (All, DESIGN.md §23, owner 2026-12-10 "All 应该是 summaries"): a greeting and one plain sentence on where
 * things stand, what needs the owner (each with the button that opens it in the right panel), each Bot's state and its
 * latest words, the newest results and what runs later today. Every Bot's threads, by status, are the right panel's
 * Threads tab. A quiet day still shows each Bot, so the page is never empty while a Bot is listed.
 */
export function BoardScreen() {
  const failure = () => {
    const error = boardView.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  return (
    <View testID="board-section" class="flex-1">
      <ColumnHeader testID="board-header" column="page" class="h-13 flex-row items-center justify-between gap-3 pl-2.5 pr-2.5">
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <SidebarToggle />
          <Text role="header" accessibilityLevel={1} class="text-sm font-medium text-foreground">
            {t("shell.all")}
          </Text>
        </View>
        <InspectorShowButton />
      </ColumnHeader>
      <Scroll testID="board-scroll" class="flex-1" contentClass="px-8 pt-8 pb-10 gap-7 max-w-3xl w-full self-center">
        <If when={failure()}>
          <View role="alert" testID="board-view-error" class="flex-row items-center gap-3">
            <Text class="text-sm text-destructive flex-1">{t("conversation.unavailable", { error: failure() ?? "" })}</Text>
            <Button testID="board-view-retry" variant="outline" size="sm" onPress={reloadBoardView}>
              {t("common.retry")}
            </Button>
          </View>
        </If>
        <If
          when={boardView()}
          else={
            <If when={failure() === null}>
              <View class="flex-row items-center gap-2" accessibilityState={{ busy: true }}>
                <Spinner />
                <Text class="text-sm text-muted-foreground">
                  {hostReady() ? t("conversation.loading") : t("conversation.offline")}
                </Text>
              </View>
            </If>
          }
        >
          {() => (
            <If when={overviewBots().length > 0} else={<NoBotsHero testID="board-empty" />}>
              <Overview />
            </If>
          )}
        </If>
      </Scroll>
    </View>
  );
}

/** Every thread of the overview's groups (the Host leaves out idle threads and archived Bots). */
const boardThreads = (): readonly ThreadSummary[] => (boardView()?.groups ?? []).flatMap((group) => group.threads);

/** How many threads have `status`, by the Host's totals (a group lists only its most recent). */
const statusTotal = (status: ThreadStatus): number => boardView()?.groups.find((group) => group.status === status)?.total ?? 0;

/** Local midnight that starts today and the one that ends it, epoch ms. */
function today(now: number = Date.now()): { start: number; end: number } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

/** The greeting for the hour of the day. */
function greeting(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour < 5) return t("overview.greeting.night");
  if (hour < 12) return t("overview.greeting.morning");
  if (hour < 18) return t("overview.greeting.afternoon");
  return t("overview.greeting.evening");
}

/** One sentence on where things stand: how many Bots, and what is running, needs the owner or waits for a look. */
function summary(): string {
  const parts = [
    statusTotal("working") > 0 ? tCount("overview.part.working", statusTotal("working")) : null,
    statusTotal("needs_you") > 0 ? tCount("overview.part.needsYou", statusTotal("needs_you")) : null,
    statusTotal("ready_for_review") > 0 ? tCount("overview.part.review", statusTotal("ready_for_review")) : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return t("overview.quiet");
  return t("overview.summary", { bots: tCount("overview.botCount", overviewBots().length), parts: parts.join(t("overview.partSeparator")) });
}

function Overview() {
  /** needs_you threads the Host counted but left out of its capped group (#3031): the inbox counts them as more. */
  const unloadedAsks = () => statusTotal("needs_you") - boardThreads().filter((thread) => thread.status === "needs_you").length;
  return (
    <View testID="overview" class="gap-7">
      <View class="gap-1.5">
        <Text role="header" accessibilityLevel={2} class={`${SERIF} text-3xl font-semibold text-foreground`}>{greeting()}</Text>
        <Text testID="overview-summary" class="text-sm text-muted-foreground">{summary()}</Text>
      </View>
      <Inbox threads={boardThreads()} unloaded={unloadedAsks()} reviews={boardView()?.reviews ?? []} />
      <Section testID="overview-bots" title={t("overview.botsTitle")}>
        <View role="list" accessibilityLabel={t("overview.botsTitle")} class="gap-0.5">
          <Each of={overviewBots()} key={(bot) => bot.id}>
            {(bot) => <BotSummaryRow bot={bot()} />}
          </Each>
        </View>
      </Section>
      <RecentResults />
      <ComingUp />
    </View>
  );
}

function Section(props: { testID: string; title: string; icon?: "circle-alert"; iconClass?: string; children: JSX.Element }) {
  return (
    <View testID={props.testID} role="region" accessibilityLabel={props.title} class="gap-2.5">
      <View class="flex-row items-center gap-1.5">
        <If when={props.icon}>{(icon) => <Icon name={icon()} class={cn("size-3.5", props.iconClass)} />}</If>
        <Text role="header" accessibilityLevel={3} class="text-xs font-medium text-muted-foreground">{props.title}</Text>
      </View>
      {props.children}
    </View>
  );
}

/** The Bot's next run today, if it has one. */
function nextRunToday(botId: string): RoutineView | undefined {
  const { end } = today();
  const now = Date.now();
  return (overviewRoutines() ?? [])
    .filter((routine) => routine.botId === botId && routine.lifecycle === "active" && routine.nextRunAt !== null && routine.nextRunAt >= now && routine.nextRunAt < end)
    .sort((a, b) => a.nextRunAt! - b.nextRunAt!)[0];
}

/** A clock time, such as "18:15" or "6:15 PM", in the app's locale. */
const clockTime = (at: number): string =>
  new Date(at).toLocaleTimeString(formattingLocale(), { hour: "numeric", minute: "2-digit" });

/** What the Bot is doing now, in words, with its status icon: its activity, else a result waiting for a look, else idle. */
function botState(bot: BotView): { status: ThreadStatus; text: string } {
  const activity = bot.activity;
  if (activity !== undefined) {
    const title = activity.title ?? t("threads.main");
    const progress = activity.progress === undefined ? "" : ` · ${progressText(activity.progress)}`;
    return { status: activity.status, text: `${t(`overview.state.${activity.status}`, { title })}${progress}` };
  }
  const review = boardThreads().find((thread) => thread.botId === bot.id && thread.status === "ready_for_review");
  if (review !== undefined) return { status: "ready_for_review", text: t("overview.state.ready_for_review", { title: threadName(review) }) };
  return { status: "idle", text: t("threads.status.idle") };
}

/** The Bot's latest words: its last reply, or the owner's last message to it. */
function botLastWords(bot: BotView): string | null {
  const last = bot.last;
  if (last === undefined) return null;
  if (last.kind === "reply") return last.text;
  if (last.kind === "input") return t("overview.youSaid", { text: last.text });
  return null;
}

/** The facts under a Bot: how many of its threads run, need the owner, wait for a look, ended today, and its next run. */
function botFacts(bot: BotView): string[] {
  const mine = boardThreads().filter((thread) => thread.botId === bot.id);
  const count = (status: ThreadStatus) => mine.filter((thread) => thread.status === status).length;
  const { start } = today();
  const done = mine.filter((thread) => thread.status === "resolved" && thread.at >= start).length;
  const next = nextRunToday(bot.id);
  return [
    count("working") > 0 ? tCount("overview.part.working", count("working")) : null,
    count("needs_you") > 0 ? tCount("overview.part.needsYou", count("needs_you")) : null,
    count("ready_for_review") > 0 ? tCount("overview.part.review", count("ready_for_review")) : null,
    done > 0 ? tCount("overview.doneToday", done) : null,
    next === undefined ? null : t("overview.nextRun", { at: clockTime(next.nextRunAt!), title: next.title }),
  ].filter((fact): fact is string => fact !== null);
}

/**
 * One Bot (the Claude app's Projects overview): its avatar, name, AI and when it last spoke; what it does now; its latest
 * words, in the reading serif as its replies are; then its facts. Pressing it opens the Bot.
 */
function BotSummaryRow(props: { bot: BotView }) {
  const state = () => botState(props.bot);
  const words = () => botLastWords(props.bot);
  const facts = () => botFacts(props.bot);
  return (
    <Item
      testID={`overview-bot-${props.bot.id}`}
      size="sm"
      accessibilityLabel={[props.bot.name, state().text, words(), ...facts()].filter(Boolean).join(", ")}
      onPress={() => chooseBot(props.bot.id)}
      class="items-start px-3 py-3"
    >
      <ItemMedia><BotAvatar bot={props.bot} /></ItemMedia>
      <ItemContent class="gap-1">
        <View class="flex-row items-center gap-2">
          <Text class="text-sm font-semibold text-foreground">{props.bot.name}</Text>
          <View class="min-w-0 shrink">
            <Badge variant="secondary" class="max-w-60">
              <Text class="text-xs font-medium leading-snug text-secondary-foreground line-clamp-1">{props.bot.role}</Text>
            </Badge>
          </View>
          <View class="flex-1" />
          <If when={props.bot.last}>
            {(last) => <Text class="shrink-0 text-xs text-muted-foreground">{formatAgo(last().at)}</Text>}
          </If>
        </View>
        <View class="flex-row items-center gap-1.5">
          <StatusGlyph status={state().status} />
          <Text class={cn("min-w-0 flex-1 text-sm truncate", state().status === "idle" ? "text-muted-foreground" : "text-foreground")}>
            {state().text}
          </Text>
        </View>
        <If when={words()}>
          {(text) => <Text class="text-sm leading-relaxed text-foreground line-clamp-2">{text()}</Text>}
        </If>
        <If when={facts().length > 0}>
          <Text class="text-xs text-muted-foreground">{facts().join(" · ")}</Text>
        </If>
      </ItemContent>
    </Item>
  );
}

/** One artifact of the overview, with the Bot and thread it lives in. */
interface Result {
  readonly botId: string;
  readonly threadId: string;
  readonly item: ArtifactItem;
}

/** Each Bot's newest artifacts (its Library's order), taken in turn so every Bot shows: the overview's recent results. */
function recentResults(): Result[] {
  const perBot = (overviewLibraries() ?? []).map((library) =>
    library.threads.flatMap((thread) => thread.artifacts.map((item): Result => ({ botId: library.botId, threadId: thread.threadId, item }))));
  const picked: Result[] = [];
  for (let index = 0; picked.length < RESULT_LIMIT && perBot.some((list) => index < list.length); index += 1) {
    for (const list of perBot) if (index < list.length && picked.length < RESULT_LIMIT) picked.push(list[index]!);
  }
  return picked;
}

/** Recent results: each Bot's newest artifacts as tiles; pressing one opens it beside the overview. */
function RecentResults() {
  return (
    <If when={recentResults().length > 0}>
      <Section testID="overview-results" title={t("overview.results")}>
        <View class="flex-row flex-wrap gap-2">
          <Each of={recentResults()} key={(entry) => `${entry.botId}:${entry.item.key}`}>
            {(entry) => (
              <View
                testID={`overview-result-${entry().item.key}`}
                accessible
                role="button"
                focusable
                accessibilityLabel={t("artifacts.open", { kind: artifactTile(entry().item).kind, title: artifactTile(entry().item).title })}
                accessibilityState={{ disabled: artifactTile(entry().item).disabled }}
                onPress={() => pressArtifact(entry(), "library")}
                class={cn("w-40 active:opacity-80", motion.color, focusRing)}
              >
                <Card size="xs" class="h-24 gap-1.5 hover:bg-accent">
                  <Icon name={artifactTile(entry().item).icon} class="text-muted-foreground" />
                  <Text class="text-sm font-medium text-foreground line-clamp-2">{artifactTile(entry().item).title}</Text>
                  <View class="flex-row items-center gap-1.5">
                    <BotAvatar bot={botById(entry().botId) ?? { name: entry().botId }} size="xs" />
                    <Text class="text-xs text-muted-foreground truncate">{threadBotName(entry().botId)}</Text>
                  </View>
                </Card>
              </View>
            )}
          </Each>
        </View>
      </Section>
    </If>
  );
}

/** What runs later today: every Bot's active routines due before midnight, the soonest first. */
function ComingUp() {
  const upcoming = () => {
    const { end } = today();
    const now = Date.now();
    return (overviewRoutines() ?? [])
      .filter((routine) => routine.lifecycle === "active" && routine.nextRunAt !== null && routine.nextRunAt >= now && routine.nextRunAt < end)
      .sort((a, b) => a.nextRunAt! - b.nextRunAt!)
      .slice(0, UPCOMING_LIMIT);
  };
  return (
    <If when={overviewRoutines.error() === undefined && overviewRoutines() !== undefined}>
      <Section testID="overview-upcoming" title={t("overview.upcoming")}>
        <If
          when={upcoming().length > 0}
          else={
            <View class="flex-row items-center gap-2 px-1">
              <Icon name="clock" class="size-3.5 text-muted-foreground" />
              <Text class="text-sm text-muted-foreground">{t("overview.upcomingNone")}</Text>
            </View>
          }
        >
          <View role="list" accessibilityLabel={t("overview.upcoming")} class="gap-0.5">
            <Each of={upcoming()} key={(routine) => routine.id}>
              {(routine) => (
                <Item
                  testID={`overview-routine-${routine().id}`}
                  size="sm"
                  accessibilityLabel={`${clockTime(routine().nextRunAt!)}, ${routine().title}, ${threadBotName(routine().botId)}`}
                  onPress={() => openThread(routine().botId, routine().threadId)}
                  class="px-3 py-2"
                >
                  <Text class="w-14 text-sm tabular-nums text-muted-foreground">{clockTime(routine().nextRunAt!)}</Text>
                  <ItemContent>
                    <Text class="text-sm text-foreground truncate">{routine().title}</Text>
                  </ItemContent>
                  <View class="flex-row items-center gap-1.5">
                    <BotAvatar bot={botById(routine().botId) ?? { name: routine().botId }} size="xs" />
                    <Text class="text-xs text-muted-foreground">{threadBotName(routine().botId)}</Text>
                  </View>
                </Item>
              )}
            </Each>
          </View>
        </If>
      </Section>
    </If>
  );
}
