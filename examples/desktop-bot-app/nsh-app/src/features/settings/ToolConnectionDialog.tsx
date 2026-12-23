import { cleanup, signal, Text, View } from "nsh";
import type { ToolConnection } from "../../../../src/bridge/domains/tools.ts";
import { BridgeCallError, submitSecret } from "../../bridge.ts";
import { t } from "../../i18n.ts";
import { cancelToolConnection, connectTool } from "../../store.ts";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input } from "../../ui/index.ts";

export type ReviewTool = (name: string, connection: ToolConnection) => void;

export function toolRefusal(code: string): string {
  switch (code) {
    case "tool_already_added": return "tools.catalog.refusal.tool_already_added";
    case "tool_id_taken": return "tools.connect.idTaken";
    case "tool_changed": return "tools.connect.changed";
    case "busy": return "tools.connect.busy";
    case "cancelled": return "tools.connect.cancelled";
    case "token_rejected": return "tools.connect.tokenRejected";
    case "no_tools": return "tools.connect.noTools";
    case "tool_name_unsupported": return "tools.connect.toolName";
    case "mcp_toolset_external_effect_server": return "mcp.refusal.mcp_toolset_external_effect_server";
    default: return "tools.connect.failed";
  }
}

/**
 * Puts the typed secret into custody, when one is given, then connects. Returns the copy key of what went wrong, or null
 * once connected. It never shows a service's own error text or a custody value.
 */
export async function finishToolConnection(
  { key, revision, kind }: ToolConnection,
  secret?: { readonly read: () => string; readonly clear: () => void },
): Promise<string | null> {
  try {
    if (secret !== undefined) {
      const receipt = await submitSecret({
        clearSecret: secret.clear,
        buildPayload: () => ({ op: kind === "token" ? "tool_token" : "tool_credential", revision, secret: secret.read() } as const),
      });
      if (!receipt.stored || receipt.revision !== revision) return "tools.connect.custodyError";
    }
    const result = await connectTool({ key, revision });
    return result.ok ? null : toolRefusal(result.code);
  } catch (error) {
    const code = error instanceof BridgeCallError ? error.code : undefined;
    if (code === "tool_binding_changed") return "tools.connect.changed";
    if (code === "tool_store_unavailable") return "tools.connect.custodyError";
    return "tools.connect.failed";
  }
}

/**
 * Keep the reviewed identity fixed, even when the catalog polls or a scan finishes. A key (a reviewed program) or an
 * access token (a server added by address) goes to custody only; the Host then reads it from the system store.
 */
export function ToolConnectionDialog(props: {
  name: string;
  connection: ToolConnection;
  onClose: (refresh: boolean) => void;
}) {
  const { key, revision, target, kind, connected } = props.connection;
  const needsKey = (kind === "key" || kind === "token") && !connected;
  const typed = signal("");
  const busy = signal(false);
  const cancelling = signal(false);
  const failure = signal<string | null>(null);
  const disabled = () => busy() || (needsKey && !typed().trim());
  let mounted = true;
  cleanup(() => {
    mounted = false;
    if (busy() && kind === "oauth" && !cancelling()) void cancelToolConnection({ key, revision }).catch(() => {});
    typed.set("");
  });

  const submit = async () => {
    if (disabled() || failure() !== null) return;
    busy.set(true);
    const failed = await finishToolConnection(props.connection, needsKey ? { read: typed, clear: () => typed.set("") } : undefined);
    if (!mounted) return;
    busy.set(false);
    if (failed === null) props.onClose(true);
    else failure.set(failed);
  };
  const close = () => {
    if (busy()) {
      if (kind !== "oauth" || cancelling()) return;
      cancelling.set(true);
      // The original call determines whether cancellation beat the commit.
      void cancelToolConnection({ key, revision }).catch(() => {
        if (mounted) cancelling.set(false);
      });
      return;
    }
    typed.set("");
    props.onClose(failure() !== null);
  };
  return (
    <Dialog testID="tool-connect" open={true} dismissible={!busy() || kind === "oauth"} closeOnBackdropPress={false} onOpenChange={(open) => !open && close()}>
      <DialogHeader>
        <DialogTitle>{t("tools.connect.title", { name: props.name })}</DialogTitle>
      </DialogHeader>
      <DialogBody class="gap-3">
        <View selectable>
          <Text testID="tool-connect-target" class="text-sm font-mono text-foreground">{target}</Text>
        </View>
        <Text class="text-sm text-muted-foreground">
          {t(connected ? "tools.connect.existing" : kind === "token" ? "tools.connect.tokenNeeded" : needsKey ? "tools.connect.local" : "tools.connect.oauth")}
        </Text>
        <If when={needsKey && failure() === null}>
          <Input
            testID="tool-connect-key"
            type="password"
            value={typed()}
            disabled={busy()}
            accessibilityLabel={t(kind === "token" ? "tools.connect.token" : "tools.connect.key")}
            placeholder={t(kind === "token" ? "tools.connect.token" : "tools.connect.key")}
            onChange={(event) => typed.set(event.value)}
            onSubmit={() => void submit()}
          />
        </If>
        <If when={failure()}>
          {(message) => <Text testID="tool-connect-error" role="alert" class="text-sm text-destructive">{t(message())}</Text>}
        </If>
      </DialogBody>
      <DialogFooter>
        <Button testID="tool-connect-cancel" variant="outline" disabled={busy() && (kind !== "oauth" || cancelling())} onPress={close}>
          {t(failure() === null ? "common.cancel" : "common.done")}
        </Button>
        <If when={failure() === null}>
          <Button testID="tool-connect-submit" disabled={disabled()} loading={busy()} onPress={() => void submit()}>
            {t(connected ? "tools.catalog.add" : kind === "token" ? "tools.connect.saveToken" : needsKey ? "tools.connect.save" : "tools.connect.signIn")}
          </Button>
        </If>
      </DialogFooter>
    </Dialog>
  );
}
