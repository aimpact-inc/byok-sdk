import { cleanup, signal, Text, View } from "nsh";
import type { ToolConnection, ToolsPrepareAddressRefusal } from "../../../../src/bridge/domains/tools.ts";
import { t } from "../../i18n.ts";
import { connectTool, prepareToolAddress } from "../../store.ts";
import {
  Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, FieldDescription, FieldError, FieldLabel, Icon, Input,
} from "../../ui/index.ts";
import { ToolConnectionDialog, toolRefusal } from "./ToolConnectionDialog.tsx";

/** Opens the Add dialog with an address someone else found, such as a catalog shortcut or the person's own Claude. */
export type AddToolAddress = (name: string, address: string) => void;

export const ADDRESS_REFUSAL: Record<ToolsPrepareAddressRefusal, string> = {
  busy: "tools.connect.busy",
  address_invalid: "tools.address.refusal.address_invalid",
  name_invalid: "tools.address.refusal.name_invalid",
  tool_id_taken: "tools.connect.idTaken",
  tool_already_added: "tools.catalog.refusal.tool_already_added",
  oauth_unsupported: "tools.address.refusal.oauth_unsupported",
  transport_unsupported: "tools.address.refusal.transport_unsupported",
  unreachable: "tools.address.refusal.unreachable",
};

/**
 * Settings › Custom tools: a server's address and a name, then Add. The Host asks the server how it signs in: a
 * server that needs nothing is added at once; one that signs in or takes an access token continues in the connection
 * dialog. Nothing is saved until the server lists its tools.
 */
export function AddToolDialog(props: { address?: string; name?: string; onClose: (refresh: boolean) => void }) {
  const address = signal(props.address ?? "");
  const name = signal(props.name ?? "");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const next = signal<ToolConnection | null>(null);
  let mounted = true;
  cleanup(() => { mounted = false; });
  const disabled = () => busy() || address().trim() === "" || name().trim() === "";

  const add = async () => {
    if (disabled()) return;
    busy.set(true);
    failure.set(null);
    try {
      const prepared = await prepareToolAddress({ name: name(), address: address() });
      if (!mounted) return;
      if (!prepared.ok) {
        failure.set(ADDRESS_REFUSAL[prepared.code] ?? "tools.connect.failed");
        return;
      }
      if (!prepared.connection.connected) {
        next.set(prepared.connection);
        return;
      }
      const result = await connectTool(prepared.connection);
      if (!mounted) return;
      if (result.ok) props.onClose(true);
      else failure.set(toolRefusal(result.code));
    } catch {
      if (mounted) failure.set("tools.connect.failed");
    } finally {
      if (mounted) busy.set(false);
    }
  };

  return (
    <If
      when={next()}
      else={
        <Dialog testID="tool-add" open={true} dismissible={!busy()} closeOnBackdropPress={false} onOpenChange={(open) => !open && !busy() && props.onClose(false)}>
          <DialogHeader>
            <DialogTitle>{t("tools.address.title")}</DialogTitle>
          </DialogHeader>
          <DialogBody class="gap-4">
            <Field>
              <FieldLabel>{t("tools.address.address")}</FieldLabel>
              <Input
                testID="tool-add-address"
                autoCorrect={false}
                value={address()}
                disabled={busy()}
                placeholder="https://mcp.example.com/mcp"
                accessibilityLabel={t("tools.address.address")}
                onChange={(event) => { address.set(event.value); failure.set(null); }}
                onSubmit={() => void add()}
              />
              <FieldDescription>{t("tools.address.addressHint")}</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{t("tools.address.name")}</FieldLabel>
              <Input
                testID="tool-add-name"
                autoCorrect={false}
                value={name()}
                disabled={busy()}
                placeholder={t("tools.address.namePlaceholder")}
                accessibilityLabel={t("tools.address.name")}
                onChange={(event) => { name.set(event.value); failure.set(null); }}
                onSubmit={() => void add()}
              />
              <FieldDescription>{t("tools.address.nameHint")}</FieldDescription>
            </Field>
            <View class="flex-row items-start gap-2">
              <Icon name="triangle-alert" class="text-destructive" />
              <View class="flex-1">
                <Text class="text-sm text-muted-foreground">{t("tools.address.trust")}</Text>
              </View>
            </View>
            <FieldError testID="tool-add-error">{failure() === null ? undefined : t(failure()!)}</FieldError>
          </DialogBody>
          <DialogFooter>
            <Button testID="tool-add-cancel" variant="outline" disabled={busy()} onPress={() => props.onClose(false)}>
              {t("common.cancel")}
            </Button>
            <Button testID="tool-add-submit" disabled={disabled()} loading={busy()} onPress={() => void add()}>
              {t("tools.address.add")}
            </Button>
          </DialogFooter>
        </Dialog>
      }
    >
      {(connection) => <ToolConnectionDialog name={name().trim()} connection={connection()} onClose={props.onClose} />}
    </If>
  );
}
