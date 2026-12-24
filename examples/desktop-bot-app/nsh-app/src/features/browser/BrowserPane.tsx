import { Scroll, signal, Text, View, WebView } from "nsh";
import type { BrowserTabView } from "../../../../src/bridge/domains/browser.ts";
import { t } from "../../i18n.ts";
import { openShownPageInDefaultBrowser } from "../../links.ts";
import { botById } from "../../store.ts";
import { BotAvatar } from "../../components/index.ts";
import { Button, DropdownMenu, DropdownMenuItem, Icon, Input, Spinner, Tooltip, cn } from "../../ui/index.ts";
import { ImportCard } from "./ImportCard.tsx";
import {
  addressFromInput,
  addressParts,
  browserActionError,
  browserView,
  closePage,
  navigatePage,
  setPageControl,
  shownPage,
  viewerOrigin,
} from "./state.ts";

/**
 * A web page in the right panel (ADR-0073, DESIGN.md §35): the address row, the page as the Host's viewer page shows it
 * in the WebView, and the status strip while a Bot works on it or the person took it over. A new tab shows the import
 * card the first time, else a quiet prompt to type an address.
 */
export function BrowserPane() {
  return (
    <View testID="browser-pane" class="flex-1">
      <If
        when={shownPage()}
        else={
          <View class="flex-1 items-center justify-center">
            <Spinner label={t("browser.starting")} />
          </View>
        }
      >
        {(page) => (
          <View class="flex-1">
            <AddressRow page={page()} />
            <View class="flex-1">
              <If when={page().url !== ""} else={<NewTabPage page={page()} />}>
                <PageView page={page()} />
              </If>
            </View>
            <StatusStrip page={page()} />
          </View>
        )}
      </If>
    </View>
  );
}

/** Back, forward, reload, the address, Open in default browser, ⋯. */
function AddressRow(props: { page: BrowserTabView }) {
  const editing = signal(false);
  const draft = signal("");
  const parts = () => addressParts(props.page.url);
  const submit = (text: string) => {
    const url = addressFromInput(text);
    editing.set(false);
    if (url !== null) void navigatePage(props.page.id, { url });
  };
  return (
    <View testID="browser-address-row" class="h-11 flex-row items-center gap-1 border-b border-border px-2">
      <Tooltip content={t("browser.back")} placement="bottom">
        <Button variant="ghost" size="icon-sm" testID="browser-back" accessibilityLabel={t("browser.back")}
          disabled={!props.page.canGoBack} onPress={() => void navigatePage(props.page.id, "back")}>
          <Icon name="arrow-left" />
        </Button>
      </Tooltip>
      <Tooltip content={t("browser.forward")} placement="bottom">
        <Button variant="ghost" size="icon-sm" testID="browser-forward" accessibilityLabel={t("browser.forward")}
          disabled={!props.page.canGoForward} onPress={() => void navigatePage(props.page.id, "forward")}>
          <Icon name="arrow-right" />
        </Button>
      </Tooltip>
      <Tooltip content={t("browser.reload")} placement="bottom">
        <Button variant="ghost" size="icon-sm" testID="browser-reload" accessibilityLabel={t("browser.reload")}
          disabled={props.page.url === ""} onPress={() => void navigatePage(props.page.id, "reload")}>
          <Icon name="refresh-cw" />
        </Button>
      </Tooltip>
      <If
        when={editing() ? null : parts()}
        else={
          <Input
            size="sm"
            testID="browser-address-input"
            autoCorrect={false}
            class="min-w-0 flex-1"
            autoFocus
            value={editing() ? draft() : props.page.url}
            placeholder={t("browser.addressPlaceholder")}
            accessibilityLabel={t("browser.address")}
            onChange={(e) => {
              editing.set(true);
              draft.set(e.value);
            }}
            onSubmit={(e) => submit(e.text)}
            onBlur={() => editing.set(false)}
          />
        }
      >
        {(shown) => (
          <View
            testID="browser-address"
            accessible
            focusable
            role="button"
            accessibilityLabel={`${t("browser.address")}: ${props.page.url}`}
            onPress={() => {
              draft.set(props.page.url);
              editing.set(true);
            }}
            class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-md bg-muted px-2.5 cursor-text"
          >
            <If when={shown().secure}>
              <Icon name="lock" class="size-3.5 shrink-0 text-muted-foreground" />
            </If>
            <Text class="min-w-0 shrink text-sm text-foreground line-clamp-1">{shown().host}</Text>
            <Text class="min-w-0 flex-1 text-sm text-muted-foreground line-clamp-1">{shown().rest}</Text>
          </View>
        )}
      </If>
      <Tooltip content={t("browser.openDefault")} placement="bottom">
        <Button variant="ghost" size="icon-sm" testID="browser-open-default" accessibilityLabel={t("browser.openDefault")}
          disabled={!props.page.url.startsWith("https:")} onPress={() => void openShownPageInDefaultBrowser(props.page.url)}>
          <Icon name="external-link" />
        </Button>
      </Tooltip>
      <DropdownMenu
        testID="browser-more-menu"
        align="end"
        trigger={
          <Button variant="ghost" size="icon-sm" testID="browser-more" accessibilityLabel={t("browser.more")}>
            <Icon name="ellipsis" />
          </Button>
        }
      >
        <DropdownMenuItem testID="browser-more-close" onSelect={() => void closePage(props.page.id)}>
          {t("browser.closePage")}
        </DropdownMenuItem>
      </DropdownMenu>
    </View>
  );
}

/** The page itself: the Host's viewer page for this tab, the only origin the WebView may show (ADR-0073 D2). */
function PageView(props: { page: BrowserTabView }) {
  const failed = signal<string | null>(null);
  return (
    <If
      when={failed() === null ? viewerOrigin() : null}
      else={
        <View testID="browser-page-failed" class="flex-1 items-center justify-center gap-3 p-6">
          <Text class="text-sm text-muted-foreground text-center">{t("browser.viewerFailed")}</Text>
          <Button variant="outline" size="sm" onPress={() => failed.set(null)}>{t("browser.retry")}</Button>
        </View>
      }
    >
      {(origin) => (
        <WebView
          testID="browser-page"
          class="flex-1"
          src={props.page.viewerUrl}
          allowOrigin={origin()}
          scrollable={false}
          onError={(e) => failed.set(e.message)}
        />
      )}
    </If>
  );
}

/** A new tab: the import card the first time (D6), else a prompt to type an address. */
function NewTabPage(props: { page: BrowserTabView }) {
  return (
    <If
      when={browserView()?.importOffered}
      else={
        <View testID="browser-new-tab" class="flex-1 items-center justify-center gap-2 p-6">
          <Icon name="globe" class="size-8 text-muted-foreground" />
          <Text class="text-sm text-muted-foreground text-center">{t("browser.newTabHint")}</Text>
        </View>
      }
    >
      <Scroll class="flex-1" contentClass="items-center p-6">
        <ImportCard />
      </Scroll>
    </If>
  );
}

/**
 * The status strip (DESIGN.md §35, ADR-0073 D4): while a Bot's thread works on the page, Pause and Let me do it; while
 * the person holds it, Hand back. A page the person opened has none.
 */
function StatusStrip(props: { page: BrowserTabView }) {
  const opener = () => (props.page.opener.kind === "bot" ? props.page.opener : null);
  const bot = () => {
    const id = opener()?.botId;
    return id === undefined ? undefined : botById(id);
  };
  const thread = () => opener()?.threadTitle ?? bot()?.name ?? "";
  return (
    <View>
      <If when={browserActionError()}>
        {(message) => (
          <Text testID="browser-action-error" class="border-t border-border px-4 py-2 text-xs text-destructive">{message()}</Text>
        )}
      </If>
      <If when={opener() !== null && props.page.control === "bot"}>
        <View testID="browser-status-working" class="h-13 flex-row items-center gap-3 border-t border-border bg-card px-4">
          <If when={bot()}>{(each) => <BotAvatar bot={each()} size="xs" />}</If>
          <View class="min-w-0 flex-1">
            <Text class="text-sm font-medium text-foreground line-clamp-1">{t("browser.working", { thread: thread() })}</Text>
            <Text class="text-xs text-muted-foreground line-clamp-1">{t("browser.workingHint")}</Text>
          </View>
          <Button variant="ghost" size="sm" testID="browser-pause" onPress={() => void setPageControl(props.page.id, "user")}>
            {t("browser.pause")}
          </Button>
          <Button variant="outline" size="sm" testID="browser-take-over" onPress={() => void setPageControl(props.page.id, "user")}>
            {t("browser.takeOver")}
          </Button>
        </View>
      </If>
      <If when={opener() !== null && props.page.control === "user"}>
        <View
          testID="browser-status-yours"
          class={cn("h-13 flex-row items-center gap-3 border-t border-warning/40 bg-warning/10 px-4")}
        >
          <Icon name="hand" class="size-4 shrink-0 text-warning" />
          <View class="min-w-0 flex-1">
            <Text class="text-sm font-medium text-foreground line-clamp-1">{t("browser.yours", { thread: thread() })}</Text>
            <Text class="text-xs text-muted-foreground line-clamp-1">{props.page.needsYou ?? t("browser.yoursHint")}</Text>
          </View>
          <Button size="sm" testID="browser-hand-back" onPress={() => void setPageControl(props.page.id, "bot")}>
            {t("browser.handBack")}
          </Button>
        </View>
      </If>
    </View>
  );
}
