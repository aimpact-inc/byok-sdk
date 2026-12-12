import { cleanup, effect, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import type { ArtifactItem, BotLibrary, LibraryThread, ThreadView } from "../../../../src/host/conversation/view.ts";
import { formatNumber, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  botLibrary,
  claimArtifactFocus,
  driveSavedFor,
  openArtifact,
  openPage,
  pageNotice,
  overviewLibraries,
  showInspectorTab,
  type ArtifactPlace,
  type DetailItem,
} from "../../store.ts";
import { reportCard } from "../conversation/genui/reports.ts";
import { panelTabs, type PanelTab } from "../conversation/genui/surface.ts";
import { widgetKind, widgetTitle } from "../conversation/genui/WidgetCard.tsx";
import { versionLabel } from "../conversation/pages/model.ts";
import { threadBotName, threadName } from "./copy.ts";
import { Button, Card, Icon, Input, Spinner, cn, focusRing, motion, type IconName } from "../../ui/index.ts";

/**
 * What a tile shows of an artifact and where it opens: a widget or a report in the detail panel's tab, a web page in
 * the default browser (ADR-0070 D5).
 */
export interface Tile {
  readonly title: string;
  readonly kind: string;
  readonly icon: IconName;
  readonly opens: { readonly in: "panel"; readonly tab: PanelTab } | { readonly in: "browser" };
  /** A report the Host placed without an envelope cannot be opened (ADR-056 D5). */
  readonly disabled: boolean;
}

export function artifactTile(item: ArtifactItem): Tile {
  if (item.kind === "page") {
    return { title: item.title, kind: `${t("page.kind")} · ${versionLabel(item.version)}`, icon: "globe", opens: { in: "browser" }, disabled: false };
  }
  if (item.kind === "report") {
    const card = reportCard(item);
    return { title: card.title, kind: t("artifacts.report"), icon: "file-text", opens: { in: "panel", tab: "report" }, disabled: card.state === "unavailable" };
  }
  return { title: widgetTitle(item), kind: widgetKind(item), icon: "layout-dashboard", opens: { in: "panel", tab: panelTabs(item)[0]! }, disabled: false };
}

/** A document's name, as its tile and its right-panel tab say it. */
export const artifactTitle = (item: ArtifactItem): string => artifactTile(item).title;

/** Opens an artifact where it opens: its detail panel, or the default browser for a web page's newest version. */
export function pressArtifact(target: { botId: string; threadId: string; item: ArtifactItem }, place: ArtifactPlace): void {
  const tile = artifactTile(target.item);
  if (tile.disabled) return;
  if (target.item.kind === "page") {
    openPage(target.item.key, { botId: target.botId, pageId: target.item.pageId });
    return;
  }
  if (tile.opens.in === "panel") openArtifact({ botId: target.botId, threadId: target.threadId, key: target.item.key, tab: tile.opens.tab }, place);
}

/**
 * One artifact (DESIGN.md §29): a pressable tile of fixed size with the kind glyph, the title on up to two lines and the
 * kind. Pressing it opens the artifact's detail panel; the tile takes the focus back when that panel closes.
 */
function ArtifactTile(props: { item: ArtifactItem; botId: string; threadId: string; place: ArtifactPlace }) {
  const tile = () => artifactTile(props.item);
  let node: ViewRef | undefined;
  cleanup(() => {
    node = undefined;
  });
  const view = (
    <View
      testID={`artifact-${props.place}-${props.item.key}`}
      accessible
      role="button"
      focusable={!tile().disabled}
      accessibilityLabel={t("artifacts.open", { kind: tile().kind, title: tile().title })}
      accessibilityState={{ disabled: tile().disabled }}
      ref={(next) => {
        node = next;
      }}
      onPress={() => pressArtifact({ botId: props.botId, threadId: props.threadId, item: props.item }, props.place)}
      class={cn("w-32 shrink-0 active:opacity-80", motion.color, focusRing, tile().disabled && "opacity-60")}
    >
      <Card size="xs" class="h-20 gap-1 hover:bg-accent">
        <Icon name={tile().icon} class="text-muted-foreground" />
        <Text class="text-sm font-medium text-foreground line-clamp-2">
          {tile().title}
        </Text>
        <Text class="text-xs text-muted-foreground truncate">{tile().kind}</Text>
      </Card>
    </View>
  );
  effect(() => {
    if (claimArtifactFocus(props.place, props.item.key)) untracked(() => node?.focus());
  });
  return view;
}

function SectionHeader(props: { text: string }) {
  return (
    <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-muted-foreground">
      {props.text}
    </Text>
  );
}

/**
 * The Threads tab's carousel (DESIGN.md §29): the shown thread's artifacts, newest first, in one row that scrolls
 * sideways, then View all (the Library tab). The Host lists their keys; the items are the thread's own. Not drawn
 * while the thread has none.
 */
export function ArtifactCarousel(props: { thread: ThreadView }) {
  const items = () =>
    props.thread.artifacts.flatMap((key) => {
      const item = props.thread.items.find((candidate): candidate is DetailItem | Extract<typeof candidate, { kind: "page" }> =>
        (candidate.kind === "widget" || candidate.kind === "report" || candidate.kind === "page") && candidate.key === key);
      return item === undefined ? [] : [item];
    });
  return (
    <If when={items().length > 0}>
      <View testID="artifact-carousel" role="region" accessibilityLabel={t("artifacts.carousel")} class="gap-2">
        <SectionHeader text={t("artifacts.title", { count: formatNumber(items().length) })} />
        <Scroll horizontal>
          <View class="flex-row gap-2">
            <Each of={items()} key={(item) => item.key}>
              {(item) => <ArtifactTile item={item()} botId={props.thread.botId} threadId={props.thread.threadId} place="carousel" />}
            </Each>
            <View
              testID="artifact-carousel-all"
              accessible
              role="button"
              focusable
              accessibilityLabel={t("artifacts.viewAll")}
              onPress={() => showInspectorTab("library")}
              class={cn("w-32 shrink-0 active:opacity-80", motion.color, focusRing)}
            >
              <Card size="xs" class="h-20 items-center justify-center hover:bg-accent">
                <Text class="text-sm text-muted-foreground">{t("artifacts.viewAll")}</Text>
              </Card>
            </View>
          </View>
        </Scroll>
      </View>
    </If>
  );
}

/** One thread of a Library, with the Bot it belongs to (the overview's Library lists every Bot's). */
export interface LibraryEntry extends LibraryThread {
  readonly botId: string;
}

export type LibraryRead =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly threads: readonly LibraryEntry[] };

const entries = (library: BotLibrary): LibraryEntry[] => library.threads.map((thread) => ({ ...thread, botId: library.botId }));

/** The store's `bot.library` read as seen by `botId`: another Bot's last value still loads for this one. */
export function botLibraryRead(botId: string): LibraryRead {
  const value = botLibrary();
  const ready: LibraryRead | undefined = value !== undefined && value.botId === botId ? { state: "ready", threads: entries(value.library) } : undefined;
  if (botLibrary.loading()) return ready ?? { state: "loading" };
  const error = botLibrary.error();
  if (error !== undefined) return { state: "failed", message: bridgeErrorText(error) };
  return ready ?? { state: "loading" };
}

/**
 * The overview's Library (DESIGN.md §23): every listed Bot's threads with artifacts, or one Bot's while the panel's Bot
 * chip picks it, in the rail's Bot order.
 */
export function overviewLibraryRead(botId: string | null): LibraryRead {
  const value = overviewLibraries();
  if (value === undefined) {
    const error = overviewLibraries.error();
    return error === undefined ? { state: "loading" } : { state: "failed", message: bridgeErrorText(error) };
  }
  const threads = value.filter((library) => botId === null || library.botId === botId).flatMap(entries);
  return { state: "ready", threads };
}

/** The Library's filter chips: every artifact, or only reports, widgets or web pages. */
type LibraryFilter = "all" | "report" | "widget" | "page";
const LIBRARY_FILTERS: readonly LibraryFilter[] = ["all", "report", "widget", "page"];

/**
 * The Library tab's artifacts (DESIGN.md §29), as the Grok app's Library: a search field, All / Reports / Widgets chips, then the
 * Bot's artifacts by thread (the thread with the newest first, each thread's newest first), one row each in a card.
 * The search matches an artifact's title or kind and its thread's name. Pressing an artifact of another thread opens
 * that thread, then the artifact.
 */
export function LibrarySection(props: {
  read: () => LibraryRead;
  /** The overview's Library names each thread's Bot; a Bot's own does not. */
  withBot: boolean;
  onRetry: () => void;
}) {
  const read = () => props.read();
  const query = signal("");
  const filter = signal<LibraryFilter>("all");
  const shown = (threads: readonly LibraryEntry[]) => {
    const words = query().trim().toLocaleLowerCase();
    return threads.flatMap((thread) => {
      const name = threadHeading(thread, props.withBot).toLocaleLowerCase();
      const artifacts = thread.artifacts.filter((item) => {
        if (filter() !== "all" && item.kind !== filter()) return false;
        if (words === "" || name.includes(words)) return true;
        const tile = artifactTile(item);
        return tile.title.toLocaleLowerCase().includes(words) || tile.kind.toLocaleLowerCase().includes(words);
      });
      return artifacts.length === 0 ? [] : [{ ...thread, artifacts }];
    });
  };
  return (
    <View testID="inspector-library" class="gap-3">
      <Input
        testID="inspector-library-search"
        size="sm"
        placeholder={t("artifacts.search")}
        accessibilityLabel={t("artifacts.search")}
        value={query()}
        onChange={(event) => query.set(event.value)}
      />
      <View role="group" accessibilityLabel={t("artifacts.filter")} class="flex-row items-center gap-1.5">
        <Each of={LIBRARY_FILTERS} key={(value) => value}>
          {(value) => (
            <Button
              testID={`inspector-library-filter-${value()}`}
              size="xs"
              variant={filter() === value() ? "default" : "secondary"}
              selected={filter() === value()}
              onPress={() => filter.set(value())}
              class={cn("rounded-full px-3", filter() === value() && "selected:bg-primary")}
            >
              {t(`artifacts.filter.${value()}`)}
            </Button>
          )}
        </Each>
      </View>
      <If when={read().state === "loading"}>
        <Spinner label={t("artifacts.loading")} />
      </If>
      <If when={read().state === "failed" ? (read() as Extract<LibraryRead, { state: "failed" }>) : null}>
        {(failed) => (
          <View class="gap-1.5 items-start">
            <Text class="text-xs text-muted-foreground">{failed().message}</Text>
            <Button testID="inspector-library-retry" variant="outline" size="sm" onPress={props.onRetry}>
              {t("common.retry")}
            </Button>
          </View>
        )}
      </If>
      <If when={read().state === "ready" ? (read() as Extract<LibraryRead, { state: "ready" }>).threads : null}>
        {(threads) => (
          <If
            when={threads().length > 0}
            else={<Text testID="inspector-library-empty" class="text-xs text-muted-foreground">{t("artifacts.libraryEmpty")}</Text>}
          >
            <If
              when={shown(threads()).length > 0}
              else={<Text testID="inspector-library-no-match" class="text-xs text-muted-foreground">{t("artifacts.noMatch")}</Text>}
            >
              <View class="gap-3">
                <Each of={shown(threads())} key={(thread) => `${thread.botId}:${thread.threadId}`}>
                  {(thread) => (
                    <View testID={`library-thread-${thread().threadId}`} class="gap-1.5">
                      <Text role="header" accessibilityLevel={4} class="px-1 text-xs font-medium text-muted-foreground truncate">
                        {threadHeading(thread(), props.withBot)}
                      </Text>
                      <Card size="xs" class="p-1 gap-0">
                        <Each of={thread().artifacts} key={(item) => item.key}>
                          {(item) => <LibraryRow item={item()} botId={thread().botId} threadId={thread().threadId} />}
                        </Each>
                      </Card>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </If>
        )}
      </If>
    </View>
  );
}

/** A Library thread's heading: its name, after its Bot's on the overview. */
const threadHeading = (thread: LibraryEntry, withBot: boolean): string =>
  withBot ? `${threadBotName(thread.botId)} · ${threadName(thread)}` : threadName(thread);

/**
 * One artifact of the Library (DESIGN.md §29): a pressable row with the kind glyph, the title and the kind. Pressing it
 * opens the artifact's detail panel; the row takes the focus back when that panel closes.
 */
function LibraryRow(props: { item: ArtifactItem; botId: string; threadId: string }) {
  const tile = () => artifactTile(props.item);
  /** Why the page's last open failed (ADR-0070 D5), in place of its kind until the next try. */
  const notice = () => (props.item.kind === "page" ? pageNotice(props.item.key) : undefined);
  let node: ViewRef | undefined;
  cleanup(() => {
    node = undefined;
  });
  const view = (
    <View
      testID={`artifact-library-${props.item.key}`}
      accessible
      role="button"
      focusable={!tile().disabled}
      accessibilityLabel={t("artifacts.open", { kind: tile().kind, title: tile().title })}
      accessibilityState={{ disabled: tile().disabled }}
      ref={(next) => {
        node = next;
      }}
      onPress={() => pressArtifact({ botId: props.botId, threadId: props.threadId, item: props.item }, "library")}
      class={cn("min-h-9 flex-row items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent active:bg-accent", motion.color, focusRing, tile().disabled && "opacity-60")}
    >
      <Icon name={tile().icon} class="text-muted-foreground" />
      <Text class="min-w-0 flex-1 text-sm text-foreground truncate">{tile().title}</Text>
      <If when={driveSavedFor(props.botId, props.item.key) !== undefined}>
        <Icon name="cloud-check" class="size-3.5 text-muted-foreground" accessibilityLabel={t("drive.inDrive")} />
      </If>
      <Text class={cn("shrink-0 text-xs", notice() === undefined ? "text-muted-foreground" : "text-destructive")}>{notice() ?? tile().kind}</Text>
    </View>
  );
  effect(() => {
    if (claimArtifactFocus("library", props.item.key)) untracked(() => node?.focus());
  });
  return view;
}
