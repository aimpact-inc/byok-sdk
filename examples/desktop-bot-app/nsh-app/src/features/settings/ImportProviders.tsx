import type { ProviderStatus } from "../../../../src/custody/protocol.ts";
import { cleanup, resource, signal, Text, View } from "nsh";
import { asDefault, ccSwitchOffers, magpieOffers, type ImportOffer } from "../../../../src/keys/import.ts";
import type { MagpieGateway } from "../../../../src/keys/import-sources.ts";
import { bridge, submitChange } from "../../bridge.ts";
import { formatNumber, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { hostReady, reloadProvidersView } from "../../store.ts";
import { Button, Checkbox, Dialog, DialogFooter, DialogHeader, DialogTitle, ScrollArea, Spinner } from "../../ui/index.ts";
import { Row } from "./SettingsLayout.tsx";

type Source = "ccSwitch" | "magpie";

/** What the import dialog shows: the offers, or why there are none to show. */
type Found =
  | { readonly offers: readonly ImportOffer[] }
  | { readonly empty: "cc_switch_missing" | "magpie_gone" };

/** The line under an offer: the server and model it brings, or why it cannot come in. */
function offerLine(offer: ImportOffer): string {
  const where = [offer.host, offer.model].filter((part): part is string => part !== null).join(" · ");
  if ("change" in offer.outcome) return where;
  const reason = t(`import.blocked.${offer.outcome.blocked}`);
  return where === "" ? reason : `${where} · ${reason}`;
}

/**
 * Settings › AI accounts: bring in a setup the owner already has (ADR-0071, owner 2026-12-11 after Mira's "Other ways").
 * cc-switch's providers come in with their keys, read and stored by custody alone; Magpie's gateway comes in with the
 * models the owner picks. Each is a one-time copy: changing cc-switch or Magpie later changes nothing here.
 */
export function ImportProviders() {
  // A Host method: asked only while the Host runs, and again when it starts.
  const magpie = resource(hostReady, async (): Promise<MagpieGateway> => await bridge.call("keys.magpie", undefined) as MagpieGateway);
  /** Magpie's gateway when it runs; a read that failed or found nothing offers no Connect. */
  const running = () => {
    const gateway = magpie();
    return gateway?.status === "running" ? gateway : undefined;
  };
  const source = signal<Source | null>(null);
  const found = signal<Found | null>(null);
  const picked = signal<ReadonlySet<string>>(new Set());
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const done = signal<string | null>(null);
  let stored: readonly ProviderStatus[] = [];
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });

  const open = async (next: Source) => {
    source.set(next);
    found.set(null);
    failure.set(null);
    done.set(null);
    try {
      stored = await bridge.call("keys.list", undefined) as readonly ProviderStatus[];
      let result: Found;
      if (next === "ccSwitch") {
        const { ccSwitch } = await bridge.call("keys.sources", undefined) as { ccSwitch: Parameters<typeof ccSwitchOffers>[0] | null };
        result = ccSwitch === null ? { empty: "cc_switch_missing" } : { offers: ccSwitchOffers(ccSwitch, stored) };
      } else {
        const gateway = await bridge.call("keys.magpie", undefined) as MagpieGateway;
        magpie.mutate(gateway);
        result = gateway.status === "running" ? { offers: magpieOffers(gateway, stored) } : { empty: "magpie_gone" };
      }
      if (!mounted) return;
      found.set(result);
      // cc-switch's providers are the owner's own setup: all of them start picked. Magpie may serve dozens: the owner picks.
      picked.set(new Set(next === "ccSwitch" && "offers" in result ? result.offers.filter((offer) => "change" in offer.outcome).map((offer) => offer.key) : []));
    } catch (error) {
      if (mounted) failure.set(bridgeErrorText(error));
    }
  };

  const offers = (): readonly ImportOffer[] => {
    const current = found();
    return current !== null && "offers" in current ? current.offers : [];
  };

  const bring = async () => {
    const chosen = offers().filter((offer) => picked().has(offer.key) && "change" in offer.outcome);
    if (chosen.length === 0 || busy()) return;
    busy.set(true);
    failure.set(null);
    let added = 0;
    const failed: string[] = [];
    let needsDefault = !stored.some((status) => status.enabled);
    for (const offer of chosen) {
      const change = (offer.outcome as { change: Parameters<typeof asDefault>[0] }).change;
      try {
        // ADR-0071: the change names the cc-switch provider; custody reads its key, so none crosses the bridge.
        await submitChange(needsDefault ? asDefault(change) : change);
        needsDefault = false;
        added += 1;
      } catch (error) {
        failed.push(`${offer.name}: ${bridgeErrorText(error)}`);
      }
    }
    if (!mounted) return;
    busy.set(false);
    reloadProvidersView();
    if (failed.length > 0) {
      failure.set(failed.join("\n"));
      return;
    }
    done.set(t(added === 1 ? "import.done.one" : "import.done.other", { count: formatNumber(added) }));
    source.set(null);
  };

  const magpieLine = () => {
    if (magpie.loading()) return t("import.magpie.checking");
    const gateway = running();
    if (gateway !== undefined) {
      return t(gateway.models.length === 1 ? "import.magpie.running.one" : "import.magpie.running.other", { count: formatNumber(gateway.models.length) });
    }
    return t(magpie()?.status === "not_running" ? "import.magpie.not_running" : "import.magpie.not_installed");
  };

  const toggle = (key: string, on: boolean) => {
    const next = new Set(picked());
    if (on) next.add(key);
    else next.delete(key);
    picked.set(next);
  };

  return (
    <>
      <Row label={t("import.ccSwitch.title")} testID="settings-import-cc-switch-row">
        <Button testID="settings-import-cc-switch" variant="outline" size="sm" onPress={() => void open("ccSwitch")}>
          {t("import.ccSwitch.button")}
        </Button>
      </Row>
      <Row label={t("import.magpie.title")} status={magpieLine()} testID="settings-import-magpie-row">
        <If when={running() !== undefined}>
          <Button testID="settings-import-magpie" variant="outline" size="sm" onPress={() => void open("magpie")}>
            {t("import.magpie.button")}
          </Button>
        </If>
      </Row>
      <If when={done()}>
        {(line) => (
          <Row testID="settings-import-done">
            <Text class="text-xs text-muted-foreground">{line()}</Text>
          </Row>
        )}
      </If>
      <Dialog
        testID="settings-import-dialog"
        open={source() !== null}
        closeOnBackdropPress={false}
        onOpenChange={(next) => {
          if (!next && !busy()) source.set(null);
        }}
      >
        <DialogHeader>
          <DialogTitle>{source() === "magpie" ? t("import.magpie.dialogTitle") : t("import.ccSwitch.dialogTitle")}</DialogTitle>
        </DialogHeader>
        <If when={found() === null && failure() === null}>
          <View class="py-4">
            <Spinner label={t("import.reading")} />
          </View>
        </If>
        <If when={found() !== null && "empty" in found()!}>
          <Text testID="settings-import-empty" class="text-sm text-muted-foreground">
            {t(`import.empty.${(found() as { empty: string }).empty}`)}
          </Text>
        </If>
        <If when={offers().length > 0}>
          <ScrollArea testID="settings-import-list" class="max-h-80">
            <View role="list" accessibilityLabel={t("import.listLabel")} class="gap-1">
            <Each of={offers()} key={(offer) => offer.key}>
              {(offer) => (
                <View testID={`settings-import-offer-${offer().key}`} class="flex-row items-start gap-3 rounded-md px-1 py-2">
                  <Checkbox
                    testID={`settings-import-pick-${offer().key}`}
                    accessibilityLabel={offer().name}
                    checked={picked().has(offer().key)}
                    disabled={busy() || !("change" in offer().outcome)}
                    onChange={(on) => toggle(offer().key, on)}
                  />
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class={"change" in offer().outcome ? "text-sm text-foreground" : "text-sm text-muted-foreground"}>{offer().name}</Text>
                    <Text class="text-xs text-muted-foreground">{offerLine(offer())}</Text>
                  </View>
                </View>
              )}
            </Each>
            </View>
          </ScrollArea>
        </If>
        <If when={found() !== null && "offers" in found()! && offers().length === 0}>
          <Text testID="settings-import-none" class="text-sm text-muted-foreground">{t("import.none")}</Text>
        </If>
        <If when={failure()}>
          {(message) => (
            <View role="alert" testID="settings-import-error">
              <Text class="text-xs text-destructive">{message()}</Text>
            </View>
          )}
        </If>
        <DialogFooter>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button testID="settings-import-cancel" variant="outline" disabled={busy()} onPress={() => source.set(null)}>
              {t("import.cancel")}
            </Button>
            <Button testID="settings-import-confirm" loading={busy()} disabled={busy() || picked().size === 0} onPress={() => void bring()}>
              {t(picked().size === 1 ? "import.confirm.one" : "import.confirm.other", { count: formatNumber(picked().size) })}
            </Button>
          </View>
        </DialogFooter>
      </Dialog>
    </>
  );
}
