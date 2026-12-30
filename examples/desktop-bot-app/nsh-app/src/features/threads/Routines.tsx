import { formatDate, t } from "../../i18n.ts";
import { Text, View } from "nsh";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  botRoutines,
  hostReady,
  openThread,
  reloadBotRoutines,
  selectedBotRoutines,
  setRoutineLifecycle,
} from "../../store.ts";
import type { RoutineView } from "../../../../src/host/routines/view.ts";
import { createCommand } from "../conversation/command.ts";
import { scheduleText } from "./schedule.ts";
import {
  Button,
  Card,
  DropdownMenu,
  DropdownMenuItem,
  Icon,
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
  Switch,
  showAlertDialog,
} from "../../ui/index.ts";

/**
 * The Threads tab's Routines (DESIGN.md §23, #2713, ADR-057 D8), on top as the Grok app lists a Bot's routines: one
 * card, a row per open routine with its schedule (its next run in the row's label). A row opens the routine's thread; its switch pauses and
 * resumes the runs; ⋯ › End stops them for good after the native alert confirms it. The Bot creates and edits its
 * routines itself, so nothing here adds one. An empty list is one muted line.
 */
export function RoutinesGroup() {
  const failure = () => {
    const error = botRoutines.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  return (
    <View testID="threads-routines" class="gap-1.5">
      <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-muted-foreground">
        {t("routines.title")}
      </Text>
      <If
        when={failure()}
        else={
          <If when={selectedBotRoutines()} else={<Text class="text-xs text-muted-foreground">{hostReady() ? t("activity.loading") : t("activity.offline")}</Text>}>
            {(routines) => (
              <If when={routines().length > 0} else={<Text testID="threads-routines-empty" class="text-xs text-muted-foreground">{t("routines.empty")}</Text>}>
                <Card size="xs" class="p-0 gap-0">
                  <View role="list" accessibilityLabel={t("routines.title")}>
                    <Each of={routines()} key={(routine) => routine.id}>
                      {(routine) => (
                        <View>
                          <If when={routines()[0]?.id !== routine().id}>
                            <ItemSeparator />
                          </If>
                          <RoutineRow routine={routine()} />
                        </View>
                      )}
                    </Each>
                  </View>
                </Card>
              </If>
            )}
          </If>
        }
      >
        {(message) => (
          <View role="alert" testID="threads-routines-error" class="flex-row items-center gap-3">
            <Text class="text-sm text-destructive flex-1">{t("routines.unavailable", { error: message() })}</Text>
            <Button testID="threads-routines-retry" variant="outline" size="sm" loading={botRoutines.loading()} onPress={reloadBotRoutines}>
              {t("common.retry")}
            </Button>
          </View>
        )}
      </If>
    </View>
  );
}

function RoutineRow(props: { routine: RoutineView }) {
  const command = createCommand();
  const id = () => `threads-routine-${props.routine.id}`;
  const paused = () => props.routine.lifecycle === "paused";
  const next = () =>
    paused()
      ? t("routines.paused")
      : props.routine.nextRunAt === null
        ? t("routines.waiting")
        : t("routines.next", { time: formatDate(props.routine.nextRunAt) });
  const schedule = () => scheduleText(props.routine.schedule);
  const busy = () => command.busy() || !hostReady();
  const end = async () => {
    const answer = await showAlertDialog({
      title: t("routines.confirmEnd"),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("routines.end"), role: "destructive", id: "end" },
      ],
      closeOnEscape: true,
    });
    if (answer.action === "end") await command.run(() => setRoutineLifecycle(props.routine.botId, props.routine.id, "completed"));
  };
  return (
    <View testID={id()} class="gap-0">
      <View class="flex-row items-center gap-1 pr-2">
        <Item
          size="sm"
          testID={`${id()}-open`}
          accessibilityLabel={t("routines.rowLabel", { title: props.routine.title, schedule: schedule(), next: next() })}
          onPress={() => openThread(props.routine.botId, props.routine.threadId)}
          class="flex-1 min-w-0 px-3 py-2.5"
        >
          <ItemMedia>
            <View class="relative">
              <Icon name="clock" class={paused() ? "text-muted-foreground/60" : "text-muted-foreground"} />
              <If when={props.routine.lastError !== undefined}>
                <View testID={`${id()}-error-dot`} class="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-destructive" />
              </If>
            </View>
          </ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{props.routine.title}</ItemTitle>
            <ItemDescription class="line-clamp-1 text-xs">{paused() ? `${schedule()} · ${next()}` : schedule()}</ItemDescription>
          </ItemContent>
        </Item>
        <Switch
          testID={`${id()}-active`}
          accessibilityLabel={t("routines.runLabel", { title: props.routine.title })}
          checked={!paused()}
          disabled={busy()}
          onChange={(checked) => void command.run(() => setRoutineLifecycle(props.routine.botId, props.routine.id, checked ? "active" : "paused"))}
        />
        <DropdownMenu
          testID={`${id()}-menu`}
          align="end"
          trigger={
            <Button variant="ghost" size="icon-sm" testID={`${id()}-more`} disabled={busy()} accessibilityLabel={t("routines.more", { title: props.routine.title })}>
              <Icon name="ellipsis" />
            </Button>
          }
        >
          <DropdownMenuItem testID={`${id()}-end`} variant="destructive" onSelect={() => void end()}>
            {t("routines.end")}
          </DropdownMenuItem>
        </DropdownMenu>
      </View>
      <If when={props.routine.lastError}>
        {(error) => (
          <Text testID={`${id()}-last-error`} class="text-xs px-3 pb-2 text-destructive">
            {t("routines.lastError", { at: formatDate(error().at) })}
          </Text>
        )}
      </If>
      <If when={command.error()}>
        <View role="alert" testID={`${id()}-error`} class="px-3 pb-2">
          <Text class="text-xs text-destructive">{command.error()}</Text>
        </View>
      </If>
    </View>
  );
}
