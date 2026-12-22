import { cleanup, signal, Text, View } from "nsh";
import type { PluginKeyView } from "../../../../src/bridge/domains/plugins.ts";
import { submitSecret } from "../../bridge.ts";
import { t } from "../../i18n.ts";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input } from "../../ui/index.ts";

/**
 * Enter or replace one key of an installed plugin (#3419). The entry stays the one the person opened, even when the list
 * is read again, so the key is stored for the host shown here. The value goes to custody only.
 */
export function PluginKeyDialog(props: {
  name: string;
  keyView: PluginKeyView;
  onSaved: () => void;
  onClose: (refresh: boolean) => void;
}) {
  const { entry, title, host } = props.keyView;
  const typed = signal("");
  const busy = signal(false);
  const failed = signal(false);
  const disabled = () => busy() || !typed().trim();
  let mounted = true;
  cleanup(() => {
    mounted = false;
    typed.set("");
  });

  const submit = async () => {
    if (disabled()) return;
    busy.set(true);
    failed.set(false);
    let stored = false;
    try {
      const receipt = await submitSecret({
        clearSecret: () => typed.set(""),
        buildPayload: () => ({ op: "plugin_secret", revision: entry, secret: typed() } as const),
      });
      stored = receipt.stored && receipt.revision === entry;
    } catch {
      // The reason may carry service or key store text: the dialog only says the key was not confirmed.
    }
    if (!mounted) return;
    busy.set(false);
    if (stored) props.onSaved();
    else failed.set(true);
  };
  const close = () => {
    if (busy()) return;
    typed.set("");
    props.onClose(failed());
  };
  return (
    <Dialog testID="plugin-key" open={true} dismissible={!busy()} closeOnBackdropPress={false} onOpenChange={(open) => !open && close()}>
      <DialogHeader>
        <DialogTitle>{t("plugins.key.title", { name: props.name })}</DialogTitle>
      </DialogHeader>
      <DialogBody class="gap-3">
        <View selectable>
          <Text testID="plugin-key-host" class="text-sm text-foreground">{t("plugins.key.host", { host })}</Text>
        </View>
        <Input
          testID="plugin-key-value"
          type="password"
          value={typed()}
          disabled={busy()}
          accessibilityLabel={title}
          placeholder={title}
          onChange={(event) => typed.set(event.value)}
          onSubmit={() => void submit()}
        />
        <If when={failed()}>
          <Text testID="plugin-key-error" role="alert" class="text-sm text-destructive">{t("tools.connect.custodyError")}</Text>
        </If>
      </DialogBody>
      <DialogFooter>
        <Button testID="plugin-key-cancel" variant="outline" disabled={busy()} onPress={close}>{t("common.cancel")}</Button>
        <Button testID="plugin-key-save" disabled={disabled()} loading={busy()} onPress={() => void submit()}>{t("common.save")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
