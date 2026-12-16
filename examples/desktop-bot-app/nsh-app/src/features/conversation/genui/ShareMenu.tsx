import { signal, Text, View } from "nsh";
import { CopyButton } from "../../../components/copy-button.tsx";
import { formatNumber, t } from "../../../i18n.ts";
import { retryShareOffer, shareOffer, utf8Length, type ShareTarget } from "../../../store.ts";
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuItem,
  Icon,
  QrCode,
} from "../../../ui/index.ts";

/** What the owner is about to send, frozen when they chose the item: the page, its rev and its size. */
interface Pending {
  readonly target: ShareTarget;
  readonly rev: number;
  readonly title: string;
  readonly html: string;
  readonly kilobytes: number;
}

const TARGET_ICON = { link: "link", phone: "scan" } as const;
const TARGET_LABEL = { link: "share.link", phone: "share.phone" } as const;
const CONFIRM_TITLE = { link: "share.confirmLink", phone: "share.confirmPhone" } as const;

/**
 * The report's ↗ menu (ADR-0090 D7, DESIGN.md §43). 在浏览器里看 writes the read-only page on this device and opens it in
 * the default browser: nothing leaves the device. 分享只读链接 and 在手机上继续 show only when the fork's Host offers a
 * share destination; choosing one first says what goes where (this report's page, about N KB, to the destination; the
 * conversation, keys and other reports stay), and only Upload sends it. The answer is a link to copy, or a QR code to
 * scan with the phone.
 */
export function ShareMenu(props: {
  testID: string;
  rev: number;
  /** The read-only page at the reader's current filters. */
  page: () => { title: string; html: string };
  /** Opens the page in the default browser (`shell.print` with the view page). */
  onOpenInBrowser: () => void;
  opening: boolean;
  share: (pending: { target: ShareTarget; rev: number; title: string; html: string }) => Promise<{ url: string }>;
}) {
  const pending = signal<Pending | null>(null);
  const sending = signal(false);
  const failed = signal<string | null>(null);
  const shared = signal<{ target: ShareTarget; url: string } | null>(null);
  retryShareOffer();
  const offer = () => shareOffer();
  const close = () => {
    pending.set(null);
    shared.set(null);
    failed.set(null);
  };
  const choose = (target: ShareTarget) => {
    const page = props.page();
    failed.set(null);
    shared.set(null);
    pending.set({ target, rev: props.rev, title: page.title, html: page.html, kilobytes: Math.max(1, Math.round(utf8Length(page.html) / 1024)) });
  };
  const send = async () => {
    const chosen = pending();
    if (chosen === null || sending()) return;
    sending.set(true);
    failed.set(null);
    try {
      const { url } = await props.share({ target: chosen.target, rev: chosen.rev, title: chosen.title, html: chosen.html });
      shared.set({ target: chosen.target, url });
    } catch (error) {
      failed.set(error instanceof Error ? error.message : String(error));
    } finally {
      sending.set(false);
    }
  };
  return (
    <>
      <DropdownMenu
        testID={`${props.testID}-menu`}
        align="end"
        trigger={
          <Button testID={props.testID} variant="ghost" size="icon-sm" accessibilityLabel={t("share.menu")} loading={props.opening || sending()}>
            <Icon name="arrow-up-right" />
          </Button>
        }
      >
        <DropdownMenuItem testID={`${props.testID}-browser`} icon="globe" onSelect={props.onOpenInBrowser}>
          {t("share.browser")}
        </DropdownMenuItem>
        <Each of={offer().targets} key={(target) => target}>
          {(target) => (
            <DropdownMenuItem testID={`${props.testID}-${target()}`} icon={TARGET_ICON[target()]} onSelect={() => choose(target())}>
              {t(TARGET_LABEL[target()])}
            </DropdownMenuItem>
          )}
        </Each>
      </DropdownMenu>
      <Dialog
        testID={`${props.testID}-dialog`}
        role="alertdialog"
        open={pending() !== null}
        onOpenChange={(open) => {
          if (!open && !sending()) close();
        }}
      >
        <If when={pending()}>
          {(chosen) => (
            <>
              <DialogHeader>
                <DialogTitle>{t(CONFIRM_TITLE[chosen().target])}</DialogTitle>
                <If when={shared() === null}>
                  <DialogDescription>
                    {t("share.disclosure", { size: formatNumber(chosen().kilobytes), destination: offer().destination ?? "" })}
                  </DialogDescription>
                </If>
              </DialogHeader>
              <If when={shared()}>
                {(done) => (
                  <DialogBody class="gap-3">
                    <If when={done().target === "phone"}>
                      <QrCode testID={`${props.testID}-qr`} text={done().url} accessibilityLabel={t("share.qr")} />
                    </If>
                    <View selectable><Text testID={`${props.testID}-url`} class="text-sm text-foreground">{done().url}</Text></View>
                    <Text class="text-xs text-muted-foreground">{t(done().target === "phone" ? "share.phoneReady" : "share.linkReady")}</Text>
                    <CopyButton testID={`${props.testID}-copy`} text={done().url} accessibilityLabel={t("share.copyLink")} />
                  </DialogBody>
                )}
              </If>
              <If when={failed()}>
                {(reason) => (
                  <View testID={`${props.testID}-error`} role="alert">
                    <Text class="text-sm text-destructive">{t("share.failed", { reason: reason() })}</Text>
                  </View>
                )}
              </If>
              <DialogFooter>
                <If
                  when={shared() === null}
                  else={<Button testID={`${props.testID}-done`} onPress={close}>{t("share.done")}</Button>}
                >
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button testID={`${props.testID}-cancel`} variant="outline" disabled={sending()} onPress={close}>
                      {t("common.cancel")}
                    </Button>
                    <Button testID={`${props.testID}-send`} loading={sending()} onPress={() => void send()}>
                      {t("share.send")}
                    </Button>
                  </View>
                </If>
              </DialogFooter>
            </>
          )}
        </If>
      </Dialog>
    </>
  );
}

