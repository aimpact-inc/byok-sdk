import { View } from "nsh";
import { Alert, AlertTitle, Button, Icon, Spinner } from "nsh-design";
import { Text } from "nsh-design/typography";
import type { MobileAppStore } from "../state/store.ts";

/** Compact visual status strip shown only when syncing, offline, or blocked by tunnel auth. */
export function ConnectionBanner(props: { store: MobileAppStore }) {
  const state = () => props.store.connectionState();
  const notice = () => props.store.statusNotice();

  return (
    <>
      <If when={props.store.reconciling() || state() === "connecting" || state() === "reconciling"}>
        <View
          testID="reconciling-banner"
          class="flex-row items-center gap-2 rounded-xl border border-border bg-muted px-3.5 py-2.5"
        >
          <Spinner class="size-4" />
          <Text class="text-sm font-medium text-foreground">
            {notice() ?? "Syncing with Host…"}
          </Text>
        </View>
      </If>

      <If when={state() === "edge_blocked"}>
        <Alert testID="edge-blocked-banner" variant="warning">
          <View class="flex-row items-center justify-between gap-3">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Icon name="shield" class="text-foreground" size={18} />
              <AlertTitle>Check tunnel access</AlertTitle>
            </View>
            <Button
              testID="retry-connection-btn"
              size="sm"
              onPress={() => void props.store.reconnect()}
            >
              Retry
            </Button>
          </View>
        </Alert>
      </If>

      <If when={state() === "disconnected"}>
        <Alert testID="disconnected-banner" variant="warning">
          <View class="flex-row items-center justify-between gap-3">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Icon name="triangle-alert" class="text-foreground" size={18} />
              <AlertTitle>{notice() ?? "Connection lost"}</AlertTitle>
            </View>
            <Button
              testID="reconnect-banner-btn"
              size="sm"
              onPress={() => void props.store.reconnect()}
            >
              Reconnect
            </Button>
          </View>
        </Alert>
      </If>
    </>
  );
}
