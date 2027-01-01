import { signal, Text, View } from "nsh";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { formattingLocale, t } from "../../i18n.ts";
import { DEFAULT_QUIET, notifyPrefs, PHONE_CHANNELS, saveNotifyPrefs, type PhoneChannel, type PhonePush } from "../../notifyPrefs.ts";
import {
  activeImPushChannel,
  cliConnectorViews,
  dingtalkRobotAvailable,
  imPushView,
  openSettings,
  phoneChannelConnected,
  reloadImPushView,
  setImPushView,
} from "../../store.ts";
import { Badge, Button, RadioGroup, RadioGroupItem, Select, Switch } from "../../ui/index.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { DingtalkRobotAction, DingtalkRobotBadges, DingtalkRobotSignIn } from "./DingtalkRobotPush.tsx";
import { ImNeedsAdminGuidance } from "./ImNeedsAdminGuidance.tsx";
import { ErrorText, Row } from "./SettingsLayout.tsx";
import { WechatAction, WechatBadges, WechatSignIn } from "./WechatPush.tsx";
import { WecomRobotAction, WecomRobotBadges, WecomRobotSignIn } from "./WecomRobotPush.tsx";

/** Each hour of the day as a clock time ("22:00", "10 PM") in the app's locale. */
const hours = () => Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  title: new Date(2000, 0, 1, hour).toLocaleTimeString(formattingLocale(), { hour: "numeric", minute: "2-digit" }),
}));

/**
 * Settings › General › Notifications (DESIGN.md §32, §36): one switch for system notifications when something needs the
 * owner, one that also tells when a task is done, their sound, one that keeps the Dock icon (taskbar button) asking until the owner comes back, and quiet hours
 * that hold them all. A notification names the Bot, the thread and what kind of thing it needs,
 * never what the Bot wrote (ADR-0069). Phone push (#3062, #3223, §41, ADR-0069 D7) sends the same line to the owner's
 * own chat in 飞书, 钉钉, 企业微信 or WeChat: a switch, one row per service (its mark and name; `Connect` while it cannot
 * send; DingTalk/WeCom/WeChat sign in right there with a QR code), and "also when a task is done".
 */
export function NotificationSetting() {
  const resendingId = signal<string | null>(null);
  const pushError = signal<string | null>(null);
  const prefs = () => notifyPrefs();
  const quiet = () => prefs().quiet;
  const phone = () => prefs().phone;
  const visibleChannels = () => PHONE_CHANNELS.filter((id) => id !== "dingtalk" || dingtalkRobotAvailable());
  const connected = () => visibleChannels().filter((id) => phoneChannelConnected(id));
  /**
   * Authoritative active phone push channel (#3223 R1):
   * - Feishu, DingTalk enterprise robot, and WeCom intelligent robot follow Host `imPushView().activeRoute` exclusively,
   *   so upgrade or disconnect+reconnect never renders ON while the Host has no active route.
   * - WeChat trial push has no Host IM outbox route and stays on `notifyPrefs().phone`.
   */
  const activeChannel = (): PhoneChannel | null => {
    const imChannel = activeImPushChannel();
    if (imChannel !== null && visibleChannels().includes(imChannel) && phoneChannelConnected(imChannel)) {
      return imChannel;
    }
    return phone().on && phone().channel === "wechat" && phoneChannelConnected("wechat") ? "wechat" : null;
  };
  /** Candidate service when toggling phone push ON: preferred connected channel, else the first connected one. */
  const candidateChannel = (): PhoneChannel | null => {
    const picked = phone().channel;
    return picked !== null && visibleChannels().includes(picked) && phoneChannelConnected(picked) ? picked : connected()[0] ?? null;
  };
  const phoneOn = () => activeChannel() !== null;
  const unknownDeliveries = () => imPushView()?.unknownDeliveries ?? [];
  const feishuNeedsAdmin = () => cliConnectorViews.feishu()?.state === "needs_admin";

  const setPhoneRoute = async (on: boolean, target: PhoneChannel | null) => {
    pushError.set(null);
    if (on && (target === "feishu" || target === "dingtalk" || target === "wecom")) {
      const channel = target === "dingtalk"
        ? "dingtalk_robot"
        : target === "wecom"
          ? "wecom_robot"
          : "feishu";
      try {
        const view = await bridge.call("imPush.enable", { channel });
        if (view && typeof view === "object" && "activeRoute" in view) setImPushView(view);
        else reloadImPushView();
        saveNotifyPrefs({ ...prefs(), phone: { ...phone(), on: true, channel: target } });
      } catch (error) {
        pushError.set(toBridgeCallError(error).message);
        reloadImPushView();
      }
      return;
    }
    const next: PhonePush = on && target === "wechat"
      ? { ...phone(), on: true, channel: "wechat" }
      : { ...phone(), on: false };
    saveNotifyPrefs({ ...prefs(), phone: next });
    try {
      const view = await bridge.call("imPush.revoke", undefined);
      if (view && typeof view === "object" && "activeRoute" in view) setImPushView(view);
      else reloadImPushView();
    } catch {
      reloadImPushView();
    }
  };

  const resendDelivery = async (deliveryId: string) => {
    if (resendingId() !== null) return;
    resendingId.set(deliveryId);
    pushError.set(null);
    try {
      const result = await bridge.call("imPush.resend", { deliveryId });
      if (result.state === "rejected") {
        pushError.set(t("notify.phoneResendFailed", { code: result.code ?? "rejected" }));
      }
    } catch (error) {
      pushError.set(toBridgeCallError(error).message);
    } finally {
      resendingId.set(null);
      reloadImPushView();
    }
  };
  return (
    <View>
      <Row label={t("notify.label")}>
        <Switch
          testID="settings-notify"
          accessibilityLabel={t("notify.label")}
          checked={prefs().enabled}
          onChange={(enabled) => saveNotifyPrefs({ ...prefs(), enabled })}
        />
      </Row>
      <Row label={t("notify.done")}>
        <Switch
          testID="settings-notify-done"
          accessibilityLabel={t("notify.done")}
          checked={prefs().done}
          disabled={!prefs().enabled}
          onChange={(done) => saveNotifyPrefs({ ...prefs(), done })}
        />
      </Row>
      <Row label={t("notify.sound")}>
        <Switch
          testID="settings-notify-sound"
          accessibilityLabel={t("notify.sound")}
          checked={prefs().sound}
          disabled={!prefs().enabled}
          onChange={(sound) => saveNotifyPrefs({ ...prefs(), sound })}
        />
      </Row>
      <Row label={t("notify.insist")}>
        <Switch
          testID="settings-notify-insist"
          accessibilityLabel={t("notify.insist")}
          checked={prefs().insist}
          disabled={!prefs().enabled}
          onChange={(insist) => saveNotifyPrefs({ ...prefs(), insist })}
        />
      </Row>
      <Row label={t("notify.quiet")}>
        <Switch
          testID="settings-notify-quiet"
          accessibilityLabel={t("notify.quiet")}
          checked={quiet() !== null}
          disabled={!prefs().enabled}
          onChange={(on) => saveNotifyPrefs({ ...prefs(), quiet: on ? { ...DEFAULT_QUIET } : null })}
        />
      </Row>
      <If when={prefs().enabled ? quiet() : null}>
        {(span) => (
          <Row label={t("notify.quietSpan")}>
            <View class="flex-row items-center gap-2">
              <Select
                testID="settings-notify-from"
                accessibilityLabel={t("notify.quietFrom")}
                items={hours()}
                value={String(span().from)}
                onValueChange={(value) => saveNotifyPrefs({ ...prefs(), quiet: { ...span(), from: Number(value) } })}
              />
              <Text class="text-sm text-muted-foreground">{t("notify.quietTo")}</Text>
              <Select
                testID="settings-notify-to"
                accessibilityLabel={t("notify.quietToLabel")}
                items={hours()}
                value={String(span().to)}
                onValueChange={(value) => saveNotifyPrefs({ ...prefs(), quiet: { ...span(), to: Number(value) } })}
              />
            </View>
          </Row>
        )}
      </If>
      <Row label={t("notify.phone")}>
        <Switch
          testID="settings-notify-phone"
          accessibilityLabel={t("notify.phone")}
          checked={phoneOn()}
          disabled={!prefs().enabled || (!phoneOn() && candidateChannel() === null)}
          onChange={(on) => void setPhoneRoute(on, on ? candidateChannel() : null)}
        />
      </Row>
      <If when={prefs().enabled}>
        <RadioGroup
          testID="settings-notify-phone-channel"
          accessibilityLabel={t("notify.phoneChannels")}
          value={activeChannel()}
          onValueChange={(id) => void setPhoneRoute(true, id as PhoneChannel)}
          class="pb-2 pl-2"
        >
          <Each of={visibleChannels()} key={(id) => id}>
            {(id) => (
              <View>
                <View class="flex-row items-center gap-2">
                  <View class="min-w-0 flex-1">
                    <RadioGroupItem
                      testID={`settings-notify-phone-${id()}`}
                      value={id()}
                      label={t(`connectors.${id()}Title`)}
                      disabled={!phoneChannelConnected(id())}
                      leading={<ConnectorMark connector={id()} size="sm" />}
                    />
                  </View>
                  <If when={id() === "wechat"}>
                    <WechatBadges />
                    <WechatAction />
                  </If>
                  <If when={id() === "dingtalk"}>
                    <DingtalkRobotBadges />
                    <DingtalkRobotAction />
                  </If>
                  <If when={id() === "wecom"}>
                    <WecomRobotBadges />
                    <WecomRobotAction />
                  </If>
                  <If when={id() === "feishu" && feishuNeedsAdmin()}>
                    <Badge testID="feishu-push-needs-admin" variant="warning">{t("cli.needsAdmin")}</Badge>
                  </If>
                  <If when={id() === "feishu" && !phoneChannelConnected("feishu")}>
                    <Button
                      testID="settings-notify-phone-feishu-connect"
                      variant="outline"
                      size="sm"
                      onPress={() => openSettings("connectors")}
                    >
                      {t("notify.phoneConnect")}
                    </Button>
                  </If>
                </View>
                <If when={id() === "feishu" && feishuNeedsAdmin()}>
                  <ImNeedsAdminGuidance vendor="feishu" testIDPrefix="feishu-push" />
                </If>
                <If when={id() === "wechat"}>
                  <WechatSignIn />
                </If>
                <If when={id() === "dingtalk"}>
                  <DingtalkRobotSignIn />
                </If>
                <If when={id() === "wecom"}>
                  <WecomRobotSignIn />
                </If>
              </View>
            )}
          </Each>
        </RadioGroup>
      </If>
      <Row label={t("notify.phoneDone")}>
        <Switch
          testID="settings-notify-phone-done"
          accessibilityLabel={t("notify.phoneDone")}
          checked={phone().done}
          disabled={!prefs().enabled || !phoneOn()}
          onChange={(done) => saveNotifyPrefs({ ...prefs(), phone: { ...phone(), done } })}
        />
      </Row>
      <If when={unknownDeliveries().length > 0}>
        <View testID="settings-notify-phone-unknown" class="mt-2 gap-2 rounded-lg bg-muted p-3">
          <Text class="text-xs font-medium text-foreground">{t("notify.phoneUnknownTitle")}</Text>
          <Each of={unknownDeliveries()} key={(item) => item.deliveryId}>
            {(item) => {
              const channelName = () =>
                item().channel === "dingtalk_robot"
                  ? t("connectors.dingtalkTitle")
                  : item().channel === "wecom_robot"
                    ? t("connectors.wecomTitle")
                    : t("connectors.feishuTitle");
              const time = () =>
                new Date(item().updatedAt).toLocaleTimeString(formattingLocale(), { hour: "numeric", minute: "2-digit" });
              return (
                <View testID={`settings-notify-phone-unknown-${item().deliveryId}`} class="flex-row items-center gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("notify.phoneUnknownRow", { channel: channelName(), time: time() })}
                    </Text>
                    <Text class="text-xs text-muted-foreground">{t("notify.phoneUnknownHint")}</Text>
                  </View>
                  <Button
                    testID={`settings-notify-phone-resend-${item().deliveryId}`}
                    variant="outline"
                    size="sm"
                    loading={resendingId() === item().deliveryId}
                    disabled={resendingId() !== null && resendingId() !== item().deliveryId}
                    onPress={() => void resendDelivery(item().deliveryId)}
                  >
                    {t("notify.phoneResend")}
                  </Button>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={pushError()}>
        {(message) => <ErrorText testID="settings-notify-phone-error" class="pt-1" message={message()} />}
      </If>
    </View>
  );
}
