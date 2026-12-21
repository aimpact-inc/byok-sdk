import { cleanup, computed, effect, type JSX, resource, signal, Text, untracked, View } from "nsh";
import type {
  CatalogCategory, CatalogEntryView, CatalogInstallPlan, CatalogInstallProgress, CatalogMissing, ToolsCatalogView,
} from "../../../../src/bridge/domains/tools.ts";
import type { AddToolAddress } from "./AddToolDialog.tsx";
import type { ReviewTool } from "./ToolConnectionDialog.tsx";
import { formatNumber, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { addCatalogTool, cancelCatalogInstall, installCatalogTool, readToolsCatalog } from "../../store.ts";
import {
  Button, Icon, type IconName, InputGroup, InputGroupAddon, InputGroupInput, Popover, Progress, Separator, Spinner, Tooltip,
} from "../../ui/index.ts";

/** How often a row that is installing reads its progress again. */
const INSTALL_POLL_MS = 1000;

/** How long an entry counts as new on the 新上架 shelf. */
export const NEW_FOR_DAYS = 30;

const CATEGORY_ICON: Readonly<Record<CatalogCategory, IconName>> = {
  docs: "file-text",
  data: "layout-grid",
  design: "palette",
  web: "globe",
  finance: "activity",
  writing: "pencil",
  calendar: "mail",
  chat: "message-square",
  code: "hash",
};
const CATEGORY_ORDER: readonly CatalogCategory[] = ["docs", "data", "design", "web", "finance", "writing", "calendar", "chat", "code"];

const title = (entry: CatalogEntryView) => t(`tools.catalog.item.${entry.id}.title`);
const description = (entry: CatalogEntryView) => t(`tools.catalog.item.${entry.id}.description`);
const publisher = (entry: CatalogEntryView) => t(`tools.catalog.publisher.${entry.publisher}`);

/** What a row still needs, in words: "LibreOffice、Python 组件 pypdf". */
function missingText(missing: readonly CatalogMissing[]): string {
  return missing
    .map((item) => (item.kind === "program" ? t(`tools.catalog.program.${item.name}`) : t("tools.catalog.pythonPackage", { name: item.name })))
    .join(t("tools.import.separator"));
}

/** About how big a download is, in plain megabytes: "约 390 MB". */
export function sizeText(bytes: number): string {
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024) / 10) * 10);
  return t("tools.install.size", { mb: formatNumber(mb) });
}

const totalBytes = (plan: CatalogInstallPlan) => plan.items.reduce((sum, item) => sum + item.bytes, 0);

/** An install the Host is working on: queued, downloading or installing. A failed one is not running. */
export const installRunning = (entry: CatalogEntryView) => entry.progress !== undefined && entry.progress.state !== "failed";

/** What the bar under a row says while the Host installs for it: which item, how far, and the add at the end. */
export function progressText(progress: CatalogInstallProgress): string {
  if (progress.state === "queued" || progress.steps === 0) return t("tools.install.queued");
  if (progress.kind === undefined) return t("tools.install.adding");
  const name = t(`tools.install.kindShort.${progress.kind}`);
  const step = { step: formatNumber(progress.step), steps: formatNumber(progress.steps) };
  return progress.state === "downloading" ? t("tools.install.downloading", { name, ...step }) : t("tools.install.installing", { name, ...step });
}

/** The popover behind "要装什么": each item in plain words with its size, and where they come from. */
function InstallDetails(props: { entry: CatalogEntryView; plan: CatalogInstallPlan; busy: boolean; onInstall: () => void }) {
  const open = signal(false);
  const id = () => props.entry.id;
  return (
    <Popover
      testID={`tools-catalog-${id()}-details`}
      open={open()}
      onOpenChange={(next) => open.set(next)}
      placement="bottom"
      align="start"
      class="w-80 gap-3"
      trigger={
        <Button testID={`tools-catalog-${id()}-what`} variant="link" size="xs" class="h-auto px-0">
          {t("tools.install.what")}
        </Button>
      }
    >
      <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">
        {t("tools.install.detailsTitle", { name: title(props.entry) })}
      </Text>
      <Each of={props.plan.items} key={(item) => item.kind}>
        {(item) => (
          <View testID={`tools-catalog-${id()}-item-${item().kind}`} class="flex-row items-start gap-3">
            <Text class="min-w-0 flex-1 text-sm text-foreground">{t(`tools.install.kind.${item().kind}`)}</Text>
            <Text class="text-xs tabular-nums text-muted-foreground">{sizeText(item().bytes)}</Text>
          </View>
        )}
      </Each>
      <Separator />
      <View class="flex-row justify-end gap-2">
        <Button variant="outline" size="sm" onPress={() => open.set(false)}>{t("common.close")}</Button>
        <Button
          testID={`tools-catalog-${id()}-details-install`}
          size="sm"
          disabled={props.busy}
          onPress={() => {
            open.set(false);
            props.onInstall();
          }}
        >
          {t("tools.install.button")}
        </Button>
      </View>
    </Popover>
  );
}

/** What a row the Host can install for still needs: how many things and how big, with the details behind a link. */
function InstallNeeds(props: { entry: CatalogEntryView; plan: CatalogInstallPlan; busy: boolean; onInstall: () => void }) {
  return (
    <View testID={`tools-catalog-${props.entry.id}-needs`} class="flex-row flex-wrap items-center gap-x-1">
      <Text class="min-w-0 shrink text-xs text-muted-foreground">
        {t("tools.install.needs", { count: formatNumber(props.plan.items.length), size: sizeText(totalBytes(props.plan)) })}
      </Text>
      <Text class="text-xs text-muted-foreground">·</Text>
      <InstallDetails entry={props.entry} plan={props.plan} busy={props.busy} onInstall={props.onInstall} />
    </View>
  );
}

/** A running install's bar: which item, how far, then the add at the end. Shown until the job ends, whatever the status. */
function InstallProgress(props: { entry: CatalogEntryView; progress: CatalogInstallProgress }) {
  const percent = () => (props.progress.state === "downloading" && props.progress.fraction !== undefined
    ? Math.round(props.progress.fraction * 100) : undefined);
  return (
    <Progress
      testID={`tools-catalog-${props.entry.id}-progress`}
      size="sm"
      value={percent()}
      label={progressText(props.progress)}
      valueText={percent() === undefined ? "" : t("tools.install.percent", { value: formatNumber(percent()!) })}
      accessibilityLabel={t("tools.install.progressNamed", { name: title(props.entry) })}
      class="mt-1"
    />
  );
}

/** An entry the catalog took in within {@link NEW_FOR_DAYS} days of `now`. */
export function isNew(entry: CatalogEntryView, now: number): boolean {
  const added = Date.parse(`${entry.addedOn}T00:00:00Z`);
  return Number.isFinite(added) && now - added <= NEW_FOR_DAYS * 86_400_000;
}

/** The entry's category as an icon tile beside its name, in the same quiet frame as a connector's mark. */
function CategoryTile(props: { category: CatalogCategory }) {
  return (
    <View accessibilityElementsHidden class="size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
      <Icon name={CATEGORY_ICON[props.category]} class="size-5 text-foreground" />
    </View>
  );
}

function EntryRow(props: {
  entry: CatalogEntryView;
  busy: boolean;
  adding: boolean;
  error: string | null;
  justAdded: boolean;
  onAdd: () => void;
  onReview: ReviewTool;
  onAddAddress: AddToolAddress;
  onInstall: () => void;
  onCancel: () => void;
}) {
  const id = () => props.entry.id;
  const plan = () => (props.entry.status === "needs_program" && props.entry.install?.supported === true ? props.entry.install : undefined);
  const running = () => (installRunning(props.entry) ? props.entry.progress : undefined);
  const failed = () => (props.entry.progress?.state === "failed" && props.entry.progress.error !== "cancelled" ? props.entry.progress.error : undefined);
  return (
    <View testID={`tools-catalog-${id()}`} class="min-w-0 flex-row gap-3">
      <View class="pt-3"><CategoryTile category={props.entry.category} /></View>
      {/* The hairline runs under the text, not the tile, so the shelf reads as one list. */}
      <View class="min-w-0 flex-1 gap-1.5 border-b border-border py-3">
        <View class="flex-row items-center gap-3">
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text role="header" accessibilityLevel={3} class="min-w-0 shrink text-sm font-medium text-foreground line-clamp-1">
                {title(props.entry)}
              </Text>
              <If when={props.entry.verified}>
                <Icon name="badge-check" class="size-3.5 text-muted-foreground" accessibilityLabel={t("tools.catalog.verified")} />
              </If>
            </View>
            <Text class="text-sm text-muted-foreground line-clamp-1">{description(props.entry)}</Text>
            <Text class="text-xs text-muted-foreground">{publisher(props.entry)}</Text>
          </View>
          <If
            when={!running()}
            else={
              <Button testID={`tools-catalog-${id()}-cancel`} variant="ghost" size="sm" onPress={props.onCancel}>
                {t("common.cancel")}
              </Button>
            }
          >
            <If
              when={props.entry.status === "added"}
              else={props.entry.kind === "mcp" ? (
                <If when={props.entry.address} else={<If
                  when={props.entry.connection}
                  else={
                    <Text class="text-xs text-muted-foreground">
                      {t(props.entry.connectionChanged ? "tools.connect.replace" : "tools.connect.unavailable")}
                    </Text>
                  }
                >
                  {(connection) => (
                    <Button
                      testID={`tools-catalog-${id()}-connect`}
                      variant="outline"
                      size="sm"
                      disabled={props.busy}
                      accessibilityLabel={t("tools.connect.title", { name: title(props.entry) })}
                      onPress={() => props.onReview(title(props.entry), connection())}
                    >
                      {t("tools.connect.button")}
                    </Button>
                  )}
                </If>}>
                  {(address) => (
                    <Button
                      testID={`tools-catalog-${id()}-connect`}
                      variant="outline"
                      size="sm"
                      disabled={props.busy}
                      accessibilityLabel={t("tools.connect.title", { name: title(props.entry) })}
                      onPress={() => props.onAddAddress(title(props.entry), address())}
                    >
                      {t("tools.connect.button")}
                    </Button>
                  )}
                </If>
              ) : props.entry.status === "needs_program" ? (
                <If when={plan() !== undefined}>
                  <Button
                    testID={`tools-catalog-${id()}-install`}
                    variant="outline"
                    size="sm"
                    disabled={props.busy}
                    accessibilityLabel={t("tools.install.buttonNamed", { name: title(props.entry) })}
                    onPress={props.onInstall}
                  >
                    {failed() === undefined ? t("tools.install.button") : t("common.retry")}
                  </Button>
                </If>
              ) : (
                <Tooltip content={t("tools.catalog.add")}>
                  <Button
                    testID={`tools-catalog-${id()}-add`}
                    variant="ghost"
                    size="icon-sm"
                    disabled={props.busy}
                    loading={props.adding}
                    accessibilityLabel={t("tools.catalog.addNamed", { name: title(props.entry) })}
                    onPress={props.onAdd}
                  >
                    <Icon name="plus" />
                  </Button>
                </Tooltip>
              )}
            >
              <View testID={`tools-catalog-${id()}-added`} class="flex-row items-center gap-1">
                <Icon name="check" class="size-3.5 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground">{t("tools.catalog.added")}</Text>
              </View>
            </If>
          </If>
        </View>
        <If when={running()}>
          {(progress) => <InstallProgress entry={props.entry} progress={progress()} />}
        </If>
        <If when={props.entry.status === "needs_program" && running() === undefined}>
          <If
            when={plan()}
            else={
              <View testID={`tools-catalog-${id()}-needs`} class="gap-0.5">
                <Text class="text-xs text-muted-foreground">{t("tools.catalog.needs", { items: missingText(props.entry.missing) })}</Text>
                <If when={props.entry.install !== undefined}>
                  <Text class="text-xs text-muted-foreground">{t("tools.install.unsupported")}</Text>
                </If>
              </View>
            }
          >
            {(supported) => <InstallNeeds entry={props.entry} plan={supported()} busy={props.busy} onInstall={props.onInstall} />}
          </If>
        </If>
        <If when={failed()}>
          {(code) => (
            <View role="alert" testID={`tools-catalog-${id()}-install-error`}>
              <Text class="text-xs text-destructive">{t(`tools.install.error.${code()}`)}</Text>
            </View>
          )}
        </If>
        <If when={props.justAdded}>
          <View testID={`tools-catalog-${id()}-installed`} accessibilityLiveRegion="polite">
            <Text class="text-xs text-success">{t("tools.install.done")}</Text>
          </View>
        </If>
        <If when={props.error}>
          {(error) => (
            <View role="alert" testID={`tools-catalog-${id()}-error`}>
              <Text class="text-xs text-destructive">{error()}</Text>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

/** A row is at least this wide (#2994); a shelf holds two side by side when they fit. */
const MIN_ROW_WIDTH = 320;
const MAX_COLUMNS = 2;
const COLUMN_GAP = 32;

/** How many columns of rows a shelf `width` points wide holds: 1, or 2 once each is {@link MIN_ROW_WIDTH} wide. */
export function shelfColumns(width: number): number {
  return Math.min(MAX_COLUMNS, Math.max(1, Math.floor((width + COLUMN_GAP) / (MIN_ROW_WIDTH + COLUMN_GAP))));
}

function Shelf(props: { testID: string; title: string; note?: string; children: JSX.Element }) {
  const width = signal(0);
  return (
    <View testID={props.testID} class="gap-1">
      <View class="flex-row items-baseline gap-2">
        <Text role="header" accessibilityLevel={2} class="text-base font-semibold text-foreground">{props.title}</Text>
        <If when={props.note}>{(note) => <Text class="text-xs text-muted-foreground">{note()}</Text>}</If>
      </View>
      <View
        testID={`${props.testID}-grid`}
        class="grid gap-x-8"
        style={{ gridTemplateColumns: `repeat(${shelfColumns(width())}, minmax(0, 1fr))` }}
        onLayout={(event) => width.set(event.bounds.size.width)}
      >
        {props.children}
      </View>
    </View>
  );
}

/** Why an add did not happen, in words: the catalog's own refusals, then the skill library's. */
function refusalText(code: string, message: string): string {
  if (code === "catalog_download_failed" || code === "catalog_content_mismatch" || code === "catalog_needs_program" || code === "tool_already_added") {
    return t(`tools.catalog.refusal.${code}`);
  }
  return t("tools.catalog.refusal.other", { reason: message });
}

/**
 * Settings › Tools: the catalog this repository maintains (#2896, board P-Tools; owner 2026-12-08: our own catalog, no
 * made-up user counts). A search over titles, descriptions and publishers, and category chips for the categories the
 * catalog has. With neither it shows the 精选 shelf and the 新上架 shelf (entries from the last {@link NEW_FOR_DAYS} days
 * that are not featured); a search or a chip shows one shelf of what matches. Add downloads the entry,
 * checks it against the catalog and adds it to the skill library; a Bot then turns it on in its own settings. The owner
 * passes the library's revision, so a change made in the library below reads the catalog again.
 */
export function ToolsCatalog(props: {
  libraryRevision?: string; onAdded?: () => void; now?: () => number; onReview: ReviewTool; onAddAddress: AddToolAddress; toolRevision: number;
}) {
  // Read once the skill library is read, and again whenever it changes (a remove or a locate on this page), so Added
  // follows the library.
  // While the Host installs for a row, the catalog is read again every second so its progress moves.
  const poll = signal(0);
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const watch = (on: boolean) => {
    if (on && pollTimer === undefined) pollTimer = setInterval(() => poll.update((n) => n + 1), INSTALL_POLL_MS);
    if (!on && pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };
  const catalog = resource(
    () => (props.libraryRevision === undefined ? false : { revision: props.libraryRevision, tick: poll(), tools: props.toolRevision }),
    async () => await readToolsCatalog(),
  );
  // Rows whose install finished here and added the skill: they say so until the page closes.
  const justAdded = signal<ReadonlySet<string>>(new Set());
  let installing = new Set<string>();
  const category = signal<CatalogCategory | null>(null);
  const query = signal("");
  const adding = signal<string | null>(null);
  const errors = signal<Readonly<Record<string, string>>>({});
  let mounted = true;
  cleanup(() => {
    mounted = false;
    watch(false);
  });

  const entries = (): readonly CatalogEntryView[] => (catalog() as ToolsCatalogView | null | undefined)?.entries ?? [];
  // Follow installs: watch while any runs, and when one ends with the skill added, say so and reread the library.
  effect(() => {
    const list = entries();
    const running = new Set(list.filter(installRunning).map((entry) => entry.id));
    const finished = list.filter((entry) => installing.has(entry.id) && !running.has(entry.id) && entry.status === "added");
    installing = running;
    watch(running.size > 0);
    if (finished.length > 0) {
      justAdded.update((current) => new Set([...current, ...finished.map((entry) => entry.id)]));
      untracked(() => props.onAdded?.());
    }
  });
  const categories = computed(() => CATEGORY_ORDER.filter((value) => entries().some((entry) => entry.category === value)));
  const matches = computed(() => {
    const words = query().trim().toLocaleLowerCase();
    return entries().filter((entry) => {
      if (category() !== null && entry.category !== category()) return false;
      if (words === "") return true;
      return [title(entry), description(entry), publisher(entry)].some((text) => text.toLocaleLowerCase().includes(words));
    });
  });
  const browsing = () => category() === null && query().trim() === "";
  const now = () => props.now?.() ?? Date.now();
  const featured = () => entries().filter((entry) => entry.featured);
  const fresh = () => entries().filter((entry) => !entry.featured && isNew(entry, now()));

  const add = async (entry: CatalogEntryView) => {
    if (adding() !== null) return;
    adding.set(entry.id);
    errors.update(({ [entry.id]: _dropped, ...rest }) => rest);
    try {
      const result = await addCatalogTool(entry.id);
      if (!mounted) return;
      catalog.mutate({ entries: result.entries });
      if (result.ok) props.onAdded?.();
      else errors.update((current) => ({ ...current, [entry.id]: refusalText(result.code, result.message) }));
    } catch (error) {
      if (mounted) errors.update((current) => ({ ...current, [entry.id]: bridgeErrorText(error) }));
    } finally {
      if (mounted) adding.set(null);
    }
  };

  const install = async (entry: CatalogEntryView) => {
    errors.update(({ [entry.id]: _dropped, ...rest }) => rest);
    try {
      await installCatalogTool(entry.id);
      if (!mounted) return;
      installing = new Set([...installing, entry.id]);
      watch(true);
      await catalog.refetch();
    } catch (error) {
      if (mounted) errors.update((current) => ({ ...current, [entry.id]: bridgeErrorText(error) }));
    }
  };

  const cancel = async (entry: CatalogEntryView) => {
    try {
      await cancelCatalogInstall(entry.id);
      if (mounted) await catalog.refetch();
    } catch (error) {
      if (mounted) errors.update((current) => ({ ...current, [entry.id]: bridgeErrorText(error) }));
    }
  };

  const row = (entry: () => CatalogEntryView) => (
    <EntryRow
      entry={entry()}
      busy={adding() !== null}
      adding={adding() === entry().id}
      error={errors()[entry().id] ?? null}
      justAdded={justAdded().has(entry().id)}
      onAdd={() => void add(entry())}
      onReview={props.onReview}
      onAddAddress={props.onAddAddress}
      onInstall={() => void install(entry())}
      onCancel={() => void cancel(entry())}
    />
  );

  return (
    <If when={entries().length > 0 || catalog.loading() || catalog.error() !== undefined}>
      <View testID="tools-catalog" class="gap-5">
        <InputGroup class="h-9 flex-row items-center border-transparent bg-muted shadow-none dark:bg-muted">
          <InputGroupAddon align="inline-start">
            <Icon name="search" class="size-4 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            testID="tools-catalog-search"
            placeholder={t("tools.catalog.search")}
            accessibilityLabel={t("tools.catalog.search")}
            value={query()}
            onChange={(event) => query.set(event.value)}
          />
        </InputGroup>
        <If when={categories().length > 1}>
          <View role="group" accessibilityLabel={t("tools.catalog.categories")} class="-ml-3 flex-row flex-wrap items-center gap-1.5">
            <Each of={categories()} key={(value) => value}>
              {(value) => (
                <Button
                  testID={`tools-catalog-category-${value()}`}
                  size="xs"
                  variant={category() === value() ? "secondary" : "ghost"}
                  selected={category() === value()}
                  onPress={() => category.update((current) => (current === value() ? null : value()))}
                  class="rounded-full px-3"
                >
                  <Icon name={CATEGORY_ICON[value()]} />
                  {t(`tools.catalog.category.${value()}`)}
                </Button>
              )}
            </Each>
          </View>
        </If>
        <If when={catalog.loading() && entries().length === 0}>
          <Spinner label={t("tools.catalog.loading")} />
        </If>
        <If when={catalog.error()}>
          {(error) => (
            <View role="alert" testID="tools-catalog-error" class="flex-row flex-wrap items-center gap-2">
              <Text class="text-xs text-destructive">{bridgeErrorText(error())}</Text>
              <Button variant="outline" size="xs" onPress={() => catalog.refetch()}>{t("common.retry")}</Button>
            </View>
          )}
        </If>
        <If
          when={browsing()}
          else={
            <If
              when={matches().length > 0}
              else={<Text testID="tools-catalog-none" class="text-sm text-muted-foreground">{t("tools.catalog.none")}</Text>}
            >
              <Shelf
                testID="tools-catalog-results"
                title={t("tools.catalog.results")}
                note={t("tools.catalog.resultsCount", { count: formatNumber(matches().length) })}
              >
                <Each of={matches()} key={(entry) => entry.id}>{row}</Each>
              </Shelf>
            </If>
          }
        >
          <If when={featured().length > 0}>
            <Shelf testID="tools-catalog-featured" title={t("tools.catalog.featured")}>
              <Each of={featured()} key={(entry) => entry.id}>{row}</Each>
            </Shelf>
          </If>
          <If when={fresh().length > 0}>
            <Shelf testID="tools-catalog-new" title={t("tools.catalog.new")}>
              <Each of={fresh()} key={(entry) => entry.id}>{row}</Each>
            </Shelf>
          </If>
        </If>
      </View>
    </If>
  );
}
