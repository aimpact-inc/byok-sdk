import { effect, signal, Text, untracked, View } from "nsh";
import { formatDate, t, tCount } from "../../i18n.ts";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import { hostReady, reloadMobileRemoteSetupView } from "../../store.ts";
import {
  REMOTE_SIGN_IN_ORIGINS,
  type MobileRemoteProvider,
  type MobileRemoteSetupView,
  type RemoteOnboardingStepView,
} from "../../../../src/bridge/domains/connect.ts";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  Icon,
  Input,
  QrCode,
  Spinner,
  Switch,
  cn,
  showAlertDialog,
  type IconName,
} from "../../ui/index.ts";
import { CopyButton } from "../../components/index.ts";
import { ErrorText } from "./SettingsLayout.tsx";

type Refusal = { readonly ok: false; readonly code: string; readonly message: string };

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;

function stepIcon(step: RemoteOnboardingStepView): { readonly name: IconName; readonly cls: string } {
  switch (step.status) {
    case "done":
      return { name: "circle-check", cls: "size-4 text-success" };
    case "failed":
      return { name: "circle-alert", cls: "size-4 text-destructive" };
    case "unavailable":
      return { name: "circle-x", cls: "size-4 text-muted-foreground" };
    case "in_progress":
    case "pending":
      return { name: "circle", cls: "size-4 text-muted-foreground" };
  }
}

/**
 * Settings › Connections › Phone access (#3093, ADR-0079 D1-D3):
 * minimal-text guided onboarding with visual states, icons, progress steps, one clear action per step,
 * resume-after-close from real Host progress, reachability-gated QR display, and instant phone revocation.
 */
export function MobileRemoteSection(props: { view: MobileRemoteSetupView }) {
  const busy = signal(false);
  const cancellingSignIn = signal(false);
  const localError = signal<string | null>(null);
  const pickingProvider = signal(false);
  const cloudflareHostDraft = signal("");
  const lastOpenedSignInUrl = signal<string | null>(null);

  async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (busy()) return undefined;
    busy.set(true);
    localError.set(null);
    try {
      const result = await work();
      if (isRefusal(result)) {
        localError.set(t(`connect.refusal.${result.code}`));
      }
      return result;
    } catch (failure) {
      localError.set(toBridgeCallError(failure).message);
      return undefined;
    } finally {
      busy.set(false);
      reloadMobileRemoteSetupView();
    }
  }

  const view = () => props.view;
  const isBusy = () => busy() || view().busy;
  const reachabilityDone = () => view().steps.some((step) => step.id === "reachability" && step.status === "done");
  const connectedCount = () => view().phones.filter((phone) => phone.connected).length;
  const showPicker = () => view().enabled && (view().provider === null || pickingProvider());
  const verifiedPairing = () => (reachabilityDone() ? view().activePairing : null);
  const activeSignIn = () =>
    view().signIn
    ?? (busy() && view().nextStep === "sign_in" && view().provider !== null
      ? { provider: view().provider!, url: null, startedAt: 0 }
      : null);

  // Open browser sign-in URL once per challenge through the exact origin allowlist.
  effect(() => {
    const signIn = view().signIn;
    const url = signIn?.url ?? null;
    if (signIn === null || url === null) return;
    if (untracked(() => lastOpenedSignInUrl()) === url) return;
    lastOpenedSignInUrl.set(url);
    void openAllowedExternalUrl(url, REMOTE_SIGN_IN_ORIGINS[signIn.provider]);
  });

  const statusBadge = (): { readonly variant: "success" | "warning" | "destructive"; readonly icon?: IconName; readonly text: string } | null => {
    const current = view();
    if (!current.enabled) return null;
    if (current.damaged !== undefined) return { variant: "destructive", icon: "circle-alert", text: t("mobileRemote.status.damaged") };
    if (connectedCount() > 0) {
      return { variant: "success", icon: "check", text: tCount("mobileRemote.status.connected", connectedCount()) };
    }
    if (reachabilityDone()) {
      return { variant: "success", icon: "shield-check", text: t("mobileRemote.status.ready") };
    }
    return { variant: "warning", text: t("mobileRemote.status.settingUp") };
  };

  const subtitle = (): string | null => {
    const current = view();
    if (!current.enabled) return null;
    const parts: string[] = [];
    if (current.provider !== null) parts.push(t(`mobileRemote.provider.${current.provider}`));
    if (current.phones.length > 0) parts.push(tCount("mobileRemote.phones.count", current.phones.length));
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const toggleEnabled = async (next: boolean) => {
    if (!next && view().phones.length > 0) {
      const answer = await showAlertDialog({
        title: t("mobileRemote.disable.title"),
        description: tCount("mobileRemote.disable.body", view().phones.length),
        actions: [
          { label: t("common.cancel"), role: "cancel", id: "cancel" },
          { label: t("mobileRemote.disable.confirm"), role: "destructive", id: "disable" },
        ],
        closeOnEscape: true,
      });
      if (answer.action !== "disable") return;
    }
    pickingProvider.set(false);
    await run(() => bridge.call("connect.mobileSetupSetEnabled", { enabled: next }));
  };

  const selectProvider = async (provider: MobileRemoteProvider, hostname?: string) => {
    const res = await run(() =>
      bridge.call("connect.mobileSetupSelectProvider", hostname ? { provider, hostname } : { provider }),
    );
    if (res !== undefined && !isRefusal(res)) {
      pickingProvider.set(false);
    }
  };

  const continueSetup = () => {
    void run(() => bridge.call("connect.mobileSetupContinue", undefined));
  };

  const startPairing = () => {
    void run(() => bridge.call("connect.mobileSetupStartPairing", undefined));
  };

  const cancelPairing = () => {
    void run(() => bridge.call("connect.mobileCancelPairing", undefined));
  };

  // Bypass the `run()` busy guard because browser sign-in holds `connect.mobileSetupContinue` open until cancelled or completed.
  const cancelSignIn = () => {
    if (cancellingSignIn()) return;
    cancellingSignIn.set(true);
    lastOpenedSignInUrl.set(null);
    localError.set(null);
    void bridge
      .call("connect.mobileSetupCancelSignIn", undefined)
      .then((result) => {
        if (isRefusal(result)) {
          localError.set(t(`connect.refusal.${result.code}`));
        }
      })
      .catch((failure) => {
        localError.set(toBridgeCallError(failure).message);
      })
      .finally(() => {
        cancellingSignIn.set(false);
        reloadMobileRemoteSetupView();
      });
  };

  const refreshSetup = () => {
    void run(() => bridge.call("connect.mobileSetupRefresh", undefined));
  };

  const revokePhone = async (phoneId: string, label: string) => {
    const answer = await showAlertDialog({
      title: t("mobileRemote.revoke.title", { phone: label }),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("mobileRemote.revoke.confirm"), role: "destructive", id: "revoke" },
      ],
      closeOnEscape: true,
    });
    if (answer.action !== "revoke") return;
    await run(() => bridge.call("connect.mobileRevokePhone", { phoneId }));
  };

  const errorMessage = (): string | null => {
    const own = localError();
    if (own !== null) return own;
    const hostError = view().lastError;
    return hostError === null ? null : t(`connect.refusal.${hostError.code}`);
  };

  return (
    <View testID="mobile-remote-section" class="gap-1">
      <View testID="mobile-remote-row" class="flex-row items-center gap-3 py-3">
        <View
          accessibilityElementsHidden
          class={cn(
            "size-10 items-center justify-center rounded-lg",
            view().enabled && reachabilityDone() ? "bg-primary" : "border border-border bg-card",
          )}
        >
          <Icon
            name="link-2"
            class={cn("size-5", view().enabled && reachabilityDone() ? "text-primary-foreground" : "text-foreground")}
          />
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{t("mobileRemote.title")}</Text>
          <If when={subtitle()}>
            {(line) => <Text testID="mobile-remote-subtitle" class="text-xs text-muted-foreground">{line()}</Text>}
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <If when={statusBadge()}>
            {(badge) => (
              <Badge testID="mobile-remote-status" variant={badge().variant}>
                <If when={badge().icon}>
                  {(name) => <Icon name={name()} />}
                </If>
                {badge().text}
              </Badge>
            )}
          </If>
          <If when={view().enabled && view().provider !== null}>
            <DropdownMenu
              testID="mobile-remote-menu"
              align="end"
              trigger={
                <Button
                  variant="ghost"
                  testID="mobile-remote-more"
                  size="icon-sm"
                  disabled={!hostReady() || isBusy()}
                  accessibilityLabel={t("mobileRemote.more")}
                >
                  <Icon name="ellipsis" />
                </Button>
              }
            >
              <DropdownMenuItem
                testID="mobile-remote-refresh"
                icon="refresh-cw"
                disabled={isBusy()}
                onSelect={refreshSetup}
              >
                {t("common.checkAgain")}
              </DropdownMenuItem>
              <DropdownMenuItem
                testID="mobile-remote-switch-provider"
                icon="network"
                disabled={isBusy()}
                onSelect={() => pickingProvider.set(true)}
              >
                {t("mobileRemote.switchProvider")}
              </DropdownMenuItem>
            </DropdownMenu>
          </If>
          <Switch
            testID="mobile-remote-toggle"
            checked={view().enabled}
            disabled={!hostReady() || isBusy()}
            accessibilityLabel={t("mobileRemote.toggle")}
            onChange={(checked) => void toggleEnabled(checked)}
          />
        </View>
      </View>

      <If when={view().enabled}>
        <View testID="mobile-remote-body" class="gap-3 pl-14 pb-2">
          <If when={view().damaged}>
            {(reason) => (
              <Alert variant="destructive" testID="mobile-remote-damaged">
                <AlertTitle>{reason()}</AlertTitle>
              </Alert>
            )}
          </If>

          <If when={showPicker()}>
            <View testID="mobile-remote-providers" class="gap-2">
              <View class="flex-row flex-wrap gap-2">
                <Button
                  testID="mobile-remote-provider-tailscale"
                  variant="outline"
                  disabled={!hostReady() || isBusy() || !view().providers.tailscale.available}
                  onPress={() => void selectProvider("tailscale")}
                >
                  <Icon name="network" />
                  {t("mobileRemote.provider.tailscale")}
                  <Icon name="chevron-right" />
                </Button>
                <Button
                  testID="mobile-remote-provider-cloudflare"
                  variant="outline"
                  disabled={!hostReady() || isBusy() || !view().providers.cloudflare.available}
                  onPress={() => {
                    if (view().providers.cloudflare.available) {
                      const host = cloudflareHostDraft().trim();
                      if (host.length > 0) void selectProvider("cloudflare", host);
                    }
                  }}
                >
                  <Icon name="cloud-check" />
                  {t("mobileRemote.provider.cloudflare")}
                  <If when={!view().providers.cloudflare.available}>
                    <Badge testID="mobile-remote-provider-cloudflare-unavailable" variant="secondary">
                      {t("common.unavailable")}
                    </Badge>
                  </If>
                </Button>
              </View>
              <If when={view().providers.cloudflare.available}>
                <View class="flex-row items-center gap-2">
                  <Input
                    testID="mobile-remote-cloudflare-hostname"
                    autoCorrect={false}
                    value={cloudflareHostDraft()}
                    placeholder={t("mobileRemote.cloudflare.hostnamePlaceholder")}
                    onChange={(event) => cloudflareHostDraft.set(event.value)}
                  />
                </View>
              </If>
            </View>
          </If>

          <If when={!showPicker() && view().provider !== null}>
            <View testID="mobile-remote-steps" role="list" class="gap-2 rounded-lg border border-border bg-card p-3">
              <Each of={view().steps} key={(step) => step.id}>
                {(step) => {
                  const icon = () => stepIcon(step());
                  return (
                    <View testID={`mobile-remote-step-${step().id}`} class="flex-row items-center gap-2.5">
                      <If
                        when={step().status === "in_progress"}
                        else={<Icon name={icon().name} class={icon().cls} />}
                      >
                        <Spinner />
                      </If>
                      <Text
                        class={cn(
                          "flex-1 text-sm",
                          step().status === "done"
                            ? "text-foreground"
                            : step().status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground",
                        )}
                      >
                        {t(`mobileRemote.step.${step().id}`)}
                      </Text>
                      <If when={step().status === "done"}>
                        <Text testID={`mobile-remote-step-${step().id}-done`} class="text-xs text-success">
                          {t("mobileRemote.stepStatus.done")}
                        </Text>
                      </If>
                      <If when={step().status === "failed"}>
                        <Text testID={`mobile-remote-step-${step().id}-failed`} class="text-xs text-destructive">
                          {t("mobileRemote.stepStatus.failed")}
                        </Text>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>

            <If when={activeSignIn()}>
              {(signIn) => (
                <View testID="mobile-remote-signin" class="flex-row flex-wrap items-center gap-3 rounded-lg bg-muted px-4 py-3">
                  <Spinner />
                  <Text class="flex-1 text-sm text-foreground">{t("mobileRemote.signIn.browser")}</Text>
                  <If when={signIn().url}>
                    {(url) => (
                      <Button
                        testID="mobile-remote-signin-open"
                        variant="outline"
                        size="sm"
                        onPress={() => void openAllowedExternalUrl(url(), REMOTE_SIGN_IN_ORIGINS[signIn().provider])}
                      >
                        <Icon name="external-link" />
                        {t("mobileRemote.signIn.open")}
                      </Button>
                    )}
                  </If>
                  <Button
                    testID="mobile-remote-signin-cancel"
                    variant="ghost"
                    size="sm"
                    loading={cancellingSignIn()}
                    disabled={!hostReady() || cancellingSignIn()}
                    onPress={cancelSignIn}
                  >
                    {t("common.cancel")}
                  </Button>
                </View>
              )}
            </If>

            <If when={activeSignIn() === null && verifiedPairing() === null}>
              <If when={view().resumable}>
                <View class="flex-row">
                  <Button
                    testID="mobile-remote-continue"
                    loading={isBusy()}
                    disabled={!hostReady()}
                    onPress={continueSetup}
                  >
                    {t("mobileRemote.action.continue")}
                  </Button>
                </View>
              </If>
              <If when={!view().resumable && view().nextStep !== "done"}>
                <View class="flex-row">
                  <Button
                    testID="mobile-remote-continue"
                    loading={isBusy()}
                    disabled={!hostReady()}
                    onPress={continueSetup}
                  >
                    {t(view().nextStep === "sign_in" ? "mobileRemote.action.signIn" : "mobileRemote.action.continue")}
                  </Button>
                </View>
              </If>
              <If when={!view().resumable && view().nextStep === "done"}>
                <View class="flex-row">
                  <Button
                    testID="mobile-remote-pair-another"
                    variant="outline"
                    size="sm"
                    loading={isBusy()}
                    disabled={!hostReady()}
                    onPress={startPairing}
                  >
                    <Icon name="scan" />
                    {t("mobileRemote.action.pairAnother")}
                  </Button>
                </View>
              </If>
            </If>

            <If when={verifiedPairing()}>
              {(pairing) => (
                <View testID="mobile-remote-pairing" class="flex-row flex-wrap items-start gap-4 rounded-lg bg-muted p-4">
                  <QrCode
                    testID="mobile-remote-pairing-qr"
                    text={pairing().qrPayload}
                    moduleSize={3}
                    accessibilityLabel={t("mobileRemote.qr.label")}
                  />
                  <View class="flex-1 min-w-44 gap-2">
                    <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">
                      {t("mobileRemote.qr.title")}
                    </Text>
                    <If when={view().provider === "cloudflare"}>
                      <View testID="mobile-remote-warp-cue" class="flex-row items-center gap-1.5">
                        <Icon name="shield-check" class="size-3.5 text-muted-foreground" />
                        <Text class="text-xs text-muted-foreground">{t("mobileRemote.qr.warp")}</Text>
                      </View>
                    </If>
                    <Text testID="mobile-remote-pairing-expires" class="text-xs text-muted-foreground">
                      {t("mobileRemote.qr.expires", { at: formatDate(pairing().expiresAt) })}
                    </Text>
                    <View class="flex-row items-center gap-2 pt-1">
                      <CopyButton text={pairing().qrPayload} accessibilityLabel={t("mobileRemote.qr.copy")} />
                      <Button testID="mobile-remote-pairing-cancel" variant="ghost" size="sm" disabled={isBusy()} onPress={cancelPairing}>
                        {t("common.cancel")}
                      </Button>
                    </View>
                  </View>
                </View>
              )}
            </If>

            <If when={view().phones.length > 0}>
              <View testID="mobile-remote-phones" role="list" class="gap-1.5 rounded-lg border border-border bg-card p-3">
                <Each of={view().phones} key={(phone) => phone.phoneId}>
                  {(phone) => (
                    <View testID={`mobile-remote-phone-${phone().phoneId}`} class="flex-row items-center gap-2.5 py-1">
                      <Icon name="link-2" class="size-4 text-muted-foreground" />
                      <Text class="flex-1 min-w-0 text-sm text-foreground">{phone().label}</Text>
                      <Badge variant={phone().connected ? "success" : "secondary"}>
                        {t(phone().connected ? "mobileRemote.phone.connected" : "mobileRemote.phone.offline")}
                      </Badge>
                      <Button
                        testID={`mobile-remote-revoke-${phone().phoneId}`}
                        variant="ghost"
                        size="sm"
                        disabled={!hostReady() || isBusy()}
                        onPress={() => void revokePhone(phone().phoneId, phone().label)}
                      >
                        {t("mobileRemote.revoke.action")}
                      </Button>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </If>

          <If when={errorMessage()}>
            {(message) => <ErrorText testID="mobile-remote-error" message={message()} />}
          </If>
        </View>
      </If>
    </View>
  );
}
