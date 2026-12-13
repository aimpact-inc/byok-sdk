import { Scroll, signal, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Icon,
  StatusIcon,
  type StatusTone,
} from "nsh-design";
import { Text } from "nsh-design/typography";
import { SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore } from "../state/store.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

export interface HostScreenProps {
  store: MobileAppStore;
}

function connectionTone(state: ReturnType<MobileAppStore["connectionState"]>): StatusTone {
  if (state === "ready") return "success";
  if (state === "connecting" || state === "reconciling") return "info";
  if (state === "edge_blocked" || state === "disconnected") return "warning";
  return "muted";
}

function connectionLabel(state: ReturnType<MobileAppStore["connectionState"]>): string {
  switch (state) {
    case "ready":
      return "Connected";
    case "connecting":
    case "reconciling":
      return "Syncing";
    case "edge_blocked":
      return "Check tunnel";
    case "disconnected":
      return "Offline";
    default:
      return "Unpaired";
  }
}

/** Paired Host status, Reconnect, and explicit Unpair (ADR-0079 D3). Zero Bot settings or secrets. */
export function HostScreen(props: HostScreenProps) {
  const confirmOpen = signal(false);
  const host = () => props.store.pairedHost();
  const deviceLabel = () => {
    const meta = host()?.hostMetadata;
    const fromMeta = typeof meta?.deviceName === "string" && meta.deviceName ? meta.deviceName : null;
    return props.store.board()?.deviceName ?? fromMeta ?? "Paired Host";
  };

  return (
    <Scroll
      testID="host-screen"
      class="flex-1 bg-background"
      contentClass={`px-4 pt-3 gap-4 ${SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS}`}
      refreshing={props.store.refreshing()}
      onRefresh={() => void props.store.refresh()}
    >
      <ConnectionBanner store={props.store} />

      <If when={host() !== null}>
        <Card testID="paired-host-card">
          <CardHeader>
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <StatusIcon tone={connectionTone(props.store.connectionState())} />
                <CardTitle>{deviceLabel()}</CardTitle>
              </View>
              <Badge variant="secondary">{connectionLabel(props.store.connectionState())}</Badge>
            </View>
          </CardHeader>
          <CardContent class="gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-muted-foreground">Address</Text>
              <Text testID="paired-host-url" class="font-mono text-xs text-foreground">
                {host()!.hostUrl}
              </Text>
            </View>
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-muted-foreground">Key</Text>
              <Text class="font-mono text-xs text-foreground">
                {host()!.hostKeyId.slice(0, 12)}
              </Text>
            </View>
          </CardContent>
          <CardFooter class="flex-row gap-3 pt-2">
            <Button
              testID="host-reconnect-btn"
              class="flex-1"
              onPress={() => void props.store.reconnect()}
            >
              <Icon name="refresh-cw" />
              Reconnect
            </Button>
            <Button
              testID="host-unpair-btn"
              variant="outline"
              onPress={() => confirmOpen.set(true)}
            >
              Unpair
            </Button>
          </CardFooter>
        </Card>
      </If>

      <Dialog testID="unpair-dialog" role="alertdialog" open={confirmOpen()} onOpenChange={confirmOpen.set}>
        <DialogHeader>
          <DialogTitle>Unpair this Host?</DialogTitle>
        </DialogHeader>
        <DialogFooter class="flex-row gap-3">
          <Button
            testID="unpair-cancel-btn"
            variant="outline"
            class="flex-1"
            onPress={() => confirmOpen.set(false)}
          >
            Cancel
          </Button>
          <Button
            testID="unpair-confirm-btn"
            variant="destructive"
            class="flex-1"
            onPress={() => {
              confirmOpen.set(false);
              void props.store.unpair();
            }}
          >
            Unpair
          </Button>
        </DialogFooter>
      </Dialog>
    </Scroll>
  );
}
