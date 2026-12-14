import { cleanup, Scroll, signal, View } from "nsh";
import { Alert, AlertTitle, Badge, Button, Card, CardContent, Icon, Input, Spinner } from "nsh-design";
import { Text } from "nsh-design/typography";
import { defaultPhoneDeviceLabel } from "../platform/lifecycle.ts";
import type { MobileQrScanner } from "../platform/qr.ts";
import { SAFE_AREA_BOTTOM_CLASS, SAFE_AREA_TOP_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore } from "../state/store.ts";

export interface PairScreenProps {
  store: MobileAppStore;
  qrScanner: MobileQrScanner;
}

/**
 * Pairing screen: one clear primary step (Scan QR or paste pairing code).
 * Minimal copy; visual status badges for revocation or error feedback.
 */
export function PairScreen(props: PairScreenProps) {
  const codeText = signal("");
  const deviceName = signal(defaultPhoneDeviceLabel());
  const manualOpen = signal(!props.qrScanner.interactiveAvailable);

  const stopUri = props.qrScanner.onPairingUri((uri) => {
    codeText.set(uri);
    void props.store.pair(uri, deviceName());
  });
  cleanup(() => stopUri());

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
