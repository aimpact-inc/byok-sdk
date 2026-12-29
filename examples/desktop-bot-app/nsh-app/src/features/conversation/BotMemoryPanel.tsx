import { formatDate, formatNumber, formattingLocale, t, tCount } from "../../i18n.ts";
import { cleanup, effect, localeSettings, Scroll, signal, Text, View } from "nsh";
import type { BotMemory } from "../../../../src/host/conversation/types.ts";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import { MarkdownView } from "../../components/index.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  botMemory, botMemoryNote, editBotMemoryElsewhere, openMemoryTab, reloadBotMemory, type MemoryTabView, type TidyNight,
} from "../../store.ts";
import { SheetSection } from "./SheetSection.tsx";
import { Button, Card, Icon, Progress, Select, type SelectOption, Spinner, SERIF, Switch } from "../../ui/index.ts";

type MemoryRead =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly memory: BotMemory };

/** The store's `bot.memory` read as seen by `botId`: another Bot's last value still loads for this one. */
function memoryRead(botId: string): MemoryRead {
  const value = botMemory();
  const ready: MemoryRead | undefined = value !== undefined && value.botId === botId ? { state: "ready", memory: value.memory } : undefined;
  if (botMemory.loading()) {
    return ready ?? { state: "loading" };
  }
  const error = botMemory.error();
  if (error !== undefined) {
    return { state: "failed", message: bridgeErrorText(error) };
  }
  return ready ?? { state: "loading" };
}

/** The things `MEMORY.md` lists: its list items (`-`, `*`, `+` or `1.`), as the owner reads "23 件事". */
export function rememberedCount(text: string): number {
  return text.split(/\r?\n/u).filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+\S/u.test(line)).length;
}

/** The first few headings of `MEMORY.md`, as plain words ("你的偏好、常用股票、做事习惯"). */
function rememberedTopics(text: string): string[] {
  return text.split(/\r?\n/u)
    .map((line) => /^#{1,3}\s+(.+?)\s*#*\s*$/u.exec(line)?.[1] ?? null)
    .filter((heading): heading is string => heading !== null)
    .slice(0, 3);
}

const usedPercent = (resident: NonNullable<BotMemory["resident"]>) =>
  resident.limitBytes > 0 ? Math.min(100, Math.round((resident.byteCount / resident.limitBytes) * 100)) : 100;

/** A note's name as people read it: its file name without the folder below `notes/` or the `.md`. */
export function noteTitle(name: string): string {
  return (name.split("/").at(-1) ?? name).replace(/\.(md|markdown|txt)$/iu, "");
}

function residentSummary(resident: NonNullable<BotMemory["resident"]>): string {
  if (resident.text === null) return t("memory.summaryLong");
  const count = rememberedCount(resident.text);
  if (count === 0 && resident.text.trim() === "") return t("memory.summaryNone");
  const topics = rememberedTopics(resident.text);
  return topics.length > 0
    ? tCount("memory.summaryTopics", count, { topics: topics.join(t("memory.topicSeparator")) })
    : tCount("memory.summaryCount", count);
}

function lastDreamText(dream: BotMemory["lastDream"]): string {
  if (dream === null) return t("memory.tidyNever");
  if (dream.outcome === "succeeded") return t("memory.tidyLast", { at: formatDate(dream.at) });
  return dream.reason === null
    ? t("memory.tidyLastNot", { at: formatDate(dream.at) })
    : t("memory.tidyLastNotWhy", { at: formatDate(dream.at), reason: t(`memory.reason.${dream.reason}`) });
}

/** The time that the switch turns on when the Bot had none. */
const USUAL_TIME = { hour: 3, minute: 0 } as const;

/** The full hours of a day in the app's language. A Bot keeps the minute it has. */
function hourItems(minute: number): SelectOption[] {
  const time = new Intl.DateTimeFormat(formattingLocale(), { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  return Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), title: time.format(new Date(Date.UTC(2024, 0, 1, hour, minute))) }));
}

/** A zone as people read it: "America/New York". */
const zoneName = (zone: string): string => zone.replaceAll("_", " ");

/** A line of the tidy-up card: what it sets, then its control. */
function TidyRow(props: { label: string; children: unknown }) {
  return (
    <View class="flex-row flex-wrap items-center gap-3">
      <Text class="min-w-24 flex-1 text-sm text-foreground">{props.label}</Text>
      {props.children as never}
    </View>
  );
}

/**
 * When the Bot tidies its memory: the switch, and while it is on the hour and the zone. Each change is given to
 * `onChange` at once. The zone is the one of this computer. A Bot that was set up in another zone keeps it until the
 * owner picks this one, so only then there is something to choose.
 */
function TidyControls(props: { night: TidyNight | null | undefined; disabled: boolean; onChange: (night: TidyNight | null) => void }) {
  // The Host gives no time while the tidying is off, so the time seen last is kept for turning it on again.
  let last: TidyNight | undefined;
  effect(() => {
    if (props.night) last = props.night;
  });
  const here = () => localeSettings().timeZone;
  const zoneItems = (zone: string): SelectOption[] => [
    { value: here(), title: t("memory.tidyZoneHere", { zone: zoneName(here()) }) },
    { value: zone, title: zoneName(zone) },
  ];
  return (
    <View class="gap-2">
      <Switch
        testID="conv-memory-dreaming"
        label={t("memory.tidySwitch")}
        checked={Boolean(props.night)}
        disabled={props.disabled || props.night === undefined}
        onChange={(on) => props.onChange(on ? last ?? { ...USUAL_TIME, timeZone: here() } : null)}
      />
      <Text class="text-xs text-muted-foreground">{t("memory.tidyQuota")}</Text>
      <If when={props.night}>
        {(night) => (
          <>
            <TidyRow label={t("memory.tidyTime")}>
              <Select
                testID="conv-memory-dreaming-hour"
                accessibilityLabel={t("memory.tidyTime")}
                items={hourItems(night().minute)}
                value={String(night().hour)}
                disabled={props.disabled}
                onValueChange={(hour) => {
                  if (hour !== null && Number(hour) !== night().hour) props.onChange({ ...night(), hour: Number(hour) });
                }}
              />
            </TidyRow>
            <TidyRow label={t("memory.tidyZone")}>
              <If
                when={night().timeZone !== here()}
                else={<Text testID="conv-memory-dreaming-zone" class="text-sm text-muted-foreground">{zoneName(night().timeZone)}</Text>}
              >
                <Select
                  testID="conv-memory-dreaming-zone"
                  accessibilityLabel={t("memory.tidyZone")}
                  items={zoneItems(night().timeZone)}
                  value={night().timeZone}
                  disabled={props.disabled}
                  onValueChange={(timeZone) => {
                    if (timeZone !== null && timeZone !== night().timeZone) props.onChange({ ...night(), timeZone });
                  }}
                />
              </If>
            </TidyRow>
          </>
        )}
      </If>
    </View>
  );
}

/** One row of the memory card: an icon, a bold title, one plain line (and what is under it), and 查看 at the right. */
function MemoryRow(props: { testID: string; icon: "file-text" | "sparkles"; title: string; line: string; view: string; onView?: () => void; children?: unknown }) {
  return (
    <View testID={props.testID} class="flex-row items-center gap-3 px-4 py-3">
      <Icon name={props.icon} class="text-muted-foreground" />
      <View class="min-w-0 flex-1 gap-1">
        <Text class="text-sm font-semibold text-foreground">{props.title}</Text>
        <Text class="text-xs text-muted-foreground">{props.line}</Text>
        {props.children as never}
      </View>
      <If when={props.onView}>
        {(onView) => (
          <Button testID={`${props.testID}-view`} variant="outline" size="sm" onPress={onView()}>
            {props.view}
          </Button>
        )}
      </If>
    </View>
  );
}

/**
 * The 记忆 section of a Bot's settings (owner 2026-12-08, board P-BotMemSection): 一直记得 (what it holds in plain words
 * and how full it is) and 笔记 (how many), each with 查看, which opens the memory tab beside the settings; then when it
 * tidies up, and what came of the last night in the Bot's own words. No sizes, folders or file names. A Bot being created
 * has no memory yet, so it shows only when it tidies up.
 */
export function BotMemoryPanel(props: {
  botId: string;
  creating: boolean;
  /** `null`: the Bot does not tidy up. `undefined`: not read yet, or it could not be read. */
  night: TidyNight | null | undefined;
  disabled: boolean;
  onNightChange: (night: TidyNight | null) => void;
  /** Opens the setting for which AI tidies, which is one for all Bots. */
  onDreamingSettings: () => void;
}) {
  const read = (): MemoryRead | undefined => (props.creating ? undefined : memoryRead(props.botId));
  const ready = () => {
    const current = read();
    return current?.state === "ready" ? current.memory : undefined;
  };
  const failure = () => {
    const current = read();
    return current?.state === "failed" ? current.message : null;
  };
  return (
    <View testID="conv-memory" class="gap-4">
      <If when={failure()}>
        <View role="alert" testID="conv-memory-error" class="flex-row items-center gap-3">
          <Text class="text-sm text-destructive flex-1">{t("memory.error", { error: failure() ?? "" })}</Text>
          <Button testID="conv-memory-retry" variant="outline" size="sm" onPress={reloadBotMemory}>
            {t("common.retry")}
          </Button>
        </View>
      </If>
      <If when={read()?.state === "loading"}>
        <View class="flex-row items-center gap-2" accessibilityState={{ busy: true }}>
          <Spinner />
          <Text class="text-sm text-muted-foreground">{t("memory.loading")}</Text>
        </View>
      </If>
      <If when={ready()}>
        {(memory) => (
          <Card size="xs" class="p-0 gap-0">
            <If
              when={memory().resident}
              else={<MemoryRow testID="conv-memory-resident" icon="file-text" title={t("memory.alwaysRemembered")} line={t("memory.summaryNone")} view="" />}
            >
              {(resident) => (
                <MemoryRow
                  testID="conv-memory-resident"
                  icon="file-text"
                  title={t("memory.alwaysRemembered")}
                  line={residentSummary(resident())}
                  view={t("memory.view")}
                  onView={() => openMemoryTab({ kind: "resident" })}
                >
                  <Progress size="sm" class="mt-1" accessibilityLabel={t("memory.alwaysRemembered")} value={usedPercent(resident())} valueText={t("memory.used", { percent: formatNumber(usedPercent(resident())) })} />
                  <If
                    when={resident().overLimit}
                    else={<Text class="text-xs text-muted-foreground">{t("memory.used", { percent: formatNumber(usedPercent(resident())) })}</Text>}
                  >
                    <View role="alert" testID="conv-memory-over-limit">
                      <Text class="text-xs text-destructive">{t("memory.full")}</Text>
                    </View>
                  </If>
                </MemoryRow>
              )}
            </If>
            <View class="h-px bg-border" />
            <MemoryRow
              testID="conv-memory-notes"
              icon="sparkles"
              title={t("memory.notes")}
              line={memory().notes === null
                ? t("common.unavailable")
                : memory().notes!.count === 0 ? t("memory.notesNone") : tCount("memory.notesCount", memory().notes!.count)}
              view={t("memory.view")}
              onView={(memory().notes?.count ?? 0) > 0 ? () => openMemoryTab({ kind: "notes" }) : undefined}
            />
          </Card>
        )}
      </If>
      <SheetSection title={t("memory.tidy")}>
        <Card size="xs" class="gap-1 px-4 py-3">
          <TidyControls night={props.night} disabled={props.disabled} onChange={props.onNightChange} />
          <If when={ready()}>
            {(memory) => (
              <>
                <Text testID="conv-memory-last-dream" class="text-xs text-muted-foreground">
                  {memory().nextDream === null
                    ? lastDreamText(memory().lastDream)
                    : t("memory.tidyNext", { last: lastDreamText(memory().lastDream), next: formatDate(memory().nextDream!) })}
                </Text>
                <If when={memory().lastDream?.report}>
                  {(report) => (
                    <View class="mt-1 border-l-2 border-border pl-3">
                      <MarkdownView testID="conv-memory-report" markdown={report()} selectable class="text-sm" />
                    </View>
                  )}
                </If>
              </>
            )}
          </If>
        </Card>
        <View class="px-1 flex-row">
          <Button testID="conv-memory-dreaming-settings" variant="link" size="sm" onPress={props.onDreamingSettings}>
            {t("dreaming.models")}
          </Button>
        </View>
      </SheetSection>
    </View>
  );
}

/** The memory tab's name in the strip: 一直记得, 笔记, or the note's own name. */
export function memoryTabTitle(view: MemoryTabView | null): string {
  if (view === null || view.kind === "resident") return t("memory.alwaysRemembered");
  return view.kind === "notes" ? t("memory.notes") : noteTitle(view.name);
}

/** Opens `MEMORY.md` in the system's editor, the tab's 编辑, and says so when it cannot. */
function EditElsewhere(props: { botId: string }) {
  const failure = signal<unknown>(null);
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  return (
    <View class="items-end gap-1">
      <Button
        testID="memory-tab-edit"
        variant="outline"
        size="sm"
        onPress={() => {
          failure.set(null);
          void editBotMemoryElsewhere(props.botId).catch((error: unknown) => {
            if (mounted) failure.set(error);
          });
        }}
      >
        {t("memory.edit")}
      </Button>
      <If when={failure()}>
        {(error) => (
          <View role="alert" testID="memory-tab-edit-error">
            <Text class="text-xs text-destructive">{t("memory.openFailed", { error: bridgeErrorText(error()) })}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** A heading in the reading face with one muted line under it, and an action at the right. */
function TabHeader(props: { title: string; line?: string; action?: unknown }) {
  return (
    <View class="flex-row items-start gap-3">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text role="header" accessibilityLevel={1} class={`${SERIF} text-lg font-semibold text-foreground`}>{props.title}</Text>
        <If when={props.line}>{(line) => <Text class="text-xs text-muted-foreground">{line()}</Text>}</If>
      </View>
      {props.action as never}
    </View>
  );
}

/**
 * The right panel's memory tab (owner 2026-12-08, board P-EditBotMemory): a Bot's 一直记得 (`MEMORY.md`) rendered, its
 * notes as a list, or one note, read in the app instead of an outside editor. 编辑 still hands `MEMORY.md` to the
 * system's editor: the Bot owns the file, and the app does not write it.
 */
export function BotMemoryTab(props: { bot: BotView; view: MemoryTabView }) {
  const read = () => memoryRead(props.bot.id);
  const memory = () => {
    const current = read();
    return current.state === "ready" ? current.memory : undefined;
  };
  const failure = () => {
    const current = read();
    return current.state === "failed" ? current.message : null;
  };
  const note = () => {
    const value = botMemoryNote();
    const view = props.view;
    return value !== undefined && value.botId === props.bot.id && view.kind === "note" && value.memory.note?.name === view.name
      ? value.memory.note
      : undefined;
  };
  return (
    <Scroll testID="memory-tab" class="flex-1" contentClass="p-5 gap-4">
      <If when={props.view.kind === "note" ? null : failure()}>
        {(message) => (
          <View role="alert" testID="memory-tab-error" class="flex-row items-center gap-3">
            <Text class="text-sm text-destructive flex-1">{t("memory.error", { error: message() })}</Text>
            <Button testID="memory-tab-retry" variant="outline" size="sm" onPress={reloadBotMemory}>
              {t("common.retry")}
            </Button>
          </View>
        )}
      </If>
      <If when={props.view.kind !== "note" && read().state === "loading"}>
        <Spinner label={t("memory.loading")} />
      </If>
      <If when={props.view.kind === "resident"}>
        <If when={memory()}>
          {(current) => (
            <If when={current().resident} else={<Text class="text-sm text-muted-foreground">{t("memory.summaryNone")}</Text>}>
              {(resident) => (
                <View class="gap-4">
                  <TabHeader
                    title={t("memory.tabTitle", { bot: props.bot.name })}
                    line={tCount("memory.tabLine", resident().text === null ? 0 : rememberedCount(resident().text!), { at: formatDate(resident().modifiedAt) })}
                    action={<EditElsewhere botId={props.bot.id} />}
                  />
                  <If when={resident().overLimit}>
                    <View role="alert" testID="memory-tab-full"><Text class="text-xs text-destructive">{t("memory.full")}</Text></View>
                  </If>
                  <If when={resident().text} else={<Text testID="memory-tab-long" class="text-sm text-muted-foreground">{t("memory.summaryLong")}</Text>}>
                    {(text) => <MarkdownView testID="memory-tab-text" markdown={text()} selectable class="text-sm" />}
                  </If>
                </View>
              )}
            </If>
          )}
        </If>
      </If>
      <If when={props.view.kind === "notes"}>
        <If
          when={memory()?.notes}
          else={<If when={memory()}><Text testID="memory-tab-notes-unavailable" class="text-sm text-muted-foreground">{t("memory.notesUnavailable")}</Text></If>}
        >
          {(notes) => (
            <View class="gap-3">
              <TabHeader title={t("memory.notesTitle", { bot: props.bot.name })} line={tCount("memory.notesCount", notes().count)} />
              <View role="list" class="gap-0.5">
                <Each of={notes().files} key={(file) => file.name}>
                  {(file) => (
                    <View
                      testID={`memory-note-${file().name}`}
                      role="button"
                      accessible
                      focusable
                      accessibilityLabel={noteTitle(file().name)}
                      onPress={() => openMemoryTab({ kind: "note", name: file().name })}
                      class="flex-row items-center gap-3 rounded-md px-2.5 py-2 hover:bg-accent"
                    >
                      <Icon name="file-text" class="text-muted-foreground" />
                      <Text class="min-w-0 flex-1 text-sm text-foreground line-clamp-1">{noteTitle(file().name)}</Text>
                      <Text class="text-xs text-muted-foreground">{formatDate(file().modifiedAt)}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
          )}
        </If>
      </If>
      <If when={props.view.kind === "note"}>
        <View class="gap-4">
          <View class="flex-row">
            <Button testID="memory-tab-back" variant="ghost" size="sm" class="-ml-2" onPress={() => openMemoryTab({ kind: "notes" })}>
              <Icon name="chevron-left" />
              {t("memory.allNotes")}
            </Button>
          </View>
          <If when={botMemoryNote.error()}>
            {(error) => (
              <View role="alert" testID="memory-tab-note-error">
                <Text class="text-sm text-destructive">{t("memory.error", { error: bridgeErrorText(error()) })}</Text>
              </View>
            )}
          </If>
          <If when={note()} else={<If when={botMemoryNote.error() === undefined}><Spinner label={t("memory.loading")} /></If>}>
            {(current) => (
              <If when={current().text} else={<Text class="text-sm text-muted-foreground">{t("memory.summaryLong")}</Text>}>
                {(text) => <MarkdownView testID="memory-tab-note-text" markdown={text()} selectable class="text-sm" />}
              </If>
            )}
          </If>
        </View>
      </If>
    </Scroll>
  );
}

/**
 * The Threads tab's memory line (DESIGN.md §23): shown only while the Bot's memory is full, since its tasks then fail
 * before they start, with 查看 to open it.
 */
export function MemoryOverLimitAlert(props: { botId: string }) {
  const over = () => {
    const current = memoryRead(props.botId);
    return current.state === "ready" && current.memory.resident?.overLimit === true;
  };
  return (
    <If when={over()}>
      <View testID="threads-memory-over-limit" role="alert" class="flex-row flex-wrap items-center gap-1">
        <Text class="text-xs text-destructive">{t("memory.full")}</Text>
        <Button testID="threads-memory-view" variant="link" size="xs" onPress={() => openMemoryTab({ kind: "resident" })}>
          {t("memory.view")}
        </Button>
      </View>
    </If>
  );
}
