import { t } from "../../i18n.ts";
import { NoBotsHero, QuietEmpty } from "../shell/EmptyStates.tsx";
import { cleanup, Scroll, Text, View, type ViewRef } from "nsh";
import { shortcutLabel } from "../../desktop.ts";
import { bridgeErrorText, errorText } from "../../statusCopy.ts";
import {
  archiveBot,
  archiveConfirm,
  botSheet,
  clearSelectedContext,
  closeArchiveConfirm,
  closeBotSheet,
  editSelectedBot,
  headerCommand,
  hostReady,
  inspector,
  boardView,
  mainThread,
  openThread,
  reloadBoardView,
  requestArchiveSelectedBot,
  requestNewThread,
  selectedBot,
  selectedBotActionable,
  selectedBotEditable,
  toggleInspector,
} from "../../store.ts";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import { StatusGlyph } from "../threads/StatusGlyph.tsx";
import { progressLabel, progressText, statusText, threadName } from "../threads/copy.ts";
import { createCommand } from "./command.ts";
import { ArchiveBotDialog } from "./ArchiveBotDialog.tsx";
import { ProfileEditor } from "./ProfileEditor.tsx";
import { ThreadChat } from "./ThreadChat.tsx";
import { ColumnHeader } from "../shell/ColumnHeader.tsx";
import { SidebarToggle } from "../shell/SidebarToggle.tsx";
import { NewThreadDialog } from "../threads/NewThread.tsx";
import { InspectorShowButton } from "../shell/InspectorToggle.tsx";
import {
  Badge, Button, DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, Icon, Spinner, cn, focusRing, motion,
} from "../../ui/index.ts";

/**
 * The centre pane (DESIGN.md §16, §23): the selected Bot's header (name, agent, activity pill, More, inspector toggle),
 * then the Bot's `main` conversation and composer, with the Bot sheet (DESIGN.md §14) over them. The centre is always
 * the Bot itself (owner 2026-12-08): its other threads open in their own right-panel tabs, so the owner talks to the Bot
 * here and to a thread there.
 */
export function ConversationScreen() {
  const snapshot = () => boardView();
  const failure = () => {
    const error = boardView.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  // Keyed by the sheet's Bot id, fresh for each New Bot: each sheet starts from fresh drafts.
  const sheetEntries = () => {
    const entry = botSheet();
    return entry === null ? [] : [entry];
  };
  // The pane `main` takes: its transcript fills the column and the composer stays at its bottom.
  const shownMain = () => {
    const bot = selectedBot();
    const current = mainThread();
    return bot !== undefined && current !== undefined ? { bot, current } : null;
  };
  return (
    <View testID="conversation-section" class="flex-1">
      <If when={selectedBot()}>
        <ConversationHeader />
      </If>
      <If when={failure()}>
        <View role="alert" testID="conv-view-error" class="flex-row items-center gap-3 px-6 pt-4 max-w-4xl w-full self-center">
          <Text class="text-sm text-destructive flex-1">{t("conversation.unavailable", { error: failure() ?? "" })}</Text>
          <Button testID="conv-view-retry" variant="outline" size="sm" onPress={reloadBoardView}>
            {t("common.retry")}
          </Button>
        </View>
      </If>
      <If when={snapshot()}>
        {(loaded) => (
          <Each of={sheetEntries()} key={(entry) => entry.profile.id}>
            {(entry) => (
              <ProfileEditor
                initial={entry().profile}
                roles={loaded().roles}
                models={loaded().models}
                onDone={(saved) => closeBotSheet(entry(), saved)}
              />
            )}
          </Each>
        )}
      </If>
      <If
        when={shownMain()}
        else={
          <Scroll testID="conversation-scroll" class="flex-1" contentClass="p-6 gap-4 max-w-4xl w-full self-center">
            <If
              when={snapshot()}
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
              {(loaded) => (
                <If
                  when={selectedBot()}
                  else={
                    <If
                      when={loaded().bots.length > 0}
                      else={<NoBotsHero testID="conversation-empty" />}
                    >
                      <QuietEmpty icon="message-square" title={t("conversation.select")} />
                    </If>
                  }
                >
                  {(selected) => (
                    <View class="gap-3">
                      <If when={selected().archived}>
                        <Text testID="conv-archived" class="text-xs text-muted-foreground">{t("conversation.archivedHint")}</Text>
                      </If>
                      <View class="flex-row items-center gap-2" accessibilityState={{ busy: true }}>
                        <Spinner />
                        <Text class="text-sm text-muted-foreground">{t("conversation.loadingBot")}</Text>
                      </View>
                    </View>
                  )}
                </If>
              )}
            </If>
          </Scroll>
        }
      >
        {(shown) => (
          // Keyed by Bot: each Bot gets a fresh composer, so a draft or pending send never carries over.
          <Each of={[shown().current.threadId]} key={(id) => id}>
            {() => (
              <ThreadChat
                bot={shown().bot}
                current={shown().current}
                testID="conversation-thread"
                opensAnswers
                class="flex-1 min-h-0 px-6 pt-4 pb-4 gap-3 max-w-4xl w-full self-center"
              />
            )}
          </Each>
        )}
      </If>
    </View>
  );
}

/** The selected Bot's header: name, agent pill, the More menu (Clear context lives there) and the inspector toggle. */
function ConversationHeader() {
  let moreButton: ViewRef | undefined;
  const archiving = createCommand();
  // An Archive reply can land after the header went away: it then changes nothing.
  let mounted = true;
  cleanup(() => {
    mounted = false;
    moreButton = undefined;
  });
  const commandError = () => {
    const code = headerCommand().error;
    return code === null ? null : errorText(code);
  };
  const archive = async () => {
    const id = archiveConfirm();
    if (id === null) return;
    if ((await archiving.run(() => archiveBot(id))) && mounted) {
      closeArchiveConfirm();
      reloadBoardView();
    }
  };
  return (
    <View class="shrink-0">
      <ColumnHeader testID="conv-header" column="page" class="h-13 flex-row items-center justify-between gap-3 pl-2.5 pr-2.5">
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <SidebarToggle />
          <Text role="header" accessibilityLevel={1} class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
            {selectedBot()?.name ?? ""}
          </Text>
          <If when={selectedBot()?.role}>
            {(role) => (
              // The badge aligns itself to the top of its box: its own box centres it on the name.
              <View class="min-w-0 shrink">
                <Badge variant="secondary" testID="conv-header-role" class="max-w-60">
                  <Text class="text-xs font-medium leading-snug text-secondary-foreground line-clamp-1">{role()}</Text>
                </Badge>
              </View>
            )}
          </If>
          <View accessibilityLiveRegion="polite">
            <If when={selectedBot()?.activity}>{(activity) => <ActivityPill bot={selectedBot()!} activity={activity()} />}</If>
          </View>
        </View>
        <View class="flex-row items-center gap-1">
          <Button
            variant="ghost"
            testID="thread-new-start"
            size="icon-sm"
            accessibilityLabel={t("threads.new")}
            disabled={!selectedBotActionable() || !hostReady()}
            onPress={requestNewThread}
          >
            <Icon name="square-pen" />
          </Button>
          <If when={selectedBot()}>{(bot) => <NewThreadDialog botId={bot().id} />}</If>
          <DropdownMenu
            testID="conv-more-menu"
            trigger={
              <Button
                variant="ghost"
                testID="conv-more"
                size="icon-sm"
                accessibilityLabel={t("shell.moreActions")}
                ref={(node) => {
                  moreButton = node;
                }}
              >
                <Icon name="ellipsis" />
              </Button>
            }
          >
            <DropdownMenuItem
              testID="conv-edit-profile"
              icon="pencil"
              shortcut={shortcutLabel("mod+e")}
              disabled={!selectedBotEditable()}
              onSelect={editSelectedBot}
            >{t("menu.editBot")}</DropdownMenuItem>
            <DropdownMenuItem
              testID="conv-more-clear"
              icon="refresh-cw"
              shortcut={shortcutLabel("mod+shift+k")}
              disabled={!selectedBotActionable() || headerCommand().running !== null}
              onSelect={() => void clearSelectedContext()}
            >{t("menu.clearContext")}</DropdownMenuItem>
            <DropdownMenuItem
              testID="conv-more-inspector"
              icon="panel-right"
              shortcut={shortcutLabel("mod+alt+i")}
              onSelect={toggleInspector}
            >{t(inspector() === null ? "menu.showInspector" : "menu.hideInspector")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              testID="conv-more-archive"
              icon="archive"
              disabled={!selectedBotActionable()}
              onSelect={requestArchiveSelectedBot}
              variant="destructive"
            >{t("menu.archiveBot")}</DropdownMenuItem>
          </DropdownMenu>
          <InspectorShowButton />
        </View>
      </ColumnHeader>
      <If when={commandError()}>
        {(message) => (
          <View testID="conv-header-error" role="alert" class="px-5 pb-2">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
      <ArchiveBotDialog
        idPrefix="bot-archive"
        open={archiveConfirm() !== null}
        busy={archiving.busy()}
        error={archiving.error()}
        onKeep={closeArchiveConfirm}
        onConfirm={() => void archive()}
        returnFocus={() => moreButton}
      />
    </View>
  );
}

/**
 * The activity pill (DESIGN.md §23): what the Bot is doing now, from the Host's `activity` (the working thread, else the
 * first that needs the owner, else the first that waits). Pressing it opens that thread; its live region (the header's)
 * reads a change out politely.
 */
function ActivityPill(props: { bot: BotView; activity: NonNullable<BotView["activity"]> }) {
  const progress = () => props.activity.progress;
  const label = () => [`${statusText(props.activity.status)} · ${threadName(props.activity)}`,
    ...(progress() === undefined ? [] : [progressText(progress()!)])].join(" · ");
  const spoken = () => [`${statusText(props.activity.status)} · ${threadName(props.activity)}`,
    ...(progress() === undefined ? [] : [progressLabel(progress()!)])].join(", ");
  return (
    <View
      testID="conv-activity-pill"
      accessible
      role="button"
      focusable
      accessibilityLabel={spoken()}
      accessibilityHint={t("threads.open")}
      onPress={() => openThread(props.bot.id, props.activity.threadId)}
      class={cn("min-w-0 shrink active:opacity-80", motion.color, focusRing)}
    >
      <Badge
        variant={props.activity.status === "needs_you" ? "warning" : "secondary"}
        accessibilityLabel={spoken()}
      >
        <StatusGlyph status={props.activity.status} testID="conv-activity-working" />
        {label()}
      </Badge>
    </View>
  );
}
