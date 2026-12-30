import { signal, Text, View } from "nsh";
import { formatAgo, formatNumber, t, tCount } from "../../i18n.ts";
import type { ThreadApproval, ThreadSummary } from "../../../../src/host/threads/project.ts";
import type { InboxReview } from "../../../../src/host/conversation/types.ts";
import type { Undoability } from "../../../../src/host/conversation/card-types.ts";
import { errorText } from "../../statusCopy.ts";
import { actOnItem, botById, decideCard, itemActionDraft, markThreadViewed, openThread, reloadBoardView, reviewThread, setItemActionValues } from "../../store.ts";
import { approvalDecisionControl } from "../conversation/decision.ts";
import { detailText, threadBotName, threadName } from "./copy.ts";
import { StatusGlyph } from "./StatusGlyph.tsx";
import { timeLeft } from "../conversation/ChoiceMeta.tsx";
import { snooze, snoozeChoices, snoozedUntil, wakeAll } from "./snooze.ts";
import { BotAvatar } from "../../components/index.ts";
import {
  Badge, Button, Card, Checkbox, DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, Icon, Input, Item, ItemContent, ItemMedia,
  Tabs, TabsList, TabsTrigger, cn, focusRing,
} from "../../ui/index.ts";

/** The most items each tab draws; the rest are one line away in the right panel. */
export const INBOX_LIMIT = 8;

/**
 * One thing the owner is asked to decide (DESIGN.md §30): a thread's question, its confirmation card, one pending tool
 * approval of its running work, or another reason it needs the owner (blocked, failed, out of quota), which only opens.
 * The key is the decision's own (`q<question>`, `c<card>`, `a<task>:<approval>`, `t<thread>:<at>`), so a snooze follows it.
 */
export type InboxEntry =
  | { readonly kind: "question"; readonly key: string; readonly thread: ThreadSummary; readonly questionId: string; readonly question: string;
      readonly options: readonly { readonly id: string; readonly label: string }[]; readonly recommended?: string;
      /** Whether the choice can be undone, when the Bot asked one (ADR-0082). */
      readonly undoable?: boolean;
      /** When it answers itself with `fallback`, if it expires. */
      readonly expiresAt?: number; readonly fallback?: string }
  | { readonly kind: "card"; readonly key: string; readonly thread: ThreadSummary; readonly cardId: string; readonly summary: string; readonly undoability: Undoability }
  | { readonly kind: "approval"; readonly key: string; readonly thread: ThreadSummary; readonly approval: ThreadApproval }
  | { readonly kind: "other"; readonly key: string; readonly thread: ThreadSummary }
  | { readonly kind: "stalled"; readonly key: string; readonly thread: ThreadSummary; readonly quietFor: number };

/** How long a working thread can go without a new row before the inbox says it may be stuck (owner 2026-12-11). */
export const STALL_MS = 30 * 60_000;

/**
 * What the threads ask of the owner, from the Host's reasons and pending approvals, plus each working thread that has
 * written nothing for {@link STALL_MS} (keyed by its last row, so a thread that stalls again comes back); newest thread
 * first as the Host groups them.
 */
export function inboxEntries(threads: readonly ThreadSummary[], now: number = Date.now()): InboxEntry[] {
  const entries = new Map<string, InboxEntry>();
  const add = (entry: InboxEntry) => {
    if (!entries.has(entry.key)) entries.set(entry.key, entry);
  };
  for (const thread of threads) {
    const reason = thread.reason;
    if (thread.status === "needs_you") {
      if (reason?.kind === "question") {
        add({ kind: "question", key: `q${reason.questionId}`, thread, questionId: reason.questionId, question: reason.question,
          options: reason.choice?.options ?? [],
          ...(reason.choice === undefined ? {} : {
            recommended: reason.choice.recommended, undoable: reason.choice.undoable,
            ...(reason.choice.expiresAt === undefined ? {} : { expiresAt: reason.choice.expiresAt }),
            ...(reason.choice.default === undefined ? {} : { fallback: reason.choice.default }),
          }) });
      } else if (reason?.kind === "card") {
        add({ kind: "card", key: `c${reason.cardId}`, thread, cardId: reason.cardId, summary: reason.summary, undoability: reason.undoability });
      } else if (thread.approvals.length === 0) {
        add({ kind: "other", key: `t${thread.id}:${thread.at}`, thread });
      }
    }
    for (const approval of thread.approvals) add({ kind: "approval", key: `a${approval.taskId}:${approval.approvalId}`, thread, approval });
    if (thread.status === "working" && thread.approvals.length === 0 && now - thread.at >= STALL_MS) {
      add({ kind: "stalled", key: `s${thread.id}:${thread.at}`, thread, quietFor: now - thread.at });
    }
  }
  return [...entries.values()];
}

/**
 * What "handle as suggested" does for an entry, or undefined when the owner must decide it alone: a single-choice
 * question answers the Bot's recommended option; a card the Host knows it can undo is confirmed. A card that cannot be
 * undone, and every tool approval (the Host cannot tell what it changes), stays out of the batch.
 */
export function suggestion(entry: InboxEntry): (() => Promise<void>) | undefined {
  if (entry.kind === "question" && entry.recommended !== undefined && entry.undoable === true) {
    const answer = entry.recommended;
    return () => actOnItem({ botId: entry.thread.botId, itemKey: entry.key, action: "answer", values: { answer } });
  }
  if (entry.kind === "card" && entry.undoability === "undoable") {
    const cardId = entry.cardId;
    return async () => void (await decideCard(cardId, "confirmed"));
  }
  return undefined;
}

/** The asks currently drawn in the inbox; batch actions only ever consider this visible slice. */
export const visibleAskEntries = (entries: readonly InboxEntry[]): readonly InboxEntry[] =>
  entries.slice(0, INBOX_LIMIT);

/** Visible asks eligible for "handle as suggested"; rows hidden below {@link INBOX_LIMIT} stay out of the batch. */
export const batchableAskEntries = (entries: readonly InboxEntry[]): readonly InboxEntry[] =>
  visibleAskEntries(entries).filter((entry) => suggestion(entry) !== undefined);

/** An entry that cannot be undone once done: marked, and kept out of the batch. */
const highRisk = (entry: InboxEntry): boolean =>
  (entry.kind === "card" && entry.undoability === "not-undoable") || (entry.kind === "question" && entry.undoable === false);

const tabSignal = signal<"asks" | "fyi" | null>(null);
/** The batchable entries the owner unticked; every other batchable entry starts ticked (owner 2026-12-11). */
const untickedSignal = signal<ReadonlySet<string>>(new Set());
const batchRunningSignal = signal(false);
const batchErrorSignal = signal<string | null>(null);
const cardBusySignal = signal<ReadonlyMap<string, string | null>>(new Map());

/**
 * The overview's "For you" inbox (DESIGN.md §30, owner 2026-12-11, borrowed from Mira's "待你过目"): two tabs. **To
 * handle** holds what the threads ask, each answerable in place, with the Bot's recommended choice; the ticked ones go in
 * one "handle as suggested" press, and what cannot be undone never does. Each item can come back later. **FYI** holds
 * results waiting for a look, with Mark all as read. Nothing here: the section is not drawn.
 */
export function Inbox(props: { threads: readonly ThreadSummary[]; unloaded: number; reviews: readonly InboxReview[] }) {
  const all = () => inboxEntries(props.threads);
  const asks = () => all().filter((entry) => snoozedUntil(entry.key) === undefined);
  const snoozed = () => all().filter((entry) => snoozedUntil(entry.key) !== undefined);
  const fyi = () => {
    const grouped = new Set(props.reviews.map((row) => row.threadId));
    return props.threads.filter((thread) => thread.status === "ready_for_review" && !grouped.has(thread.id));
  };
  const tab = () => tabSignal() ?? (asks().length > 0 || fyi().length === 0 ? "asks" : "fyi");
  return (
    <>
      <If when={all().length > 0 || fyi().length > 0 || props.unloaded > 0}>
        <View testID="overview-inbox" role="region" accessibilityLabel={t("inbox.title")} class="gap-2.5">
          <View class="flex-row items-center gap-1.5">
            <Icon name="inbox" class="size-3.5 text-status-attention" />
            <Text role="header" accessibilityLevel={3} class="flex-1 text-xs font-medium text-muted-foreground">{t("inbox.title")}</Text>
            <Tabs value={tab()} onValueChange={(value) => tabSignal.set(value as "asks" | "fyi")} class="gap-0">
              <TabsList accessibilityLabel={t("inbox.title")} testID="inbox-tabs" class="h-8">
                <TabsTrigger value="asks" testID="inbox-tab-asks" class="h-[26px] px-2.5">
                  <Text>{t("inbox.asks", { count: formatNumber(asks().length + props.unloaded) })}</Text>
                </TabsTrigger>
                <TabsTrigger value="fyi" testID="inbox-tab-fyi" class="h-[26px] px-2.5">
                  <Text>{t("inbox.fyi", { count: formatNumber(fyi().length) })}</Text>
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </View>
          <If when={tab() === "asks"} else={<FyiList threads={fyi()} />}>
            <AskList entries={asks()} snoozed={snoozed()} unloaded={props.unloaded} />
          </If>
        </View>
      </If>
      <ReviewList rows={props.reviews} />
    </>
  );
}

/** One owner-only reminder, plus a collapsed shelf where parked results can be resumed. */
function ReviewList(props: { rows: readonly InboxReview[] }) {
  const parked = signal(false);
  const limit = signal(INBOX_LIMIT);
  const busy = signal(false);
  const error = signal("");
  const rows = () => props.rows.filter((row) => row.parked === parked());
  const choose = async (row: InboxReview, action: "close" | "park" | "later" | "resume") => {
    if (busy()) return;
    busy.set(true);
    error.set("");
    try {
      const applied = await reviewThread({ threadId: row.threadId, endSeq: row.endSeq, action });
      if (!applied) error.set(t("inbox.reviewChanged"));
      else if (action === "resume") openThread(row.botId, row.threadId);
    } catch (e) {
      error.set(errorText((e as { code?: string }).code ?? "internal"));
    } finally {
      busy.set(false);
    }
  };
  const toggle = () => {
    parked.set(!parked());
    limit.set(INBOX_LIMIT);
    error.set("");
  };
  return (
    <If when={props.rows.length > 0 || error() !== ""}>
      <View testID="inbox-review" class="gap-2">
        <View class="flex-row items-center gap-2">
          <If when={rows().length > 0}>
            <Text role="header" accessibilityLevel={3} class="flex-1 text-xs font-medium text-muted-foreground">
              {parked() ? t("inbox.parked") : t("inbox.reviewTitle")} · {formatNumber(rows().length)}
            </Text>
          </If>
          <If when={parked() || props.rows.some((row) => row.parked)}>
            <Button testID="review-toggle" variant="link" size="xs" onPress={toggle}>
              {parked() ? t("inbox.reviewBack") : t("inbox.parked")}
            </Button>
          </If>
        </View>
        <If when={error() !== ""}>
          <Text class="text-xs text-destructive">{error()}</Text>
        </If>
        <Each of={rows().slice(0, limit())} key={(row) => row.threadId}>
          {(row) => (
            <Card size="sm" class="flex-row items-center gap-2 py-2">
              <Item size="sm" class="flex-1" onPress={() => openThread(row().botId, row().threadId)}>
                <ItemContent>
                  <Text class="text-sm text-foreground truncate">{threadBotName(row().botId)} · {row().title}</Text>
                </ItemContent>
              </Item>
              <If when={row().parked} else={
                <View class="flex-row items-center gap-1">
                  <Button testID={`review-later-${row().threadId}`} disabled={busy()} variant="ghost" size="sm" onPress={() => void choose(row(), "later")}>
                    {t("inbox.reviewLater")}
                  </Button>
                  <Button testID={`review-park-${row().threadId}`} disabled={busy()} variant="outline" size="sm" onPress={() => void choose(row(), "park")}>
                    {t("inbox.park")}
                  </Button>
                  <Button testID={`review-close-${row().threadId}`} disabled={busy()} variant="outline" size="sm" onPress={() => void choose(row(), "close")}>
                    {t("inbox.reviewClose")}
                  </Button>
                </View>
              }>
                <Button testID={`review-resume-${row().threadId}`} disabled={busy()} variant="outline" size="sm" onPress={() => void choose(row(), "resume")}>
                  {t("inbox.resume")}
                </Button>
              </If>
            </Card>
          )}
        </Each>
        <If when={rows().length > limit()}>
          <Button testID="review-more" variant="link" size="sm" onPress={() => limit.update((n) => n + INBOX_LIMIT)}>
            {t("inbox.reviewMore")}
          </Button>
        </If>
      </View>
    </If>
  );
}

function AskList(props: { entries: readonly InboxEntry[]; snoozed: readonly InboxEntry[]; unloaded: number }) {
  const visible = () => visibleAskEntries(props.entries);
  /** Asks past the drawn ones, plus the threads the Host counted but did not send (#3031). */
  const more = () => props.entries.length - visible().length + props.unloaded;
  const batchable = () => batchableAskEntries(props.entries);
  const ticked = () => batchable().filter((entry) => !untickedSignal().has(entry.key));
  const runBatch = async () => {
    if (batchRunningSignal()) return;
    const selected = ticked();
    if (selected.length === 0) return;
    batchRunningSignal.set(true);
    batchErrorSignal.set(null);
    try {
      for (const entry of selected) await suggestion(entry)?.();
      const failed = selected.find((entry) => itemActionDraft(entry.key)?.error);
      if (failed !== undefined) batchErrorSignal.set(errorText(itemActionDraft(failed.key)!.error!));
    } catch (error) {
      batchErrorSignal.set(errorText((error as { code?: string }).code ?? "internal"));
    } finally {
      batchRunningSignal.set(false);
      reloadBoardView();
    }
  };
  return (
    <View class="gap-2">
      <If when={batchable().length > 0}>
        <Card testID="inbox-batch" size="sm" class="flex-row items-center gap-3 py-2">
          <Checkbox
            testID="inbox-batch-all"
            checked={ticked().length === batchable().length}
            indeterminate={ticked().length > 0 && ticked().length < batchable().length}
            accessibilityLabel={t("inbox.batch.all")}
            onChange={(on) => untickedSignal.update((current) => {
              const next = new Set(current);
              for (const entry of batchable()) {
                if (on) next.delete(entry.key);
                else next.add(entry.key);
              }
              return next;
            })}
          />
          <Text class="flex-1 min-w-0 text-sm text-foreground">{tCount("inbox.batch.ticked", ticked().length)}</Text>
          <Button
            testID="inbox-batch-run"
            size="sm"
            loading={batchRunningSignal()}
            disabled={ticked().length === 0}
            onPress={() => void runBatch()}
          >
            {tCount("inbox.batch.run", ticked().length)}
          </Button>
        </Card>
        <If when={batchErrorSignal()}>
          <View role="alert" testID="inbox-batch-error"><Text class="text-xs text-destructive">{batchErrorSignal()}</Text></View>
        </If>
      </If>
      <If when={props.entries.length === 0 && props.unloaded === 0}>
        <Text testID="inbox-asks-empty" class="text-sm text-muted-foreground px-1">{t("inbox.asksEmpty")}</Text>
      </If>
      <Each of={visible()} key={(entry) => entry.key}>
        {(entry) => <AskCard entry={entry()} />}
      </Each>
      <If when={more() > 0}>
        <Text testID="inbox-more" class="text-xs text-muted-foreground px-1">{t("threads.more", { count: formatNumber(more()) })}</Text>
      </If>
      <If when={props.snoozed.length > 0}>
        <View class="flex-row items-center gap-1.5 px-1">
          <Icon name="clock" class="size-3.5 text-muted-foreground" />
          <Text class="text-xs text-muted-foreground">{tCount("inbox.snoozed", props.snoozed.length)}</Text>
          <Button testID="inbox-wake" variant="link" size="xs" onPress={() => wakeAll(props.snoozed.map((entry) => entry.key))}>
            {t("inbox.wake")}
          </Button>
        </View>
      </If>
    </View>
  );
}

/** "No news for 40 min, it may be stuck"; hours from two hours on. */
function stalledText(quietFor: number): string {
  const minutes = Math.floor(quietFor / 60_000);
  return minutes < 120
    ? t("inbox.stalled.minutes", { count: formatNumber(minutes) })
    : t("inbox.stalled.hours", { count: formatNumber(Math.floor(minutes / 60)) });
}

/** The words of an entry: the question, the card's or the approval's summary, else the Host's reason. */
function entryText(entry: InboxEntry): string {
  switch (entry.kind) {
    case "question": return entry.question;
    case "card": return entry.summary;
    case "approval": return entry.approval.summary ?? t("conversation.approval.title.other");
    case "other": return detailText(entry.thread) ?? t("threads.status.needs_you");
    case "stalled": return stalledText(entry.quietFor);
  }
}

/** The label of the option a question falls back to when it expires. */
function fallbackLabel(entry: InboxEntry): string | undefined {
  return entry.kind === "question" ? entry.options.find((option) => option.id === entry.fallback)?.label : undefined;
}

function AskCard(props: { entry: InboxEntry }) {
  const entry = () => props.entry;
  const thread = () => props.entry.thread;
  const batchable = () => suggestion(entry()) !== undefined;
  return (
    <Card testID={`inbox-item-${entry().key}`} size="sm" class={cn("flex-row gap-3", highRisk(entry()) && "border-destructive/50")}>
      <View class="w-4 pt-0.5">
        <If when={batchable()}>
          <Checkbox
            testID={`inbox-item-${entry().key}-tick`}
            checked={!untickedSignal().has(entry().key)}
            accessibilityLabel={t("inbox.batch.tick", { text: entryText(entry()) })}
            onChange={(on) => untickedSignal.update((current) => {
              const next = new Set(current);
              if (on) next.delete(entry().key);
              else next.add(entry().key);
              return next;
            })}
          />
        </If>
      </View>
      <View class="flex-1 min-w-0 gap-1">
        <View class="flex-row items-center gap-2">
          <BotAvatar bot={botById(thread().botId) ?? { name: thread().botId }} size="xs" />
          <View
            testID={`inbox-item-${entry().key}-thread`}
            accessible
            role="link"
            focusable
            accessibilityLabel={t("inbox.openThreadOf", { thread: threadName(thread()) })}
            onPress={() => openThread(thread().botId, thread().id)}
            class={cn("min-w-0 shrink rounded-sm hover:opacity-80", focusRing)}
          >
            <Text class="text-xs text-muted-foreground truncate hover:underline">{`${threadBotName(thread().botId)} · ${threadName(thread())}`}</Text>
          </View>
          <If when={highRisk(entry())}>
            <Badge variant="destructive" testID={`inbox-item-${entry().key}-risk`}>
              <Icon name="triangle-alert" />
              <Text>{t("inbox.highRisk")}</Text>
            </Badge>
          </If>
          <View class="flex-1" />
          <If when={entry().kind === "question" ? (entry() as Extract<InboxEntry, { kind: "question" }>).expiresAt : undefined}>
            {(at) => (
              <View testID={`inbox-item-${entry().key}-expires`} accessible accessibilityLabel={t("choice.expiresLabel", {
                time: timeLeft(at()), option: fallbackLabel(entry()) ?? "" })} class="shrink-0 flex-row items-center gap-1">
                <Icon name="clock" class="size-3.5 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground tabular-nums">{timeLeft(at())}</Text>
              </View>
            )}
          </If>
          <Text class="shrink-0 text-xs text-muted-foreground">{formatAgo(thread().at)}</Text>
        </View>
        <Text class="text-sm text-foreground">{entryText(entry())}</Text>
        <View class="flex-row flex-wrap items-center gap-2 pt-1">
          <EntryActions entry={entry()} />
        </View>
      </View>
      <EntryMenu entry={entry()} />
    </Card>
  );
}

function EntryActions(props: { entry: InboxEntry }) {
  const entry = props.entry;
  switch (entry.kind) {
    case "question": return <QuestionActions entry={entry} />;
    case "card": return <CardActions entry={entry} />;
    case "approval": return <ApprovalActions entry={entry} />;
    case "other":
    case "stalled":
      return (
        <Button testID={`inbox-item-${entry.key}-open`} size="sm" variant="outline" onPress={() => openThread(entry.thread.botId, entry.thread.id)}>
          {t("overview.look")}
        </Button>
      );
  }
}

function QuestionActions(props: { entry: Extract<InboxEntry, { kind: "question" }> }) {
  const key = props.entry.key;
  const draft = () => itemActionDraft(key);
  const busy = () => draft()?.running === true;
  const answer = () => {
    const value = draft()?.values.answer;
    return typeof value === "string" ? value : "";
  };
  const submit = (value: string) => void actOnItem({ botId: props.entry.thread.botId, itemKey: key, action: "answer", values: { answer: value } });
  return (
    <>
      <If
        when={props.entry.options.length > 0}
        else={
          <View class="flex-1 flex-row items-center gap-2 min-w-48">
            <View class="flex-1">
              <Input
                size="sm"
                testID={`inbox-item-${key}-input`}
                placeholder={t("inbox.replyPlaceholder")}
                accessibilityLabel={t("conversation.answerLabel", { question: props.entry.question })}
                value={answer()}
                disabled={busy()}
                onChange={(e) => setItemActionValues(key, { answer: e.value })}
                onSubmit={() => answer() !== "" && !busy() && submit(answer())}
              />
            </View>
            <Button testID={`inbox-item-${key}-answer`} size="sm" loading={busy()} disabled={answer() === ""} onPress={() => submit(answer())}>
              {t("conversation.answer")}
            </Button>
          </View>
        }
      >
        <Each of={props.entry.options} key={(option) => option.id}>
          {(option) => (
            <Button
              testID={`inbox-item-${key}-${option().id}`}
              size="sm"
              variant={option().id === props.entry.recommended ? "default" : "outline"}
              disabled={busy()}
              onPress={() => submit(option().id)}
            >
              <If when={option().id === props.entry.fallback}>
                <Icon name="clock" />
              </If>
              <Text>{option().id === props.entry.recommended ? t("conversation.recommendedOption", { label: option().label }) : option().label}</Text>
            </Button>
          )}
        </Each>
      </If>
      <If when={draft()?.error}>
        {(code) => <View role="alert" class="w-full"><Text class="text-xs text-destructive">{errorText(code())}</Text></View>}
      </If>
    </>
  );
}

function CardActions(props: { entry: Extract<InboxEntry, { kind: "card" }> }) {
  const key = props.entry.key;
  const state = () => cardBusySignal().get(key);
  const decide = async (decision: "confirmed" | "rejected") => {
    if (state() === null) return;
    cardBusySignal.update((current) => new Map(current).set(key, null));
    try {
      await decideCard(props.entry.cardId, decision);
      cardBusySignal.update((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    } catch (error) {
      cardBusySignal.update((current) => new Map(current).set(key, errorText((error as { code?: string }).code ?? "internal")));
    }
    reloadBoardView();
  };
  return (
    <>
      <Button testID={`inbox-item-${key}-look`} size="sm" variant="outline" onPress={() => openThread(props.entry.thread.botId, props.entry.thread.id)}>
        {t("inbox.lookFirst")}
      </Button>
      <Button testID={`inbox-item-${key}-confirm`} size="sm" variant={highRisk(props.entry) ? "outline" : "default"} loading={state() === null}
        onPress={() => void decide("confirmed")}>
        {t("effects.card.confirm")}
      </Button>
      <Button testID={`inbox-item-${key}-decline`} size="sm" variant="ghost" disabled={state() === null} onPress={() => void decide("rejected")}>
        {t("effects.card.decline")}
      </Button>
      <If when={state()}>
        {(message) => <View role="alert" class="w-full"><Text class="text-xs text-destructive">{message()}</Text></View>}
      </If>
    </>
  );
}

function ApprovalActions(props: { entry: Extract<InboxEntry, { kind: "approval" }> }) {
  const { taskId, approvalId } = props.entry.approval;
  const control = approvalDecisionControl(() => ({ taskId, approvalId }));
  return (
    <>
      <Button testID={`inbox-item-${props.entry.key}-approve`} size="sm" loading={control.running() === "approve"} disabled={control.running() !== null}
        onPress={() => void control.decide("approve")}>
        {t("conversation.approval.approve.other")}
      </Button>
      <Button testID={`inbox-item-${props.entry.key}-always`} size="sm" variant="outline" disabled={control.running() !== null}
        onPress={() => void control.decide("approve", true)}>
        {t("conversation.approval.always")}
      </Button>
      <Button testID={`inbox-item-${props.entry.key}-reject`} size="sm" variant="outline" loading={control.running() === "reject"} disabled={control.running() !== null}
        onPress={() => void control.decide("reject")}>
        {t("conversation.approval.reject.other")}
      </Button>
      <If when={control.error()}>
        {(message) => <View role="alert" class="w-full"><Text class="text-xs text-destructive">{message()}</Text></View>}
      </If>
    </>
  );
}

/** The entry's ⋯ menu: remind me later at one of three times, or open its thread. */
function EntryMenu(props: { entry: InboxEntry }) {
  return (
    <DropdownMenu
      testID={`inbox-item-${props.entry.key}-menu`}
      align="end"
      trigger={
        <Button variant="ghost" size="icon-xs" hasPopup accessibilityLabel={t("inbox.more", { text: entryText(props.entry) })}>
          <Icon name="ellipsis" />
        </Button>
      }
    >
      <Each of={snoozeChoices()} key={(choice) => choice.id}>
        {(choice) => (
          <DropdownMenuItem testID={`inbox-item-${props.entry.key}-snooze-${choice().id}`} icon="clock" onSelect={() => snooze(props.entry.key, choice().until)}>
            {t(`inbox.snooze.${choice().id}`)}
          </DropdownMenuItem>
        )}
      </Each>
      <DropdownMenuSeparator />
      <DropdownMenuItem testID={`inbox-item-${props.entry.key}-menu-thread`} icon="external-link" onSelect={() => openThread(props.entry.thread.botId, props.entry.thread.id)}>
        {t("inbox.openThread")}
      </DropdownMenuItem>
    </DropdownMenu>
  );
}

const markingSignal = signal(false);

/** FYI: results waiting for a look, each opening its thread; Mark all as read marks every one viewed. */
function FyiList(props: { threads: readonly ThreadSummary[] }) {
  const markAll = async () => {
    if (markingSignal()) return;
    markingSignal.set(true);
    try {
      for (const thread of props.threads) await markThreadViewed(thread.id).catch(() => undefined);
    } finally {
      markingSignal.set(false);
      reloadBoardView();
    }
  };
  return (
    <If
      when={props.threads.length > 0}
      else={<Text testID="inbox-fyi-empty" class="text-sm text-muted-foreground px-1">{t("inbox.fyiEmpty")}</Text>}
    >
      <Card size="sm" class="gap-0 py-1">
        <View role="list" accessibilityLabel={t("inbox.fyiTitle")}>
          <Each of={props.threads.slice(0, INBOX_LIMIT)} key={(thread) => thread.id}>
            {(thread) => (
              <Item
                testID={`inbox-fyi-${thread().id}`}
                size="sm"
                accessibilityLabel={fyiTitle(thread())}
                onPress={() => openThread(thread().botId, thread().id)}
                class="px-1 py-2"
              >
                <ItemMedia><StatusGlyph status={thread().status} /></ItemMedia>
                <ItemContent class="gap-0.5">
                  <Text class="text-sm text-foreground truncate">{fyiTitle(thread())}</Text>
                  <Text class="text-xs text-muted-foreground truncate">
                    {[detailText(thread()), formatAgo(thread().at)].filter(Boolean).join(" · ")}
                  </Text>
                </ItemContent>
                <Button testID={`inbox-fyi-${thread().id}-open`} size="sm" variant="outline" onPress={() => openThread(thread().botId, thread().id)}>
                  {t("inbox.open")}
                </Button>
              </Item>
            )}
          </Each>
        </View>
      </Card>
      <View class="flex-row items-center gap-2">
        <Button testID="inbox-mark-all" size="sm" variant="outline" loading={markingSignal()} onPress={() => void markAll()}>
          <Icon name="check" />
          <Text>{t("inbox.markAll")}</Text>
        </Button>
      </View>
    </If>
  );
}

/** "Writer finished: Weekly slides", or for a Bot's own conversation "Writer replied to you". */
const fyiTitle = (thread: ThreadSummary): string =>
  thread.title === null
    ? t("inbox.fyiReplied", { bot: threadBotName(thread.botId) })
    : t("inbox.fyiDone", { bot: threadBotName(thread.botId), title: thread.title });
