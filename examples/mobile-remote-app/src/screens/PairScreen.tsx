import { cleanup, Scroll, signal, View } from "nsh";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Icon,
  Input,
  Spinner,
} from "nsh-design";
import { Text } from "nsh-design/typography";
import { defaultPhoneDeviceLabel } from "../platform/lifecycle.ts";
import type { MobileQrScanner } from "../platform/qr.ts";
import { SAFE_AREA_BOTTOM_CLASS, SAFE_AREA_TOP_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore } from "../state/store.ts";

export interface PairScreenProps {
  store: MobileAppStore;
  qrScanner: MobileQrScanner;
}

interface PendingPairingLink {
  readonly uri: string;
  readonly hostAddress: string;
}

/**
 * Pairing screen: one clear primary step (Scan QR or paste pairing code).
 * Minimal copy; visual status badges for revocation or error feedback.
 *
 * Any app or web page can open a `byok-remote://` link, so a link handed over by the system
 * only names its Host here; pairing starts after the user confirms that address.
 */
export function PairScreen(props: PairScreenProps) {
  const codeText = signal("");
  const deviceName = signal(defaultPhoneDeviceLabel());
  const manualOpen = signal(!props.qrScanner.interactiveAvailable);

  const pendingLink = signal<PendingPairingLink | null>(null);
  let linkSequence = 0;

  const stopUri = props.qrScanner.onPairingUri((uri) => {
    const sequence = ++linkSequence;
    pendingLink.set(null);
    void props.store.previewPairingLink(uri).then((hostAddress) => {
      if (sequence === linkSequence && hostAddress !== null) {
        pendingLink.set({ uri, hostAddress });
      }
    });
  });
  cleanup(() => stopUri());

  const confirmLink = async () => {
    const link = pendingLink();
    if (link === null || props.store.pairingBusy()) return;
    linkSequence++;
    pendingLink.set(null);
    codeText.set(link.uri);
    await props.store.pair(link.uri, deviceName());
  };

  const cancelLink = () => {
    linkSequence++;
    pendingLink.set(null);
  };

  const handleScan = async () => {
    const scanned = await props.qrScanner.scan();
    if (scanned) {
      codeText.set(scanned);
      await props.store.pair(scanned, deviceName());
    } else {
      manualOpen.set(true);
    }
  };

  const handleSubmit = async () => {
    const trimmed = codeText().trim();
    if (!trimmed) return;
    await props.store.pair(trimmed, deviceName());
  };

  const wasRevoked = () => props.store.connectionState() === "revoked";

  return (
    <Scroll
      testID="pair-screen"
      keyboardShouldPersistTaps="handled"
      class={`flex-1 bg-background ${SAFE_AREA_TOP_CLASS} ${SAFE_AREA_BOTTOM_CLASS}`}
      contentClass="grow justify-center px-5 py-8 gap-6"
    >
      <View class="items-center gap-3">
        <View class="size-16 items-center justify-center rounded-2xl bg-primary">
          <Icon name="shield-check" size={32} class="text-primary-foreground" />
        </View>
        <Text class="text-2xl font-semibold text-foreground">BYOK Remote</Text>
        <If when={wasRevoked()}>
          <Badge testID="revoked-badge" variant="destructive">Access revoked</Badge>
        </If>
      </View>

      <If when={props.store.pairError() !== null}>
        <Alert testID="pair-error" variant="destructive">
          <AlertTitle>{props.store.pairError()!}</AlertTitle>
        </Alert>
      </If>

      <If when={pendingLink() !== null}>
        <Card testID="pair-link-confirm">
          <CardHeader>
            <CardTitle>Pair with this Host?</CardTitle>
            <CardDescription>Continue only if you started pairing on your desktop.</CardDescription>
          </CardHeader>
          <CardContent>
            <Text testID="pair-link-host" class="font-mono text-sm text-foreground">
              {pendingLink()?.hostAddress ?? ""}
            </Text>
          </CardContent>
          <CardFooter class="flex-row gap-3 pt-2">
            <Button
              testID="pair-link-confirm-btn"
              class="flex-1"
              disabled={props.store.pairingBusy()}
              onPress={() => void confirmLink()}
            >
              <Icon name="link-2" />
              Pair
            </Button>
            <Button testID="pair-link-cancel-btn" variant="outline" onPress={cancelLink}>
              Cancel
            </Button>
          </CardFooter>
        </Card>
      </If>

      <Card>
        <CardContent class="gap-4 pt-5">
          <If when={props.qrScanner.interactiveAvailable}>
            <Button
              testID="scan-qr-btn"
              size="lg"
              disabled={props.store.pairingBusy()}
              onPress={() => void handleScan()}
            >
              <Icon name="scan" />
              Scan Host QR
            </Button>
          </If>

          <If when={!manualOpen()}>
            <Button
              testID="toggle-manual-pair-btn"
              variant="outline"
              onPress={() => manualOpen.set(true)}
            >
              Paste code
            </Button>
          </If>

          <If when={manualOpen()}>
            <View class="gap-3">
              <Input
                testID="pair-code-input"
                value={codeText()}
                onChange={(e) => codeText.set(e.value)}
                placeholder="byok-remote://v1/pair?..."
                keyboardType="url"
                returnKeyType="go"
                autoCapitalize="none"
                autoCorrect={false}
                onSubmit={() => void handleSubmit()}
              />
              <Input
                testID="pair-device-name-input"
                value={deviceName()}
                onChange={(e) => deviceName.set(e.value)}
                placeholder="Device name"
                returnKeyType="done"
                autoCapitalize="words"
                autoCorrect={false}
              />
              <Button
                testID="pair-submit-btn"
                size="lg"
                disabled={props.store.pairingBusy() || codeText().trim().length === 0}
                onPress={() => void handleSubmit()}
              >
                <If when={props.store.pairingBusy()} else={<Icon name="link-2" />}>
                  <Spinner class="size-4" />
                </If>
                {props.store.pairingBusy() ? "Pairing…" : "Pair Host"}
              </Button>
            </View>
          </If>
        </CardContent>
      </Card>
    </Scroll>
  );
}
